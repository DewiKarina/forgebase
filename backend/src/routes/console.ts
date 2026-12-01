import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import {
  hashPassword,
  checkPassword,
  signConsoleToken,
  createRefreshToken,
  rotateRefreshToken,
  requireConsoleUser,
  requireConsoleProject,
} from "../auth";
import {
  badRequest,
  conflict,
  notFound,
  randomKey,
  slugify,
  isValidRef,
  ApiError,
} from "../util";
import * as fs from "fs";
import * as path from "path";
import { config } from "../env";
import { logAudit } from "./audit";

/** Requests/minute allowed on auth routes (0 in env = effectively off). */
const AUTH_LIMIT = config.rateLimitAuth > 0 ? config.rateLimitAuth : 1000000;

function isEmail(s: unknown): s is string {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

export function registerConsoleRoutes(app: FastifyInstance): void {
  /**
   * Create a console account. Every account is a plain console user —
   * there is no privileged role and no first-account promotion: the
   * instance has no owner, only users. Returns the created row.
   */
  async function createConsoleAccount(
    email: string,
    password: string,
  ): Promise<{ id: string; email: string; created_at: string }> {
    const existing = await pool.query("SELECT id FROM forge.console_users WHERE email = $1", [email]);
    if (existing.rows.length > 0) throw conflict("account already exists");
    const hash = await hashPassword(password);
    const { rows } = await pool.query(
      "INSERT INTO forge.console_users (email, password_hash) VALUES ($1,$2) RETURNING id, email, created_at",
      [email, hash],
    );
    return rows[0];
  }

  // POST /auth/signup {email,password} -> {token, refreshToken, user}
  // Public signup, like Supabase: anyone can create an account and use
  // the console. New accounts only see and manage their own projects
  // (plus org projects they belong to). Passwords need 12+ chars.
  app.post("/auth/signup", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isEmail(body.email)) throw badRequest("valid email required");
    if (typeof body.password !== "string" || body.password.length < 12)
      throw badRequest("password must be at least 12 characters");
    const account = await createConsoleAccount(body.email as string, body.password as string);
    const token = signConsoleToken({ id: account.id, email: account.email });
    const refreshToken = await createRefreshToken(account.id);
    return reply.code(201).send({
      token,
      refreshToken,
      user: { id: account.id, email: account.email, created_at: account.created_at },
    });
  });

  // POST /auth/login {email,password} -> {token, refreshToken, user}
  // The one shared console login for everyone (email + password).
  // Google / GitHub OAuth is the alternative (see googleAuth.ts).
  app.post("/auth/login", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isEmail(body.email) || typeof body.password !== "string")
      throw badRequest("email and password required");
    const { rows } = await pool.query(
      "SELECT id, email, password_hash FROM forge.console_users WHERE email = $1",
      [body.email],
    );
    if (rows.length === 0) throw new ApiError(401, "invalid credentials");
    const user = rows[0];
    if (!(await checkPassword(body.password, user.password_hash)))
      throw new ApiError(401, "invalid credentials");
    const token = signConsoleToken({ id: user.id, email: user.email });
    const refreshToken = await createRefreshToken(user.id);
    return reply.send({
      token,
      refreshToken,
      user: { id: user.id, email: user.email },
    });
  });

  // POST /auth/refresh {refreshToken} -> {token, refreshToken}
  // The refresh token is ROTATED: the old one is deleted server-side
  // and the new one is returned here. Callers must store the new
  // refreshToken — the old one will not work a second time.
  app.post("/auth/refresh", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.refreshToken !== "string") throw badRequest("refreshToken required");
    const { token, refreshToken } = await rotateRefreshToken(body.refreshToken);
    return reply.send({ token, refreshToken });
  });
}

export function registerProjectRoutes(app: FastifyInstance): void {
  // POST /projects (console) {name} -> {id, ref, name, apiKey, anonKey}
  app.post("/projects", async (req, reply) => {
    const user = requireConsoleUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.name !== "string" || !body.name.trim())
      throw badRequest("name required");
    // slugify() allows up to 80 chars, but Postgres identifiers are capped
    // at 63 bytes and the project schema is named p_<ref>, so the ref
    // itself is capped at 61 characters.
    const baseRef = slugify(body.name).slice(0, 61).replace(/-+$/, "");
    if (!isValidRef(baseRef)) throw badRequest("name must produce a valid slug");
    let ref = baseRef;
    let n = 2;
    while (true) {
      const { rows } = await pool.query("SELECT 1 FROM forge.projects WHERE ref = $1", [ref]);
      if (rows.length === 0) break;
      ref = `${baseRef}-${n++}`;
      if (ref.length > 63) throw badRequest("could not allocate a unique project ref");
    }
    const apiKey = randomKey("fbk_");
    const anonKey = randomKey("fba_");
    const jwtSecret = randomKey("fbs_", 32);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO forge.projects (ref, name, api_key, anon_key, jwt_secret, owner_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, ref, name, created_at`,
        [ref, body.name.trim(), apiKey, anonKey, jwtSecret, user.id],
      );
      await client.query("SELECT forge.create_project_schema($1)", [ref]);
      await client.query("COMMIT");
      const p = rows[0];
      return reply.code(201).send({
        id: p.id,
        ref: p.ref,
        name: p.name,
        apiKey,
        anonKey,
        created_at: p.created_at,
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  // GET /projects (console) -> [{id,ref,name,created_at}]
  // A user sees only their own projects plus org projects they belong
  // to. Nobody sees every project — there is no instance owner.
  app.get("/projects", async (req) => {
    const user = requireConsoleUser(req);
    const { rows } = await pool.query(
      `SELECT id, ref, name, created_at FROM forge.projects
        WHERE owner_id = $1
           OR org_id IN (SELECT org_id FROM forge.org_members WHERE console_user_id = $1)
        ORDER BY created_at DESC`,
      [user.id],
    );
    return rows;
  });

  // GET /projects/:ref (console) -> project incl. keys (dashboard API docs page)
  // Own project or an org project the caller belongs to (viewers
  // included); otherwise 404.
  app.get("/projects/:ref", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT id, ref, name, api_key, anon_key, created_at FROM forge.projects WHERE ref = $1",
      [ref],
    );
    if (rows.length === 0) throw notFound("project not found");
    const p = rows[0];
    return {
      id: p.id,
      ref: p.ref,
      name: p.name,
      apiKey: p.api_key,
      anonKey: p.anon_key,
      created_at: p.created_at,
    };
  });

  // GET /projects/:ref/keys (console) -> {apiKey, anonKey}
  // Keys are retrievable by anyone with access to the project (unlike
  // v0.1, where they were shown only once at creation).
  app.get("/projects/:ref/keys", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT api_key, anon_key FROM forge.projects WHERE ref = $1",
      [ref],
    );
    if (rows.length === 0) throw notFound("project not found");
    return { apiKey: rows[0].api_key, anonKey: rows[0].anon_key };
  });

  // POST /projects/:ref/keys/rotate (console) -> {apiKey, anonKey}
  // Regenerates both keys AND the per-project JWT secret. Old keys and
  // old end-user JWTs stop working immediately. Writes: org viewers
  // get 403, non-members 404.
  app.post("/projects/:ref/keys/rotate", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref, true);
    const apiKey = randomKey("fbk_");
    const anonKey = randomKey("fba_");
    const jwtSecret = randomKey("fbs_", 32);
    const { rows } = await pool.query(
      `UPDATE forge.projects
          SET api_key = $1, anon_key = $2, jwt_secret = $3
        WHERE ref = $4
        RETURNING ref`,
      [apiKey, anonKey, jwtSecret, ref],
    );
    if (rows.length === 0) throw notFound("project not found");
    await logAudit(user.email, "key.rotate", ref, {});
    return reply.send({ apiKey, anonKey });
  });

  // DELETE /projects/:ref (console) — project owner only, like
  // transfer. Org members who are not the owner get 404.
  app.delete("/projects/:ref", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { access } = await requireConsoleProject(req, ref, true);
    if (access !== "owner")
      throw notFound("project not found");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        "DELETE FROM forge.projects WHERE ref = $1 RETURNING ref",
        [ref],
      );
      if (rows.length === 0) {
        await client.query("ROLLBACK");
        throw notFound("project not found");
      }
      await client.query("SELECT forge.drop_project_schema($1)", [ref]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    // Remove storage dir for the project (best effort).
    const dir = path.join(config.storageDir, ref);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return reply.code(204).send();
  });
}
