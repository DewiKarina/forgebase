import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import {
  hashPassword,
  checkPassword,
  signUserToken,
  getProjectByRef,
  requireEndUser,
  requireAdmin,
} from "../auth";
import { badRequest, ApiError } from "../util";
import { config } from "../env";
import { logAudit } from "./audit";

/** Requests/minute allowed on auth routes (0 in env = effectively off). */
const AUTH_LIMIT = config.rateLimitAuth > 0 ? config.rateLimitAuth : 1000000;

function isEmail(s: unknown): s is string {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

export function registerProjectAuthRoutes(app: FastifyInstance): void {
  // POST /auth/:ref/signup {email,password} -> {user, token} (end-user JWT)
  app.post("/auth/:ref/signup", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const project = await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isEmail(body.email)) throw badRequest("valid email required");
    if (typeof body.password !== "string" || body.password.length < 8)
      throw badRequest("password must be at least 8 characters");
    const existing = await pool.query(
      "SELECT id FROM forge.users WHERE project_ref = $1 AND email = $2",
      [ref, body.email],
    );
    if (existing.rows.length > 0) throw new ApiError(409, "user already exists");
    const hash = await hashPassword(body.password);
    const { rows } = await pool.query(
      "INSERT INTO forge.users (project_ref, email, password_hash) VALUES ($1,$2,$3) RETURNING id, email, created_at",
      [ref, body.email, hash],
    );
    const user = rows[0];
    const token = signUserToken(project, user.id, user.email);
    return reply.code(201).send({
      user: { id: user.id, email: user.email, created_at: user.created_at },
      token,
    });
  });

  // POST /auth/:ref/login {email,password} -> {user, token}
  app.post("/auth/:ref/login", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const project = await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isEmail(body.email) || typeof body.password !== "string")
      throw badRequest("email and password required");
    const { rows } = await pool.query(
      "SELECT id, email, password_hash FROM forge.users WHERE project_ref = $1 AND email = $2",
      [ref, body.email],
    );
    if (rows.length === 0) throw new ApiError(401, "invalid credentials");
    const user = rows[0];
    if (!(await checkPassword(body.password, user.password_hash)))
      throw new ApiError(401, "invalid credentials");
    const token = signUserToken(project, user.id, user.email);
    return reply.send({ user: { id: user.id, email: user.email }, token });
  });

  // GET /auth/:ref/me (end-user JWT) -> {user}
  app.get("/auth/:ref/me", async (req) => {
    const { ref } = req.params as { ref: string };
    const identity = await requireEndUser(req, ref);
    const { rows } = await pool.query(
      "SELECT id, email, created_at FROM forge.users WHERE id = $1 AND project_ref = $2",
      [identity.userId, ref],
    );
    if (rows.length === 0) throw new ApiError(404, "user not found");
    return { user: rows[0] };
  });

  // GET /auth/:ref/users (admin) -> paginated end-user list, no password hashes
  app.get("/auth/:ref/users", async (req) => {
    const { ref } = req.params as { ref: string };
    requireAdmin(req);
    await getProjectByRef(ref);
    const q = req.query as Record<string, string | undefined>;
    const limitRaw = Number(q.limit ?? 20);
    const offsetRaw = Number(q.offset ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 0), 100) : 20;
    const offset = Number.isFinite(offsetRaw) ? Math.max(offsetRaw, 0) : 0;
    const countRes = await pool.query(
      "SELECT count(*)::int AS c FROM forge.users WHERE project_ref = $1",
      [ref],
    );
    const { rows } = await pool.query(
      `SELECT id, email, created_at FROM forge.users
        WHERE project_ref = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [ref, limit, offset],
    );
    return { data: rows, count: countRes.rows[0].c, limit, offset };
  });

  // DELETE /auth/:ref/users/:id (admin) — remove an end user
  app.delete("/auth/:ref/users/:id", async (req, reply) => {
    const { ref, id } = req.params as { ref: string; id: string };
    const admin = requireAdmin(req);
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      "DELETE FROM forge.users WHERE id = $1 AND project_ref = $2 RETURNING id",
      [id, ref],
    );
    if (rows.length === 0) throw new ApiError(404, "user not found");
    await logAudit(admin.email, "user.delete", ref, { user_id: id });
    return reply.code(204).send();
  });
}
