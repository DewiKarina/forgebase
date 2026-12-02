import type { FastifyInstance } from "fastify";
import * as jwt from "jsonwebtoken";
import { pool } from "../db";
import {
  hashPassword,
  checkPassword,
  issueUserSession,
  issueUserRefreshToken,
  rotateUserRefreshToken,
  revokeUserRefreshToken,
  revokeAllUserSessionsAndRefreshTokens,
  getProjectByRef,
  requireEndUser,
  requireConsoleUser,
  requireConsoleProject,
} from "../auth";
import { badRequest, ApiError } from "../util";
import { config } from "../env";
import { logAudit } from "./audit";
import { verifyCaptcha, triggerAuthHooks, sendEmailConfirmation } from "./authExtras";
import { getProjectSettings, assertSignupAllowed } from "./projectSettings";

/** Requests/minute allowed on auth routes (0 in env = effectively off). */
const AUTH_LIMIT = config.rateLimitAuth > 0 ? config.rateLimitAuth : 1000000;

function isEmail(s: unknown): s is string {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

export function registerProjectAuthRoutes(app: FastifyInstance): void {
  // POST /auth/:ref/signup {email,password} -> {user, token} (end-user JWT)
  // A captcha_token is required only when Turnstile/hCaptcha is
  // configured on the server (see verifyCaptcha).
  app.post("/auth/:ref/signup", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const project = await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    // 8.7: per-project auth settings — signups can be disabled, and the
    // password minimum length is a project setting (default 8).
    const settings = await getProjectSettings(ref);
    assertSignupAllowed(settings);
    if (!isEmail(body.email)) throw badRequest("valid email required");
    if (typeof body.password !== "string" || body.password.length < settings.password_min_length)
      throw badRequest(`password must be at least ${settings.password_min_length} characters`);
    await verifyCaptcha(body);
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
    const { token, sessionId } = await issueUserSession(project, user.id, user.email, req);
    const refreshToken = await issueUserRefreshToken(project, user.id, sessionId, req);
    await pool.query("UPDATE forge.users SET last_sign_in_at = now() WHERE id = $1", [user.id]);
    // Fase 2 item 8: send the signup confirmation email (confirm
    // template; SMTP when configured, else forge.outbox). Best effort:
    // a mail failure must not fail the signup itself — Fase 1 signup
    // behaviour (201 + session JWT) is preserved.
    try {
      await sendEmailConfirmation(ref, user.id, user.email);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[auth] failed to send confirmation email:", (err as Error).message);
    }
    await triggerAuthHooks(project, "signup", { id: user.id, email: user.email });
    return reply.code(201).send({
      user: { id: user.id, email: user.email, created_at: user.created_at, email_verified: false },
      token,
      refresh_token: refreshToken,
    });
  });

  // POST /auth/:ref/login {email,password} -> {user, token}
  // Banned users get 401. When the user has MFA enabled, the answer is
  // {mfa_required: true, mfa_token} instead of a JWT; the client then
  // calls POST /auth/:ref/mfa/challenge with the TOTP code.
  app.post("/auth/:ref/login", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const project = await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isEmail(body.email) || typeof body.password !== "string")
      throw badRequest("email and password required");
    await verifyCaptcha(body);
    const { rows } = await pool.query(
      "SELECT id, email, password_hash, banned, mfa_enabled, email_verified FROM forge.users WHERE project_ref = $1 AND email = $2",
      [ref, body.email],
    );
    if (rows.length === 0) throw new ApiError(401, "invalid credentials");
    const user = rows[0];
    if (user.banned) throw new ApiError(401, "user is banned");
    if (!(await checkPassword(body.password, user.password_hash)))
      throw new ApiError(401, "invalid credentials");
    if (user.mfa_enabled) {
      const mfaToken = jwt.sign(
        { sub: user.id, email: user.email, project: ref, type: "mfa" },
        project.jwtSecret,
        { expiresIn: "5m" },
      );
      return reply.send({ mfa_required: true, mfa_token: mfaToken });
    }
    const { token, sessionId } = await issueUserSession(project, user.id, user.email, req);
    const refreshToken = await issueUserRefreshToken(project, user.id, sessionId, req);
    await pool.query("UPDATE forge.users SET last_sign_in_at = now() WHERE id = $1", [user.id]);
    await triggerAuthHooks(project, "login", { id: user.id, email: user.email });
    // Fase 2 item 8: login is NOT blocked before verification (mark-only,
    // see authExtras.ts) — the flag is reported so clients can prompt.
    return reply.send({ user: { id: user.id, email: user.email, email_verified: user.email_verified }, token, refresh_token: refreshToken });
  });

  // POST /auth/:ref/refresh {refresh_token} -> {user, token, refresh_token}
  // Fase 2 item 16: exchanges a valid end-user refresh token for a fresh
  // session/JWT + a fresh refresh token (rotation: the old refresh token
  // is deleted and its session revoked, so it is single-use). A revoked,
  // expired, unknown or banned-user token gets 401.
  app.post("/auth/:ref/refresh", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const project = await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.refresh_token !== "string" || !body.refresh_token)
      throw badRequest("refresh_token required");
    const { user, token, refreshToken } = await rotateUserRefreshToken(
      project,
      body.refresh_token,
      req,
    );
    return reply.send({
      user: { id: user.userId, email: user.email },
      token,
      refresh_token: refreshToken,
    });
  });

  // POST /auth/:ref/refresh/revoke {refresh_token} -> {revoked: true}
  // Fase 2 item 16: revokes one refresh token (presented as proof of
  // possession). Afterwards the token cannot be refreshed (401). The
  // live access session is left alone — only future refreshes stop.
  app.post("/auth/:ref/refresh/revoke", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const project = await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.refresh_token !== "string" || !body.refresh_token)
      throw badRequest("refresh_token required");
    const revoked = await revokeUserRefreshToken(project, body.refresh_token);
    if (!revoked) throw new ApiError(401, "invalid refresh token");
    return reply.send({ revoked: true });
  });

  // GET /auth/:ref/me (end-user JWT) -> {user}
  app.get("/auth/:ref/me", async (req) => {
    const { ref } = req.params as { ref: string };
    const identity = await requireEndUser(req, ref);
    const { rows } = await pool.query(
      "SELECT id, email, created_at, email_verified FROM forge.users WHERE id = $1 AND project_ref = $2",
      [identity.userId, ref],
    );
    if (rows.length === 0) throw new ApiError(404, "user not found");
    return { user: rows[0] };
  });

  // GET /auth/:ref/users (console) -> paginated end-user list, no password hashes
  app.get("/auth/:ref/users", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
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
      `SELECT id, email, created_at, banned, metadata, last_sign_in_at, email_verified FROM forge.users
        WHERE project_ref = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [ref, limit, offset],
    );
    return { data: rows, count: countRes.rows[0].c, limit, offset };
  });

  // PATCH /auth/:ref/users/:id (console) {banned?, password?, metadata?}
  // — ban/unban, change password (min 8 chars, hashed), merge metadata.
  app.patch("/auth/:ref/users/:id", async (req) => {
    const { ref, id } = req.params as { ref: string; id: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const sets: string[] = [];
    const params: unknown[] = [id, ref];
    if (typeof body.banned === "boolean") {
      params.push(body.banned);
      sets.push(`banned = $${params.length}`);
    }
    if (body.password !== undefined) {
      if (typeof body.password !== "string" || body.password.length < 8)
        throw badRequest("password must be at least 8 characters");
      params.push(await hashPassword(body.password));
      sets.push(`password_hash = $${params.length}`);
    }
    if (body.metadata !== undefined) {
      if (typeof body.metadata !== "object" || body.metadata === null || Array.isArray(body.metadata))
        throw badRequest("metadata must be a JSON object");
      params.push(JSON.stringify(body.metadata));
      sets.push(`metadata = metadata || $${params.length}::jsonb`);
    }
    if (sets.length === 0) throw badRequest("nothing to update (banned, password or metadata)");
    const { rows } = await pool.query(
      `UPDATE forge.users SET ${sets.join(", ")} WHERE id = $1 AND project_ref = $2
       RETURNING id, email, created_at, banned, metadata, last_sign_in_at`,
      params,
    );
    if (rows.length === 0) throw new ApiError(404, "user not found");
    // Fase 2 item 7: banning kills every live session + refresh token
    // immediately — an old token must stop working, not just fail the
    // next login. Unbanning does not resurrect revoked sessions.
    if (body.banned === true) {
      await revokeAllUserSessionsAndRefreshTokens(ref, id);
    }
    await logAudit(user.email, "user.update", ref, { user_id: id, fields: sets.map((s) => s.split(" ")[0]) });
    return rows[0];
  });

  // DELETE /auth/:ref/users/:id (console) — remove an end user
  app.delete("/auth/:ref/users/:id", async (req, reply) => {
    const { ref, id } = req.params as { ref: string; id: string };
    const { user } = await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "DELETE FROM forge.users WHERE id = $1 AND project_ref = $2 RETURNING id",
      [id, ref],
    );
    if (rows.length === 0) throw new ApiError(404, "user not found");
    await logAudit(user.email, "user.delete", ref, { user_id: id });
    return reply.code(204).send();
  });
}
