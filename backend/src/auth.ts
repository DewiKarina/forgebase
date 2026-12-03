import * as bcrypt from "bcryptjs";
import * as crypto from "crypto";
import * as jwt from "jsonwebtoken";
import type { FastifyRequest } from "fastify";
import { pool } from "./db";
import { config } from "./env";
import { unauthorized, notFound, ApiError } from "./util";

/** A console user: any person with a ForgeBase console account
 * (email + password, or Google / GitHub OAuth). There is no privileged
 * role — every console user is equal; project ownership is per-project
 * (forge.projects.owner_id) and org membership is per-org. */
export interface ConsoleUser {
  id: string;
  email: string;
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

export function signConsoleToken(user: ConsoleUser): string {
  return jwt.sign(
    { sub: user.id, email: user.email },
    config.forgeJwtSecret,
    { expiresIn: "15m" },
  );
}

export async function createRefreshToken(consoleUserId: string): Promise<string> {
  const token = crypto.randomBytes(48).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await pool.query(
    "INSERT INTO forge.refresh_tokens (console_user_id, token_hash, expires_at) VALUES ($1,$2,$3)",
    [consoleUserId, tokenHash, expiresAt],
  );
  return token;
}

export async function rotateRefreshToken(
  token: string,
): Promise<{ user: ConsoleUser; token: string; refreshToken: string }> {
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  // ATOMIC rotation (Tim Backend Bugs, 2026-12-04): the old token is
  // claimed with ONE statement — DELETE ... RETURNING — so two
  // concurrent refreshes with the same token cannot both succeed.
  // The old code did SELECT, then DELETE, then INSERT: two parallel
  // requests both passed the SELECT before either DELETE ran, and
  // BOTH got a fresh token pair (verified live: parallel refreshes
  // with one token returned 200 + 200). A refresh token must be
  // single-use ("one-shot"): exactly one caller may ever redeem it.
  // If this DELETE returns no row, the token was already redeemed,
  // revoked, or never existed — 401 either way.
  const { rows } = await pool.query(
    `DELETE FROM forge.refresh_tokens rt
      USING forge.console_users u
      WHERE rt.token_hash = $1
        AND u.id = rt.console_user_id
      RETURNING rt.id, rt.console_user_id, rt.expires_at, u.email`,
    [tokenHash],
  );
  if (rows.length === 0) throw unauthorized("invalid refresh token");
  const row = rows[0];
  if (new Date(row.expires_at).getTime() < Date.now()) {
    // Already deleted above; an expired token is gone either way.
    throw unauthorized("refresh token expired");
  }
  // Rotate: old token is already deleted; issue a new pair.
  const user: ConsoleUser = {
    id: row.console_user_id,
    email: row.email,
  };
  const refreshToken = await createRefreshToken(user.id);
  return { user, token: signConsoleToken(user), refreshToken };
}

/**
 * Verify a console JWT from `Authorization: Bearer <token>`.
 * Any console account passes — there is no privileged role. (Tokens
 * issued before the role removal may still carry a `role` claim; it
 * is ignored.) Use requireConsoleProject when the caller's project
 * scope matters.
 */
export function requireConsoleUser(req: FastifyRequest): ConsoleUser {
  const header = req.headers.authorization || "";
  const m = header.match(/^Bearer\s+(.+)$/);
  if (!m) throw unauthorized("missing console token");
  try {
    const payload = jwt.verify(m[1], config.forgeJwtSecret) as jwt.JwtPayload;
    if (!payload.sub) throw unauthorized("invalid console token");
    return { id: String(payload.sub), email: String(payload.email || "") };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw unauthorized("invalid console token");
  }
}

/**
 * Verifikasi console JWT SEKALIGUS status ban di DB (Fase 4 item 4).
 * requireConsoleUser() di atas hanya memverifikasi signature — akun
 * yang di-ban setelah token terbit tetap lolos di sana sampai token
 * kedaluwarsa (15 menit). Helper ini menutup celah itu: tiap request
 * meng-query `banned` di forge.console_users, dan akun yang di-ban
 * (atau sudah tidak ada barisnya) langsung ditolak 401 "account is
 * disabled" — setara dengan yang sudah dilakukan requireConsoleProject
 * untuk route proyek sejak Fase 2 item 14. Route platform
 * (platformB.ts / platformExtras.ts) dan route console memakai
 * helper ini; route proyek tetap memakai requireConsoleProject.
 */
export async function requireConsoleUserLive(req: FastifyRequest): Promise<ConsoleUser> {
  const user = requireConsoleUser(req);
  const { rows } = await pool.query(
    "SELECT banned FROM forge.console_users WHERE id = $1",
    [user.id],
  );
  if (rows.length === 0 || rows[0].banned)
    throw new ApiError(401, "account is disabled");
  return user;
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
 * 6.11 / 6.12 — what one console user may do with one project.
 * - "owner": the project's owner_id (full access, incl. delete
 *   and transfer).
 * - "org-owner" / "org-admin": member of the org the project belongs
 *   to (full project access; org-owner can also manage members).
 * - "org-viewer": org member with read-only access (GETs allowed,
 *   any write is 403).
 * - null: the user has no access to this project (the project does
 *   not exist, or it belongs to someone else and no org grants
 *   access) — callers answer 404, never revealing the project exists.
 */
export type ConsoleProjectAccess =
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

export async function getConsoleProjectAccess(
  consoleUserId: string,
  ref: string,
): Promise<ConsoleProjectAccess> {
  const { rows } = await pool.query(
    "SELECT owner_id, org_id FROM forge.projects WHERE ref = $1",
    [ref],
  );
  if (rows.length === 0) return null;
  if (rows[0].owner_id === consoleUserId) return "owner";
  const orgId = rows[0].org_id as string | null;
  if (!orgId) return null;
  const members = await pool.query(
    "SELECT role FROM forge.org_members WHERE org_id = $1 AND console_user_id = $2",
    [orgId, consoleUserId],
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

/** Project refs one console account may see: their own projects plus
 * projects in organizations they belong to. Nobody sees every
 * project — there is no instance owner. */
export async function getAccessibleProjectRefs(user: ConsoleUser): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT ref FROM forge.projects
      WHERE owner_id = $1
         OR org_id IN (SELECT org_id FROM forge.org_members WHERE console_user_id = $1)
      ORDER BY created_at DESC`,
    [user.id],
  );
  return rows.map((r: { ref: string }) => r.ref);
}

/**
 * Console (dashboard) access to one project, enforced server-side.
 * The caller needs ownership or org membership
 * (getConsoleProjectAccess); a non-member gets 404 (never revealing
 * the project exists) and an org viewer gets 403 on writes. `write`
 * defaults to "not a read method" — pass it explicitly for routes
 * whose method does not describe the operation.
 */
export async function requireConsoleProject(
  req: FastifyRequest,
  ref: string,
  write?: boolean,
): Promise<{ user: ConsoleUser; access: ConsoleProjectAccess }> {
  const user = requireConsoleUser(req);
  // Fase 2 item 14: a banned/disabled console account must stop working
  // on project routes too (its refresh tokens are already revoked by the
  // ban trigger; the 15-minute access JWT is closed here).
  const { rows: banRows } = await pool.query(
    "SELECT banned FROM forge.console_users WHERE id = $1",
    [user.id],
  );
  if (banRows.length > 0 && banRows[0].banned) throw unauthorized("account is disabled");
  const access = await getConsoleProjectAccess(user.id, ref);
  if (access === null) throw notFound("project not found");
  if (access === "org-viewer" && (write ?? !isReadMethod(req))) throw viewerWriteForbidden();
  return { user, access };
}

/**
 * Project-level auth for the auto REST / storage / functions routes.
 * Accepts, in order:
 *  - `apikey: <key>` header
 *  - `Authorization: Bearer <api key>`
 *  - `Authorization: Bearer <console JWT>` (bypasses row-level policies)
 *  - `Authorization: Bearer <end-user JWT>` (signed with the project secret)
 * The returned identity always pins the project; when an api key is used for
 * a different project than the URL ref, it is rejected.
 * Roles for row-level security: the project API key and the console JWT are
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

  // Console JWT (signed with the console secret). The caller must own
  // the project or belong to the org it lives in (6.11/6.12). A
  // non-member gets 404 (same as for a project owned by another user);
  // an org viewer may only read — any write is 403. API keys and
  // end-user JWTs below are unaffected by org roles.
  try {
    const consolePayload = jwt.verify(token, config.forgeJwtSecret) as jwt.JwtPayload;
    if (consolePayload.sub) {
      const access = await getConsoleProjectAccess(String(consolePayload.sub), ref);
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

/** Reject when the session behind a JWT is revoked, expired or missing,
 * or when the user behind it has been banned (Fase 2 item 7: a ban kills
 * every live session immediately — the token may still be cryptographically
 * valid, but it must stop working). Every token issued by this version
 * carries a `sid`; a token without one (issued before sessions existed)
 * is rejected as well. */
export async function assertSessionLive(projectRef: string, sessionId: string): Promise<void> {
  if (!sessionId) throw unauthorized("invalid token: no session");
  const { rows } = await pool.query(
    `SELECT s.revoked_at, s.expires_at, u.banned FROM forge.user_sessions s
       JOIN forge.users u ON u.id = s.user_id
      WHERE s.id = $1 AND s.project_ref = $2`,
    [sessionId, projectRef],
  );
  if (rows.length === 0) throw unauthorized("invalid token: session not found");
  if (rows[0].revoked_at) throw unauthorized("invalid token: session revoked");
  if (new Date(rows[0].expires_at).getTime() < Date.now())
    throw unauthorized("invalid token: session expired");
  if (rows[0].banned) throw unauthorized("invalid token: user is banned");
}

/** Revoke every live session AND every refresh token of one end user
 * (Fase 2 item 7: called when the user is banned, so no old token —
 * access or refresh — can be used afterwards). */
export async function revokeAllUserSessionsAndRefreshTokens(
  projectRef: string,
  userId: string,
): Promise<void> {
  await pool.query(
    `UPDATE forge.user_sessions SET revoked_at = now()
      WHERE project_ref = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [projectRef, userId],
  );
  await pool.query(
    `UPDATE forge.user_refresh_tokens SET revoked_at = now()
      WHERE project_ref = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [projectRef, userId],
  );
}

// ---------------------------------------------------------------------------
// End-user refresh tokens (Fase 2 item 16)
// ---------------------------------------------------------------------------

/** Refresh-token lifetime: 30 days (access JWT / session: 7 days). */
export const USER_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * Issue an end-user refresh token bound to one session. Only the
 * SHA-256 hash is stored; the raw token is returned once and must be
 * kept by the client (like the console refresh tokens above).
 */
export async function issueUserRefreshToken(
  project: ProjectIdentity,
  userId: string,
  sessionId: string,
  req: FastifyRequest,
): Promise<string> {
  const token = crypto.randomBytes(48).toString("hex");
  const expiresAt = new Date(Date.now() + USER_REFRESH_TOKEN_TTL_MS);
  await pool.query(
    `INSERT INTO forge.user_refresh_tokens
       (project_ref, user_id, session_id, token_hash, expires_at, user_agent, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      project.ref,
      userId,
      sessionId,
      hashToken(token),
      expiresAt,
      req.headers["user-agent"] || null,
      req.ip || null,
    ],
  );
  return token;
}

/**
 * Exchange a valid end-user refresh token for a fresh session/JWT +
 * a fresh refresh token. The old refresh token is deleted (rotation)
 * and the session it was bound to is revoked, so each refresh token
 * is single-use and a stolen old token cannot mint new sessions.
 * A revoked, expired, unknown or banned-user token is rejected 401.
 */
export async function rotateUserRefreshToken(
  project: ProjectIdentity,
  refreshToken: string,
  req: FastifyRequest,
): Promise<{ user: EndUserIdentity; token: string; refreshToken: string }> {
  // ATOMIC rotation (Tim Backend Bugs, 2026-12-04): same one-shot race
  // as the console rotation above — the old SELECT-then-DELETE let two
  // parallel refreshes with one token both succeed (200 + 200 live).
  // DELETE ... RETURNING claims the token in a single statement, so
  // exactly one caller redeems it; the loser gets 0 rows -> 401.
  // A revoked row is claimed-and-deleted too (it was already dead),
  // but still reports "revoked"; an expired row reports "expired".
  const { rows } = await pool.query(
    `DELETE FROM forge.user_refresh_tokens rt
      USING forge.users u
      WHERE rt.token_hash = $1 AND rt.project_ref = $2
        AND u.id = rt.user_id
      RETURNING rt.id, rt.user_id, rt.session_id, rt.expires_at,
                rt.revoked_at, u.email, u.banned`,
    [hashToken(refreshToken), project.ref],
  );
  if (rows.length === 0) throw unauthorized("invalid refresh token");
  const row = rows[0];
  if (row.revoked_at) throw unauthorized("refresh token revoked");
  if (new Date(row.expires_at).getTime() < Date.now()) {
    throw unauthorized("refresh token expired");
  }
  if (row.banned) throw unauthorized("user is banned");
  // Rotate: old token is already deleted; revoke its session.
  if (row.session_id) {
    await pool.query(
      "UPDATE forge.user_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
      [row.session_id],
    );
  }
  const userId = String(row.user_id);
  const email = String(row.email);
  const { token, sessionId } = await issueUserSession(project, userId, email, req);
  const newRefreshToken = await issueUserRefreshToken(project, userId, sessionId, req);
  return {
    user: { projectRef: project.ref, userId, email },
    token,
    refreshToken: newRefreshToken,
  };
}

/** Revoke one end-user refresh token (presented as proof of
 * possession). Returns false when the token is unknown. The access
 * session itself is left alone — only future refreshes are blocked;
 * use the ban path (revokeAll...) to kill sessions too. */
export async function revokeUserRefreshToken(
  project: ProjectIdentity,
  refreshToken: string,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE forge.user_refresh_tokens SET revoked_at = now()
      WHERE token_hash = $1 AND project_ref = $2 AND revoked_at IS NULL`,
    [hashToken(refreshToken), project.ref],
  );
  return (rowCount ?? 0) > 0;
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
