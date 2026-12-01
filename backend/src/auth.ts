import * as bcrypt from "bcryptjs";
import * as crypto from "crypto";
import * as jwt from "jsonwebtoken";
import type { FastifyRequest } from "fastify";
import { pool } from "./db";
import { config } from "./env";
import { unauthorized, notFound, ApiError } from "./util";

export type ConsoleRole = "owner" | "user";

export interface AdminIdentity {
  id: string;
  email: string;
  /** 'owner' = the instance owner (sees and manages every project);
   *  'user' = a regular account from public signup (own projects only). */
  role: ConsoleRole;
}
export interface ProjectIdentity {
  ref: string;
  apiKey: string;
  jwtSecret: string;
}
export interface EndUserIdentity {
  projectRef: string;
  userId: string;
  email: string;
}

export async function hashPassword(pw: string): Promise<string> {
  return bcrypt.hash(pw, 10);
}
export async function checkPassword(pw: string, hash: string): Promise<boolean> {
  return bcrypt.compare(pw, hash);
}

export function signAdminToken(admin: AdminIdentity): string {
  return jwt.sign(
    { sub: admin.id, email: admin.email, role: admin.role },
    config.adminJwtSecret,
    { expiresIn: "15m" },
  );
}

export async function createRefreshToken(adminId: string): Promise<string> {
  const token = crypto.randomBytes(48).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await pool.query(
    "INSERT INTO forge.refresh_tokens (admin_id, token_hash, expires_at) VALUES ($1,$2,$3)",
    [adminId, tokenHash, expiresAt],
  );
  return token;
}

export async function rotateRefreshToken(
  token: string,
): Promise<{ admin: AdminIdentity; token: string; refreshToken: string }> {
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const { rows } = await pool.query(
    `SELECT rt.id, rt.admin_id, rt.expires_at, a.email, a.role
       FROM forge.refresh_tokens rt
       JOIN forge.admins a ON a.id = rt.admin_id
      WHERE rt.token_hash = $1`,
    [tokenHash],
  );
  if (rows.length === 0) throw unauthorized("invalid refresh token");
  const row = rows[0];
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await pool.query("DELETE FROM forge.refresh_tokens WHERE id = $1", [row.id]);
    throw unauthorized("refresh token expired");
  }
  // Rotate: delete old, issue new pair.
  await pool.query("DELETE FROM forge.refresh_tokens WHERE id = $1", [row.id]);
  const admin: AdminIdentity = {
    id: row.admin_id,
    email: row.email,
    role: row.role === "owner" ? "owner" : "user",
  };
  const refreshToken = await createRefreshToken(admin.id);
  return { admin, token: signAdminToken(admin), refreshToken };
}

/**
 * Verify a console JWT from `Authorization: Bearer <token>`.
 * Any console account passes (owner or regular user); the legacy
 * role claim "admin" (issued before roles existed) is treated as the
 * instance owner. Use requireOwner / requireConsoleProject when the
 * caller's scope matters.
 */
export function requireAdmin(req: FastifyRequest): AdminIdentity {
  const header = req.headers.authorization || "";
  const m = header.match(/^Bearer\s+(.+)$/);
  if (!m) throw unauthorized("missing admin token");
  try {
    const payload = jwt.verify(m[1], config.adminJwtSecret) as jwt.JwtPayload;
    const role = String(payload.role || "");
    if (!payload.sub) throw unauthorized("invalid admin token");
    if (role === "owner" || role === "admin")
      return { id: String(payload.sub), email: String(payload.email || ""), role: "owner" };
    if (role === "user")
      return { id: String(payload.sub), email: String(payload.email || ""), role: "user" };
    throw unauthorized("invalid admin token");
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw unauthorized("invalid admin token");
  }
}

/** Console JWT of the instance owner only (regular users get 403). */
export function requireOwner(req: FastifyRequest): AdminIdentity {
  const admin = requireAdmin(req);
  if (admin.role !== "owner") throw new ApiError(403, "only the instance owner can do this");
  return admin;
}

export async function getProjectByRef(ref: string): Promise<ProjectIdentity> {
  const { rows } = await pool.query(
    "SELECT ref, api_key, jwt_secret FROM forge.projects WHERE ref = $1",
    [ref],
  );
  if (rows.length === 0) throw notFound(`project not found: ${ref}`);
  return { ref: rows[0].ref, apiKey: rows[0].api_key, jwtSecret: rows[0].jwt_secret };
}

export async function getProjectByApiKey(key: string): Promise<ProjectIdentity | null> {
  const { rows } = await pool.query(
    "SELECT ref, api_key, jwt_secret FROM forge.projects WHERE api_key = $1 OR anon_key = $1",
    [key],
  );
  if (rows.length === 0) return null;
  return { ref: rows[0].ref, apiKey: rows[0].api_key, jwtSecret: rows[0].jwt_secret };
}

export type ProjectRole = "service" | "anon" | "authenticated";

/**
 * 6.11 / 6.12 — what one admin may do with one project.
 * - "owner": the project's owner_admin_id (full access, incl. delete
 *   and transfer).
 * - "org-owner" / "org-admin": member of the org the project belongs
 *   to (full project access; org-owner can also manage members).
 * - "org-viewer": org member with read-only access (GETs allowed,
 *   any write is 403).
 * - null: the admin has no access to this project (the project does
 *   not exist, or it belongs to someone else and no org grants
 *   access) — callers answer 404, never revealing the project exists.
 */
export type AdminProjectAccess =
  | "owner"
  | "org-owner"
  | "org-admin"
  | "org-viewer"
  | null;

/** Read-only HTTP methods (viewer role may use these). */
export function isReadMethod(req: FastifyRequest): boolean {
  const m = (req.method || "GET").toUpperCase();
  return m === "GET" || m === "HEAD" || m === "OPTIONS";
}

export async function getAdminProjectAccess(
  adminId: string,
  ref: string,
): Promise<AdminProjectAccess> {
  const { rows } = await pool.query(
    "SELECT owner_admin_id, org_id FROM forge.projects WHERE ref = $1",
    [ref],
  );
  if (rows.length === 0) return null;
  if (rows[0].owner_admin_id === adminId) return "owner";
  const orgId = rows[0].org_id as string | null;
  if (!orgId) return null;
  const members = await pool.query(
    "SELECT role FROM forge.org_members WHERE org_id = $1 AND admin_id = $2",
    [orgId, adminId],
  );
  if (members.rows.length === 0) return null;
  const role = members.rows[0].role as string;
  if (role === "owner") return "org-owner";
  if (role === "admin") return "org-admin";
  if (role === "viewer") return "org-viewer";
  return null;
}

/** 403 for a viewer attempting a write. */
export function viewerWriteForbidden(): ApiError {
  return new ApiError(403, "viewer role is read-only: writes are not allowed");
}

/** Project refs one console account may see: the instance owner sees
 * every project; anyone else sees their own projects plus projects in
 * organizations they belong to. */
export async function getAccessibleProjectRefs(admin: AdminIdentity): Promise<string[]> {
  if (admin.role === "owner") {
    const { rows } = await pool.query("SELECT ref FROM forge.projects ORDER BY created_at DESC");
    return rows.map((r: { ref: string }) => r.ref);
  }
  const { rows } = await pool.query(
    `SELECT ref FROM forge.projects
      WHERE owner_admin_id = $1
         OR org_id IN (SELECT org_id FROM forge.org_members WHERE admin_id = $1)
      ORDER BY created_at DESC`,
    [admin.id],
  );
  return rows.map((r: { ref: string }) => r.ref);
}

/**
 * Console (dashboard) access to one project, enforced server-side.
 * The instance owner has full access to every project. Anyone else
 * needs ownership or org membership (getAdminProjectAccess); a
 * non-member gets 404 (never revealing the project exists) and an
 * org viewer gets 403 on writes. `write` defaults to "not a read
 * method" — pass it explicitly for routes whose method does not
 * describe the operation.
 */
export async function requireConsoleProject(
  req: FastifyRequest,
  ref: string,
  write?: boolean,
): Promise<{ admin: AdminIdentity; access: AdminProjectAccess | "global-owner" }> {
  const admin = requireAdmin(req);
  if (admin.role === "owner") return { admin, access: "global-owner" };
  const access = await getAdminProjectAccess(admin.id, ref);
  if (access === null) throw notFound("project not found");
  if (access === "org-viewer" && (write ?? !isReadMethod(req))) throw viewerWriteForbidden();
  return { admin, access };
}

/**
 * Project-level auth for the auto REST / storage / functions routes.
 * Accepts, in order:
 *  - `apikey: <key>` header
 *  - `Authorization: Bearer <api key>`
 *  - `Authorization: Bearer <admin JWT>` (bypasses row-level policies)
 *  - `Authorization: Bearer <end-user JWT>` (signed with the project secret)
 * The returned identity always pins the project; when an api key is used for
 * a different project than the URL ref, it is rejected.
 * Roles for row-level security: the project API key and the admin JWT are
 * "service" (bypass policies); the anon key is "anon"; an end-user JWT is
 * "authenticated".
 */
export async function requireProjectAccess(
  req: FastifyRequest,
  ref: string,
): Promise<{ project: ProjectIdentity; user?: EndUserIdentity; role: ProjectRole }> {
  const project = await getProjectByRef(ref);
  const apiKeyHeader = req.headers["apikey"];
  const auth = req.headers.authorization || "";

  if (typeof apiKeyHeader === "string" && apiKeyHeader) {
    if (apiKeyHeader === project.apiKey) return { project, role: "service" };
    // anon key is also accepted; check it too
    const byKey = await getProjectByApiKey(apiKeyHeader);
    if (!byKey || byKey.ref !== ref) throw unauthorized("invalid api key");
    return { project, role: "anon" };
  }

  const m = auth.match(/^Bearer\s+(.+)$/);
  if (!m) throw unauthorized("missing api key or token");
  const token = m[1];

  // API key passed as Bearer?
  if (token === project.apiKey) return { project, role: "service" };
  const byKey = await getProjectByApiKey(token);
  if (byKey && byKey.ref === ref) {
    return { project, role: byKey.apiKey === token ? "service" : "anon" };
  }

  // Admin JWT (signed with the admin secret) bypasses row-level policies.
  // 6.11/6.12: the admin must own the project or belong to the org it
  // lives in. A non-member gets 404 (same as for a project owned by
  // another admin); an org viewer may only read — any write is 403.
  // The instance owner bypasses all of that (full access to every
  // project). API keys and end-user JWTs below are unaffected by org roles.
  try {
    const adminPayload = jwt.verify(token, config.adminJwtSecret) as jwt.JwtPayload;
    if (adminPayload.sub && (adminPayload.role === "owner" || adminPayload.role === "admin")) {
      return { project, role: "service" };
    }
    if (adminPayload.role === "user" && adminPayload.sub) {
      const access = await getAdminProjectAccess(String(adminPayload.sub), ref);
      if (access === null) throw notFound("project not found");
      if (access === "org-viewer" && !isReadMethod(req)) throw viewerWriteForbidden();
      return { project, role: "service" };
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // fall through to end-user JWT
  }

  // End-user JWT (signed with the per-project secret). The session
  // behind the token must still be live (not revoked/expired).
  try {
    const payload = jwt.verify(token, project.jwtSecret) as jwt.JwtPayload;
    if (payload.sub && payload.project === ref) {
      await assertSessionLive(ref, String(payload.sid || ""));
      return {
        project,
        user: { projectRef: ref, userId: String(payload.sub), email: String(payload.email || "") },
        role: "authenticated",
      };
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // fall through to 401
  }
  throw unauthorized("invalid api key or token");
}

/** Verify an end-user JWT for GET /auth/:ref/me. The token must carry
 * the `sid` claim of a live session (see issueUserSession): a revoked,
 * expired or missing session makes the token invalid (401). */
export async function requireEndUser(
  req: FastifyRequest,
  ref: string,
): Promise<EndUserIdentity> {
  const project = await getProjectByRef(ref);
  const auth = req.headers.authorization || "";
  const m = auth.match(/^Bearer\s+(.+)$/);
  if (!m) throw unauthorized("missing token");
  try {
    const payload = jwt.verify(m[1], project.jwtSecret) as jwt.JwtPayload;
    if (!payload.sub || payload.project !== ref) throw unauthorized("invalid token");
    await assertSessionLive(ref, String(payload.sid || ""));
    return { projectRef: ref, userId: String(payload.sub), email: String(payload.email || "") };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw unauthorized("invalid token");
  }
}

/** Issue an end-user JWT bound to a new forge.user_sessions row (7 day
 * expiry, same as the JWT). The session id rides in the JWT as the `sid`
 * claim, so revoking the session invalidates the token. Returns the
 * token; the session row stores the SHA-256 hash of the token. */
export async function issueUserSession(
  project: ProjectIdentity,
  userId: string,
  email: string,
  req: FastifyRequest,
): Promise<{ token: string; sessionId: string }> {
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const { rows } = await pool.query(
    `INSERT INTO forge.user_sessions (project_ref, user_id, token_hash, expires_at, user_agent, ip)
     VALUES ($1,$2,'', $3, $4, $5) RETURNING id`,
    [project.ref, userId, expiresAt, req.headers["user-agent"] || null, req.ip || null],
  );
  const sessionId = rows[0].id as string;
  const token = signUserToken(project, userId, email, sessionId);
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  await pool.query("UPDATE forge.user_sessions SET token_hash = $1 WHERE id = $2", [
    tokenHash,
    sessionId,
  ]);
  return { token, sessionId };
}

/** Reject when the session behind a JWT is revoked, expired or missing.
 * Every token issued by this version carries a `sid`; a token without
 * one (issued before sessions existed) is rejected as well. */
export async function assertSessionLive(projectRef: string, sessionId: string): Promise<void> {
  if (!sessionId) throw unauthorized("invalid token: no session");
  const { rows } = await pool.query(
    `SELECT revoked_at, expires_at FROM forge.user_sessions
      WHERE id = $1 AND project_ref = $2`,
    [sessionId, projectRef],
  );
  if (rows.length === 0) throw unauthorized("invalid token: session not found");
  if (rows[0].revoked_at) throw unauthorized("invalid token: session revoked");
  if (new Date(rows[0].expires_at).getTime() < Date.now())
    throw unauthorized("invalid token: session expired");
}

export function signUserToken(
  project: ProjectIdentity,
  userId: string,
  email: string,
  sessionId?: string,
): string {
  return jwt.sign(
    { sub: userId, email, project: project.ref, role: "user", sid: sessionId || undefined },
    project.jwtSecret,
    { expiresIn: "7d" },
  );
}
