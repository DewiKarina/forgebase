import * as bcrypt from "bcryptjs";
import * as crypto from "crypto";
import * as jwt from "jsonwebtoken";
import type { FastifyRequest } from "fastify";
import { pool } from "./db";
import { config } from "./env";
import { unauthorized, notFound, ApiError } from "./util";

export interface AdminIdentity {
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

export function signAdminToken(admin: AdminIdentity): string {
  return jwt.sign({ sub: admin.id, email: admin.email, role: "admin" }, config.adminJwtSecret, {
    expiresIn: "15m",
  });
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
    `SELECT rt.id, rt.admin_id, rt.expires_at, a.email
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
  const admin: AdminIdentity = { id: row.admin_id, email: row.email };
  const refreshToken = await createRefreshToken(admin.id);
  return { admin, token: signAdminToken(admin), refreshToken };
}

/** Verify admin JWT from `Authorization: Bearer <token>`. */
export function requireAdmin(req: FastifyRequest): AdminIdentity {
  const header = req.headers.authorization || "";
  const m = header.match(/^Bearer\s+(.+)$/);
  if (!m) throw unauthorized("missing admin token");
  try {
    const payload = jwt.verify(m[1], config.adminJwtSecret) as jwt.JwtPayload;
    if (payload.role !== "admin" || !payload.sub) throw unauthorized("invalid admin token");
    return { id: String(payload.sub), email: String(payload.email || "") };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw unauthorized("invalid admin token");
  }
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
  try {
    const adminPayload = jwt.verify(token, config.adminJwtSecret) as jwt.JwtPayload;
    if (adminPayload.role === "admin" && adminPayload.sub) {
      return { project, role: "service" };
    }
  } catch {
    // fall through to end-user JWT
  }

  // End-user JWT (signed with the per-project secret)
  try {
    const payload = jwt.verify(token, project.jwtSecret) as jwt.JwtPayload;
    if (payload.sub && payload.project === ref) {
      return {
        project,
        user: { projectRef: ref, userId: String(payload.sub), email: String(payload.email || "") },
        role: "authenticated",
      };
    }
  } catch {
    // fall through to 401
  }
  throw unauthorized("invalid api key or token");
}

/** Verify an end-user JWT for GET /auth/:ref/me. */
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
    return { projectRef: ref, userId: String(payload.sub), email: String(payload.email || "") };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw unauthorized("invalid token");
  }
}

export function signUserToken(project: ProjectIdentity, userId: string, email: string): string {
  return jwt.sign(
    { sub: userId, email, project: project.ref, role: "user" },
    project.jwtSecret,
    { expiresIn: "7d" },
  );
}
