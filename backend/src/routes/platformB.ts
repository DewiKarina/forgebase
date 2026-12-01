import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import * as jwt from "jsonwebtoken";
import * as net from "net";
import { pool } from "../db";
import {
  requireAdmin,
  getProjectByRef,
  getAdminProjectAccess,
  isReadMethod,
  viewerWriteForbidden,
  signAdminToken,
  type AdminIdentity,
  type AdminProjectAccess,
} from "../auth";
import {
  badRequest,
  notFound,
  conflict,
  randomKey,
  slugify,
  isValidRef,
  ApiError,
} from "../util";
import { config } from "../env";
import { logAudit } from "./audit";
import { requireManagementToken, type ManagementIdentity } from "./platformExtras";

// ---------------------------------------------------------------------------
// 6.12 Organizations / 6.11 Team management / 6.3 IP allowlist /
// 6.2 Custom domains / 6.4 SSL enforcement / 6.9 MCP server
// (Supabase parity priority 7, part B — migration 010_platform_b.sql)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 6.3 IP allowlist — address matching
// ---------------------------------------------------------------------------

/** Normalize a client IP for comparison: strip the IPv4-mapped IPv6
 * prefix (::ffff:127.0.0.1 -> 127.0.0.1). */
export function normalizeIp(ip: string): string {
  const v = (ip || "").trim();
  if (v.startsWith("::ffff:")) return v.slice("::ffff:".length);
  return v;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function ipv6ToBigInt(ip: string): bigint | null {
  // Expand "::" (at most once), then 8 groups of 16 bits.
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = ip.split(":");
  }
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

export interface IpEntry {
  family: 4 | 6;
  /** Network address as int (v4) or bigint (v6). */
  network: number | bigint;
  prefix: number;
}

/** Parse one allowlist entry: a single IP or a CIDR range.
 * Returns null when the entry is not a valid IP/CIDR. */
export function parseIpEntry(raw: unknown): IpEntry | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  const [addr, prefixRaw] = text.split("/");
  const family = net.isIP(addr);
  if (family !== 4 && family !== 6) return null;
  const maxPrefix = family === 4 ? 32 : 128;
  let prefix = maxPrefix;
  if (prefixRaw !== undefined) {
    if (!/^\d+$/.test(prefixRaw)) return null;
    prefix = Number(prefixRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return null;
  }
  if (family === 4) {
    const n = ipv4ToInt(addr);
    if (n === null) return null;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return { family: 4, network: (n & mask) >>> 0, prefix };
  }
  const n = ipv6ToBigInt(addr);
  if (n === null) return null;
  const mask =
    prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
  return { family: 6, network: n & mask, prefix };
}

export function ipMatchesEntry(ipRaw: string, entryRaw: string): boolean {
  const entry = parseIpEntry(entryRaw);
  if (!entry) return false;
  const ip = normalizeIp(ipRaw);
  const family = net.isIP(ip);
  if (family !== entry.family) return false;
  if (entry.family === 4) {
    const n = ipv4ToInt(ip);
    if (n === null) return false;
    const mask = entry.prefix === 0 ? 0 : (0xffffffff << (32 - entry.prefix)) >>> 0;
    return ((n & mask) >>> 0) === entry.network;
  }
  const n = ipv6ToBigInt(ip);
  if (n === null) return false;
  const mask =
    entry.prefix === 0
      ? 0n
      : ((1n << BigInt(entry.prefix)) - 1n) << BigInt(128 - entry.prefix);
  return (n & mask) === entry.network;
}

/** Load a project's allowlist entries (empty array = no restriction). */
async function getIpAllowlist(ref: string): Promise<string[]> {
  const { rows } = await pool.query(
    "SELECT cidr FROM forge.project_ip_allowlist WHERE project_ref = $1 ORDER BY created_at",
    [ref],
  );
  return rows.map((r: { cidr: string }) => r.cidr);
}

/**
 * 6.3 enforcement: when a project has allowlist entries, a request
 * from any other IP is rejected 403. An empty list means no
 * restriction (the documented default). The caller IP is Fastify's
 * `req.ip`: the server runs with `trustProxy: true` (see index.ts),
 * so behind a reverse proxy it is the leftmost address in
 * `X-Forwarded-For`, otherwise the socket's remote address. Only run
 * behind a proxy you control — with trustProxy on, a direct client
 * can spoof X-Forwarded-For.
 */
export async function checkIpAllowed(req: FastifyRequest, ref: string): Promise<void> {
  const entries = await getIpAllowlist(ref);
  if (entries.length === 0) return;
  const ip = normalizeIp(req.ip || "");
  if (!ip || !entries.some((e) => ipMatchesEntry(ip, e))) {
    throw new ApiError(
      403,
      `client IP ${ip || "unknown"} is not allowed to access this project (IP allowlist is enabled)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Internal sub-requests (MCP -> own routes via app.inject)
// ---------------------------------------------------------------------------

/**
 * True for an in-process sub-request made by the MCP handler (see
 * invokeFunctionTool / runSqlTool below): it carries the
 * `x-forgebase-internal: mcp` marker AND arrives on a loopback
 * socket. The socket address — not req.ip — is the check that makes
 * this unspoofable: a remote client can forge the header and even
 * X-Forwarded-For, but it cannot make its TCP peer address loopback.
 * Verified: app.inject requests report remoteAddress 127.0.0.1.
 */
export function isInternalRequest(req: FastifyRequest): boolean {
  if (req.headers["x-forgebase-internal"] !== "mcp") return false;
  const remote = (req.socket as unknown as { remoteAddress?: string } | undefined)
    ?.remoteAddress;
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

/** Read-only SQL statements (same shape as the SQL editor's guard). */
const READ_ONLY_SQL_RE = /^\s*(SELECT|WITH|EXPLAIN)\b/i;

// ---------------------------------------------------------------------------
// Project access helpers for this file's routes
// ---------------------------------------------------------------------------

type OrgRole = "owner" | "admin" | "viewer";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

/** The admin's org role, or null when they are not a member. */
async function getOrgRole(adminId: string, orgId: string): Promise<OrgRole | null> {
  const { rows } = await pool.query(
    "SELECT role FROM forge.org_members WHERE org_id = $1 AND admin_id = $2",
    [orgId, adminId],
  );
  if (rows.length === 0) return null;
  return rows[0].role as OrgRole;
}

async function getOrgById(orgId: string): Promise<{ id: string; name: string; slug: string; owner_admin_id: string; created_at: string }> {
  if (!isUuid(orgId)) throw notFound("organization not found");
  const { rows } = await pool.query(
    "SELECT id, name, slug, owner_admin_id, created_at FROM forge.organizations WHERE id = $1",
    [orgId],
  );
  if (rows.length === 0) throw notFound("organization not found");
  return rows[0];
}

/** Any org membership (any role) — non-members get 404. */
async function requireOrgMember(admin: AdminIdentity, orgId: string): Promise<OrgRole> {
  await getOrgById(orgId);
  const role = await getOrgRole(admin.id, orgId);
  if (!role) throw notFound("organization not found");
  return role;
}

/** Org owner only — non-members get 404, members without the owner
 * role get 403 (so membership itself is not leaked to outsiders). */
async function requireOrgOwner(admin: AdminIdentity, orgId: string): Promise<void> {
  const role = await requireOrgMember(admin, orgId);
  if (role !== "owner")
    throw new ApiError(403, "only the organization owner can manage members");
}

/** Any project access (owner or org member, any role) — else 404. */
async function requireProjectRead(
  admin: AdminIdentity,
  ref: string,
): Promise<AdminProjectAccess | "global-owner"> {
  await getProjectByRef(ref);
  if (admin.role === "owner") return "global-owner";
  const access = await getAdminProjectAccess(admin.id, ref);
  if (access === null) throw notFound("project not found");
  return access;
}

/** Project write access (owner / org-owner / org-admin) — viewers get
 * 403, non-members get 404. */
async function requireProjectWrite(
  admin: AdminIdentity,
  ref: string,
): Promise<AdminProjectAccess | "global-owner"> {
  const access = await requireProjectRead(admin, ref);
  if (access === "org-viewer") throw viewerWriteForbidden();
  return access;
}

// ---------------------------------------------------------------------------
// 6.3 + 6.11 enforcement hook (preHandler, registered before routes)
// ---------------------------------------------------------------------------

/**
 * Runs before every route handler. Two guards, both skipped for
 * requests that carry no project ref:
 *
 * 1. IP allowlist (6.3): project-scoped requests from an IP outside
 *    the project's allowlist are rejected 403. The allowlist
 *    management endpoints themselves are exempt — otherwise a bad
 *    entry could lock every admin out with no way back. OPTIONS
 *    (CORS preflight) is exempt too: it carries no credentials.
 * 2. Org roles for admin-JWT callers (6.11): most admin routes call
 *    the synchronous requireAdmin(), which cannot await a DB lookup,
 *    so membership is enforced here instead (requireProjectAccess in
 *    auth.ts enforces the same rule for the routes that use it).
 *    A non-member admin gets 404; an org viewer attempting a write
 *    gets 403. Requests with an API key, an end-user JWT, a
 *    management token, or no/invalid credentials are left alone —
 *    the route's own auth decides those. The same rules apply when
 *    the project ref rides in the request body (POST /api/v1/sql,
 *    POST /api/v1/saved-queries) — a viewer may only run read-only
 *    SQL through the SQL editor.
 * 3. IP allowlist (6.3): project-scoped requests from an IP outside
/**
 * Admin-JWT org access for one project ref. Requests with an API
 * key, an end-user JWT, a management token, or no/invalid credentials
 * are left alone — the route's own auth decides those. When the
 * caller is an admin JWT: a non-member gets 404; an org viewer gets
 * 403 unless `viewerWriteAllowed` (read-only requests, or read-only
 * SQL through the SQL editor).
 */
async function enforceAdminAccess(
  req: FastifyRequest,
  ref: string,
  viewerWriteAllowed: boolean,
): Promise<void> {
  const auth = req.headers.authorization || "";
  const m = auth.match(/^Bearer\s+(.+)$/);
  if (!m) return;
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(m[1], config.adminJwtSecret) as jwt.JwtPayload;
  } catch {
    return; // not an admin JWT — the route's own auth decides
  }
  if (!payload.sub) return;
  const role = String(payload.role || "");
  if (role !== "admin" && role !== "owner" && role !== "user") return;
  // The instance owner (role "owner", or the legacy "admin" claim)
  // has full access to every project.
  if (role === "owner" || role === "admin") return;
  const access = await getAdminProjectAccess(String(payload.sub), ref);
  if (access === null) throw notFound("project not found");
  if (access === "org-viewer" && !viewerWriteAllowed) throw viewerWriteForbidden();
}

export async function enforceProjectGuards(
  req: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const url = (req.url || "").split("?")[0];
  if (url === "/mcp" || url.startsWith("/mcp/")) return;
  if (url.startsWith("/api/v1/management/")) return;
  if (isInternalRequest(req)) return;
  const params = req.params as { ref?: string } | undefined;
  const ref = typeof params?.ref === "string" ? params.ref : undefined;
  if (ref) {
    // 1. IP allowlist.
    const isAllowlistMgmt = /^\/api\/v1\/[^/]+\/ip-allowlist(\/|$)/.test(url);
    if (!isAllowlistMgmt && req.method !== "OPTIONS") {
      await checkIpAllowed(req, ref);
    }
    // 2. Admin-JWT org access.
    await enforceAdminAccess(req, ref, isReadMethod(req));
    return;
  }

  // Project ref carried in the body, not the URL: POST /api/v1/sql
  // {projectRef} and POST /api/v1/saved-queries {project_ref}. Same
  // org rules as the URL form. A viewer may only run read-only SQL
  // (SELECT/WITH/EXPLAIN with allowWrite unset) through the SQL
  // editor; every other body-scoped write is 403 for viewers.
  const body = (req.body || {}) as Record<string, unknown>;
  const bodyRef =
    typeof body.projectRef === "string"
      ? body.projectRef
      : typeof body.project_ref === "string"
        ? body.project_ref
        : undefined;
  if (!bodyRef) return;
  if (req.method !== "OPTIONS") await checkIpAllowed(req, bodyRef);
  const viewerSqlOk =
    url === "/api/v1/sql" &&
    typeof body.sql === "string" &&
    READ_ONLY_SQL_RE.test(body.sql) &&
    body.allowWrite !== true;
  await enforceAdminAccess(req, bodyRef, viewerSqlOk || isReadMethod(req));
}

// ---------------------------------------------------------------------------
// 6.4 SSL enforcement hook (onRequest, only when FORCE_HTTPS=true)
// ---------------------------------------------------------------------------

/**
 * When FORCE_HTTPS is on: every response carries
 * Strict-Transport-Security, and plain-HTTP requests are redirected
 * 301 to the same host/path over HTTPS. `X-Forwarded-Proto` is
 * honoured so the redirect works behind a TLS-terminating proxy
 * (Caddy/nginx): a request that arrived over HTTPS at the proxy
 * must not be redirected again. In-process MCP sub-requests are
 * exempt (they are plain HTTP on loopback by construction).
 */
export function registerHttpsEnforcement(app: FastifyInstance): void {
  if (!config.forceHttps) return;
  app.addHook("onRequest", async (req, reply) => {
    reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    if (isInternalRequest(req)) return;
    const forwarded = String(req.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    const proto = forwarded || req.protocol;
    if (proto === "https") return;
    const host = req.headers.host || `127.0.0.1:${config.port}`;
    reply.code(301).header("Location", `https://${host}${req.url}`).send();
  });
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerPlatformBRoutes(app: FastifyInstance): void {
  // ---- 6.2 / 6.4 Instance settings --------------------------------------
  // GET /api/v1/instance (admin) — the instance's public domain
  // (DOMAIN env), whether HTTPS is forced, and the MCP endpoint.
  app.get("/api/v1/instance", async (req) => {
    requireAdmin(req);
    return {
      service: "forgebase",
      version: "0.1.0",
      domain: config.domain || null,
      force_https: config.forceHttps,
      mcp_endpoint: "/mcp",
    };
  });

  // ---- 6.12 Organizations ------------------------------------------------
  // POST /api/v1/organizations (admin) {name} -> org; the creator
  // becomes its owner member.
  app.post("/api/v1/organizations", async (req, reply) => {
    const admin = requireAdmin(req);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.name !== "string" || !body.name.trim())
      throw badRequest("name required");
    const baseSlug = slugify(body.name).slice(0, 61).replace(/-+$/, "");
    if (!isValidRef(baseSlug)) throw badRequest("name must produce a valid slug");
    let slug = baseSlug;
    let n = 2;
    while (true) {
      const { rows } = await pool.query(
        "SELECT 1 FROM forge.organizations WHERE slug = $1",
        [slug],
      );
      if (rows.length === 0) break;
      slug = `${baseSlug}-${n++}`;
      if (slug.length > 63) throw badRequest("could not allocate a unique organization slug");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO forge.organizations (name, slug, owner_admin_id)
         VALUES ($1,$2,$3) RETURNING id, name, slug, owner_admin_id, created_at`,
        [body.name.trim(), slug, admin.id],
      );
      const org = rows[0];
      await client.query(
        `INSERT INTO forge.org_members (org_id, admin_id, role) VALUES ($1,$2,'owner')`,
        [org.id, admin.id],
      );
      await client.query("COMMIT");
      await logAudit(admin.email, "org.create", null, { org_id: org.id, slug });
      return reply.code(201).send({ ...org, role: "owner" });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  // GET /api/v1/organizations (admin) — orgs the admin owns or belongs to.
  app.get("/api/v1/organizations", async (req) => {
    const admin = requireAdmin(req);
    const { rows } = await pool.query(
      `SELECT o.id, o.name, o.slug, o.owner_admin_id, o.created_at, m.role,
              (SELECT count(*)::int FROM forge.projects p WHERE p.org_id = o.id) AS project_count
         FROM forge.organizations o
         JOIN forge.org_members m ON m.org_id = o.id AND m.admin_id = $1
        ORDER BY o.created_at DESC`,
      [admin.id],
    );
    return rows;
  });

  // GET /api/v1/organizations/:id (org member) — org + members + projects.
  app.get("/api/v1/organizations/:id", async (req) => {
    const admin = requireAdmin(req);
    const { id } = req.params as { id: string };
    await requireOrgMember(admin, id);
    const org = await getOrgById(id);
    const members = await pool.query(
      `SELECT m.admin_id, a.email, m.role, m.created_at
         FROM forge.org_members m JOIN forge.admins a ON a.id = m.admin_id
        WHERE m.org_id = $1 ORDER BY m.created_at`,
      [id],
    );
    const projects = await pool.query(
      "SELECT id, ref, name, created_at FROM forge.projects WHERE org_id = $1 ORDER BY created_at DESC",
      [id],
    );
    return { ...org, members: members.rows, projects: projects.rows };
  });

  // GET /api/v1/organizations/:id/members (org member)
  app.get("/api/v1/organizations/:id/members", async (req) => {
    const admin = requireAdmin(req);
    const { id } = req.params as { id: string };
    await requireOrgMember(admin, id);
    const { rows } = await pool.query(
      `SELECT m.admin_id, a.email, m.role, m.created_at
         FROM forge.org_members m JOIN forge.admins a ON a.id = m.admin_id
        WHERE m.org_id = $1 ORDER BY m.created_at`,
      [id],
    );
    return rows;
  });

  // POST /api/v1/organizations/:id/members (org owner) {email, role} —
  // the member must be an EXISTING admin (looked up by email). There
  // are no invites to nonexistent users.
  app.post("/api/v1/organizations/:id/members", async (req, reply) => {
    const admin = requireAdmin(req);
    const { id } = req.params as { id: string };
    await requireOrgOwner(admin, id);
    const body = (req.body || {}) as Record<string, unknown>;
    const email = body.email;
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw badRequest("valid email required");
    const role = body.role;
    if (role !== "admin" && role !== "viewer")
      throw badRequest('role must be "admin" or "viewer"');
    const target = await pool.query(
      "SELECT id, email FROM forge.admins WHERE lower(email) = lower($1)",
      [email],
    );
    if (target.rows.length === 0)
      throw badRequest(
        "no admin account with that email — only existing admins can be added as members",
      );
    const targetAdmin = target.rows[0];
    const existing = await pool.query(
      "SELECT 1 FROM forge.org_members WHERE org_id = $1 AND admin_id = $2",
      [id, targetAdmin.id],
    );
    if (existing.rows.length > 0) throw conflict("admin is already a member of this organization");
    const { rows } = await pool.query(
      `INSERT INTO forge.org_members (org_id, admin_id, role)
       VALUES ($1,$2,$3) RETURNING admin_id, role, created_at`,
      [id, targetAdmin.id, role],
    );
    await logAudit(admin.email, "org.member.add", null, {
      org_id: id,
      member_email: targetAdmin.email,
      role,
    });
    return reply.code(201).send({ ...rows[0], email: targetAdmin.email });
  });

  // PATCH /api/v1/organizations/:id/members/:adminId (org owner) {role}
  app.patch("/api/v1/organizations/:id/members/:adminId", async (req) => {
    const admin = requireAdmin(req);
    const { id, adminId } = req.params as { id: string; adminId: string };
    await requireOrgOwner(admin, id);
    const body = (req.body || {}) as Record<string, unknown>;
    const role = body.role;
    if (role !== "admin" && role !== "viewer")
      throw badRequest('role must be "admin" or "viewer"');
    if (!isUuid(adminId)) throw notFound("member not found");
    const { rows } = await pool.query(
      `UPDATE forge.org_members SET role = $3
        WHERE org_id = $1 AND admin_id = $2 AND role <> 'owner'
        RETURNING admin_id, role, created_at`,
      [id, adminId, role],
    );
    if (rows.length === 0) throw notFound("member not found (the organization owner cannot be demoted)");
    const emailRow = await pool.query("SELECT email FROM forge.admins WHERE id = $1", [adminId]);
    await logAudit(admin.email, "org.member.role", null, {
      org_id: id,
      member_email: emailRow.rows[0]?.email,
      role,
    });
    return { ...rows[0], email: emailRow.rows[0]?.email };
  });

  // DELETE /api/v1/organizations/:id/members/:adminId (org owner) —
  // the owner member cannot be removed.
  app.delete("/api/v1/organizations/:id/members/:adminId", async (req, reply) => {
    const admin = requireAdmin(req);
    const { id, adminId } = req.params as { id: string; adminId: string };
    await requireOrgOwner(admin, id);
    if (!isUuid(adminId)) throw notFound("member not found");
    const { rows } = await pool.query(
      `DELETE FROM forge.org_members
        WHERE org_id = $1 AND admin_id = $2 AND role <> 'owner' RETURNING admin_id`,
      [id, adminId],
    );
    if (rows.length === 0) throw notFound("member not found (the organization owner cannot be removed)");
    const emailRow = await pool.query("SELECT email FROM forge.admins WHERE id = $1", [adminId]);
    await logAudit(admin.email, "org.member.remove", null, {
      org_id: id,
      member_email: emailRow.rows[0]?.email,
    });
    return reply.code(204).send();
  });

  // GET /api/v1/organizations/:id/projects (org member)
  app.get("/api/v1/organizations/:id/projects", async (req) => {
    const admin = requireAdmin(req);
    const { id } = req.params as { id: string };
    await requireOrgMember(admin, id);
    const { rows } = await pool.query(
      "SELECT id, ref, name, created_at FROM forge.projects WHERE org_id = $1 ORDER BY created_at DESC",
      [id],
    );
    return rows;
  });

  // DELETE /api/v1/organizations/:id (org owner) — the org is gone;
  // its projects become single-owner projects again (org_id NULL via
  // ON DELETE SET NULL). Non-members get 404, members get 403.
  app.delete("/api/v1/organizations/:id", async (req, reply) => {
    const admin = requireAdmin(req);
    const { id } = req.params as { id: string };
    const org = await getOrgById(id);
    if (org.owner_admin_id !== admin.id) {
      const role = await getOrgRole(admin.id, id);
      if (!role) throw notFound("organization not found");
      throw new ApiError(403, "only the organization owner can delete it");
    }
    await pool.query("DELETE FROM forge.organizations WHERE id = $1", [id]);
    await logAudit(admin.email, "org.delete", null, { org_id: id, slug: org.slug });
    return reply.code(204).send();
  });

  // ---- 6.12 Project transfer ---------------------------------------------
  // POST /api/v1/projects/:ref/transfer (project owner only)
  // {org_id: "<uuid>" | null} — move a project into an org, or back
  // out to single-owner. The requester must own the project; moving
  // in also requires them to be an owner/admin member of the target
  // org (a viewer member would lock themselves out of their own
  // project, so that is refused).
  app.post("/api/v1/projects/:ref/transfer", async (req) => {
    const admin = requireAdmin(req);
    const { ref } = req.params as { ref: string };
    const body = (req.body || {}) as Record<string, unknown>;
    const orgId = body.org_id === null ? null : body.org_id;
    // The instance owner may transfer any project; anyone else must
    // own the project.
    const { rows } = await pool.query(
      admin.role === "owner"
        ? "SELECT id, ref, name, org_id, created_at FROM forge.projects WHERE ref = $1"
        : "SELECT id, ref, name, org_id, created_at FROM forge.projects WHERE ref = $1 AND owner_admin_id = $2",
      admin.role === "owner" ? [ref] : [ref, admin.id],
    );
    if (rows.length === 0) throw notFound("project not found");
    if (orgId !== null) {
      if (!isUuid(orgId)) throw badRequest("org_id must be an organization id or null");
      await getOrgById(orgId);
      const role = await getOrgRole(admin.id, orgId);
      if (role !== "owner" && role !== "admin")
        throw new ApiError(
          403,
          "only an owner or admin member of the target organization can move a project into it",
        );
    }
    const updated = await pool.query(
      "UPDATE forge.projects SET org_id = $2 WHERE ref = $1 RETURNING id, ref, name, org_id, created_at",
      [ref, orgId],
    );
    await logAudit(admin.email, "project.transfer", ref, { org_id: orgId });
    return updated.rows[0];
  });

  // GET /api/v1/org-projects/:ref (project owner or org member) —
  // project detail for org members. Keys are returned only to
  // owner / org-owner / org-admin (viewers are read-only and do not
  // get key material). The dashboard falls back to this endpoint
  // when GET /projects/:ref 404s (that endpoint still requires
  // ownership — see SPEC.md).
  app.get("/api/v1/org-projects/:ref", async (req) => {
    const admin = requireAdmin(req);
    const { ref } = req.params as { ref: string };
    const access = await requireProjectRead(admin, ref);
    const { rows } = await pool.query(
      "SELECT id, ref, name, api_key, anon_key, org_id, created_at FROM forge.projects WHERE ref = $1",
      [ref],
    );
    const p = rows[0];
    const out: Record<string, unknown> = {
      id: p.id,
      ref: p.ref,
      name: p.name,
      org_id: p.org_id,
      created_at: p.created_at,
    };
    if (access !== "org-viewer") {
      out.apiKey = p.api_key;
      out.anonKey = p.anon_key;
    }
    return out;
  });

  // ---- 6.3 IP allowlist ---------------------------------------------------
  // GET /api/v1/:ref/ip-allowlist (any project access, incl. viewer)
  app.get("/api/v1/:ref/ip-allowlist", async (req) => {
    const admin = requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await requireProjectRead(admin, ref);
    const { rows } = await pool.query(
      "SELECT id, cidr, created_at FROM forge.project_ip_allowlist WHERE project_ref = $1 ORDER BY created_at",
      [ref],
    );
    return rows;
  });

  // POST /api/v1/:ref/ip-allowlist (project write access) {cidr}
  app.post("/api/v1/:ref/ip-allowlist", async (req, reply) => {
    const admin = requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await requireProjectWrite(admin, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const entry = parseIpEntry(body.cidr);
    if (!entry) throw badRequest("cidr must be a valid IP address or CIDR range (e.g. 203.0.113.0/24)");
    const cidr = String(body.cidr).trim();
    const existing = await pool.query(
      "SELECT 1 FROM forge.project_ip_allowlist WHERE project_ref = $1 AND cidr = $2",
      [ref, cidr],
    );
    if (existing.rows.length > 0) throw conflict("that IP/CIDR is already allowlisted for this project");
    const { rows } = await pool.query(
      `INSERT INTO forge.project_ip_allowlist (project_ref, cidr)
       VALUES ($1,$2) RETURNING id, cidr, created_at`,
      [ref, cidr],
    );
    await logAudit(admin.email, "ip_allowlist.add", ref, { cidr });
    return reply.code(201).send(rows[0]);
  });

  // DELETE /api/v1/:ref/ip-allowlist/:id (project write access)
  app.delete("/api/v1/:ref/ip-allowlist/:id", async (req, reply) => {
    const admin = requireAdmin(req);
    const { ref, id } = req.params as { ref: string; id: string };
    await requireProjectWrite(admin, ref);
    if (!isUuid(id)) throw notFound("allowlist entry not found");
    const { rows } = await pool.query(
      "DELETE FROM forge.project_ip_allowlist WHERE id = $1 AND project_ref = $2 RETURNING cidr",
      [id, ref],
    );
    if (rows.length === 0) throw notFound("allowlist entry not found");
    await logAudit(admin.email, "ip_allowlist.remove", ref, { cidr: rows[0].cidr });
    return reply.code(204).send();
  });
}

// ---------------------------------------------------------------------------
// 6.9 MCP server — ForgeBase as an MCP server for AI tools, over
// Streamable HTTP (POST /mcp, JSON-RPC 2.0, no extra dependency).
// Scope, stated honestly: core JSON-RPC over HTTP (initialize,
// tools/list, tools/call, ping). No SSE streaming notifications —
// GET /mcp answers 405 and says so. Every tool executes the real
// backend operation (run_sql / invoke_function go through the real
// routes via app.inject with the caller's credentials).
// Auth: admin JWT or Management API token (Bearer), same as the
// rest of the API. Per-project IP allowlists (6.3) are enforced for
// the tools that take a projectRef.
// ---------------------------------------------------------------------------

const MCP_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const MCP_VERSION = "2024-11-05";

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: McpToolDef[] = [
  {
    name: "list_projects",
    description: "List the projects the caller can access (owned projects plus projects shared through an organization), newest first.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "create_project",
    description: "Create a new project owned by the caller. Returns the project ref plus its API key and anon key.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Project display name" } },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "list_tables",
    description: "List the tables of a project (name + columns).",
    inputSchema: {
      type: "object",
      properties: { projectRef: { type: "string", description: "Project ref, e.g. my-app" } },
      required: ["projectRef"],
      additionalProperties: false,
    },
  },
  {
    name: "run_sql",
    description: "Run one SQL statement against a project (search_path set to the project schema). Read-only SELECT/WITH by default; writes need allowWrite=true. Same guards as the SQL editor: one statement, 5 s timeout, 1000 rows max, never writes to the internal forge schema.",
    inputSchema: {
      type: "object",
      properties: {
        projectRef: { type: "string" },
        sql: { type: "string" },
        allowWrite: { type: "boolean", description: "Required for INSERT/UPDATE/DELETE/DDL" },
      },
      required: ["projectRef", "sql"],
      additionalProperties: false,
    },
  },
  {
    name: "invoke_function",
    description: "Invoke a deployed edge function of a project with a JSON input object and return its result.",
    inputSchema: {
      type: "object",
      properties: {
        projectRef: { type: "string" },
        slug: { type: "string", description: "Function slug" },
        input: { type: "object", description: "JSON input passed to the function" },
      },
      required: ["projectRef", "slug"],
      additionalProperties: false,
    },
  },
  {
    name: "list_users",
    description: "List the end users of a project (id, email, banned, metadata, last sign-in). Password hashes are never returned.",
    inputSchema: {
      type: "object",
      properties: { projectRef: { type: "string" } },
      required: ["projectRef"],
      additionalProperties: false,
    },
  },
];

type McpCaller =
  | { kind: "admin"; admin: AdminIdentity }
  | { kind: "management"; mgmt: ManagementIdentity };

async function authenticateMcp(req: FastifyRequest): Promise<McpCaller> {
  const auth = req.headers.authorization || "";
  if (/^Bearer\s+/.test(auth)) {
    try {
      return { kind: "admin", admin: requireAdmin(req) };
    } catch {
      // fall through to management token
    }
    try {
      return { kind: "management", mgmt: await requireManagementToken(req) };
    } catch {
      // fall through to 401 below
    }
  }
  throw new ApiError(401, "missing or invalid admin token or management token");
}

function mcpAdminId(caller: McpCaller): string {
  return caller.kind === "admin" ? caller.admin.id : caller.mgmt.adminId;
}

function mcpAdminEmail(caller: McpCaller): string {
  return caller.kind === "admin" ? caller.admin.email : caller.mgmt.email;
}

/** Authorization header forwarded to the real routes for run_sql /
 * invoke_function. A management token is not accepted by those
 * routes, so mint a short-lived admin JWT for the same admin —
 * the caller already proved that identity with their token. */
async function mcpForwardAuth(req: FastifyRequest, caller: McpCaller): Promise<string> {
  if (caller.kind === "admin") return req.headers.authorization || "";
  const { rows } = await pool.query("SELECT role FROM forge.admins WHERE id = $1", [
    caller.mgmt.adminId,
  ]);
  const role = rows[0]?.role === "owner" ? "owner" : "user";
  return "Bearer " + signAdminToken({ id: caller.mgmt.adminId, email: caller.mgmt.email, role });
}

function mcpToolResult(data: unknown): Record<string, unknown> {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function mcpToolError(message: string): Record<string, unknown> {
  return { content: [{ type: "text", text: `error: ${message}` }], isError: true };
}

export function registerMcpRoutes(app: FastifyInstance): void {
  // GET /mcp — Streamable HTTP uses POST; there is no SSE stream.
  app.get("/mcp", async (_req, reply) => {
    return reply.code(405).send({
      error:
        "MCP uses POST /mcp (Streamable HTTP, JSON-RPC 2.0). GET SSE streams are not supported by this server.",
    });
  });

  app.post("/mcp", async (req, reply) => {
    const caller = await authenticateMcp(req);
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "parse error: request body must be a JSON-RPC 2.0 object" },
      });
    }
    const { jsonrpc, id, method, params } = body as {
      jsonrpc?: unknown;
      id?: unknown;
      method?: unknown;
      params?: Record<string, unknown>;
    };
    const hasId = id !== undefined && id !== null;
    const respond = (payload: Record<string, unknown>) => reply.send(payload);
    const rpcError = (code: number, message: string) =>
      respond({ jsonrpc: "2.0", id: hasId ? id : null, error: { code, message } });

    if (jsonrpc !== "2.0" || typeof method !== "string") {
      return rpcError(-32600, "invalid request: expected a JSON-RPC 2.0 object with a string method");
    }
    // Notifications (no id) get no response — 202, empty.
    if (!hasId) {
      if (method === "notifications/initialized") return reply.code(202).send();
      return reply.code(202).send();
    }

    if (method === "initialize") {
      const requested = (params as Record<string, unknown> | undefined)?.protocolVersion;
      const protocolVersion =
        typeof requested === "string" && MCP_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : MCP_VERSION;
      return respond({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "forgebase", version: "0.1.0" },
        },
      });
    }

    if (method === "ping") {
      return respond({ jsonrpc: "2.0", id, result: {} });
    }

    if (method === "tools/list") {
      return respond({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
    }

    if (method === "tools/call") {
      const p = (params || {}) as Record<string, unknown>;
      const name = p.name;
      const args = (p.arguments || {}) as Record<string, unknown>;
      if (typeof name !== "string") {
        return rpcError(-32602, "invalid params: tools/call requires a string name");
      }
      const tool = MCP_TOOLS.find((t) => t.name === name);
      if (!tool) return rpcError(-32602, `unknown tool: ${name}`);
      const result = await callMcpTool(app, req, caller, name, args);
      return respond({ jsonrpc: "2.0", id, result });
    }

    return rpcError(-32601, `method not found: ${method}`);
  });
}

async function callMcpTool(
  app: FastifyInstance,
  req: FastifyRequest,
  caller: McpCaller,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const adminId = mcpAdminId(caller);
  try {
    switch (name) {
      case "list_projects": {
        // The instance owner sees every project.
        if (caller.kind === "admin" && caller.admin.role === "owner") {
          const { rows } = await pool.query(
            `SELECT ref, name, created_at, 'owner' AS access
               FROM forge.projects ORDER BY created_at DESC`,
          );
          return mcpToolResult(rows);
        }
        const { rows } = await pool.query(
          `SELECT p.ref, p.name, p.created_at,
                  CASE WHEN p.owner_admin_id = $1 THEN 'owner' ELSE m.role END AS access
             FROM forge.projects p
             LEFT JOIN forge.org_members m ON m.org_id = p.org_id AND m.admin_id = $1
            WHERE p.owner_admin_id = $1 OR m.admin_id = $1
            ORDER BY p.created_at DESC`,
          [adminId],
        );
        return mcpToolResult(rows);
      }
      case "create_project": {
        if (typeof args.name !== "string" || !args.name.trim())
          return mcpToolError("name is required");
        const baseRef = slugify(args.name).slice(0, 61).replace(/-+$/, "");
        if (!isValidRef(baseRef)) return mcpToolError("name must produce a valid slug");
        let ref = baseRef;
        let n = 2;
        while (true) {
          const { rows } = await pool.query("SELECT 1 FROM forge.projects WHERE ref = $1", [ref]);
          if (rows.length === 0) break;
          ref = `${baseRef}-${n++}`;
          if (ref.length > 63) return mcpToolError("could not allocate a unique project ref");
        }
        const apiKey = randomKey("fbk_");
        const anonKey = randomKey("fba_");
        const jwtSecret = randomKey("fbs_", 32);
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const { rows } = await client.query(
            `INSERT INTO forge.projects (ref, name, api_key, anon_key, jwt_secret, owner_admin_id)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, ref, name, created_at`,
            [ref, args.name.trim(), apiKey, anonKey, jwtSecret, adminId],
          );
          await client.query("SELECT forge.create_project_schema($1)", [ref]);
          await client.query("COMMIT");
          const p = rows[0];
          await logAudit(mcpAdminEmail(caller), "project.create", ref, { via: "mcp" });
          return mcpToolResult({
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
      }
      case "list_tables":
      case "list_users": {
        const ref = args.projectRef;
        if (typeof ref !== "string" || !isValidRef(ref))
          return mcpToolError("projectRef is required");
        await checkIpAllowed(req, ref);
        const isOwner = caller.kind === "admin" && caller.admin.role === "owner";
        const access = isOwner ? "owner" : await getAdminProjectAccess(adminId, ref);
        if (access === null) return mcpToolError("project not found");
        if (name === "list_tables") {
          const { rows } = await pool.query(
            "SELECT table_name, columns FROM forge.project_tables WHERE project_ref = $1 ORDER BY created_at",
            [ref],
          );
          return mcpToolResult(rows.map((r: { table_name: string; columns: unknown }) => ({ name: r.table_name, columns: r.columns })));
        }
        const { rows } = await pool.query(
          `SELECT id, email, banned, metadata, last_sign_in_at, created_at
             FROM forge.users WHERE project_ref = $1 ORDER BY created_at DESC`,
          [ref],
        );
        return mcpToolResult(rows);
      }
      case "run_sql": {
        const ref = args.projectRef;
        const sql = args.sql;
        if (typeof ref !== "string" || !isValidRef(ref))
          return mcpToolError("projectRef is required");
        if (typeof sql !== "string" || !sql.trim())
          return mcpToolError("sql is required");
        await checkIpAllowed(req, ref);
        const isOwner = caller.kind === "admin" && caller.admin.role === "owner";
        const access = isOwner ? "owner" : await getAdminProjectAccess(adminId, ref);
        if (access === null) return mcpToolError("project not found");
        // Viewers may only run read-only statements.
        if (
          access === "org-viewer" &&
          (args.allowWrite === true || !READ_ONLY_SQL_RE.test(sql))
        ) {
          return mcpToolError("viewer role is read-only: writes are not allowed");
        }
        // Execute through the real SQL route (same guards, same audit).
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/sql",
          headers: {
            authorization: await mcpForwardAuth(req, caller),
            "content-type": "application/json",
            "x-forgebase-internal": "mcp",
          },
          payload: JSON.stringify({
            sql,
            allowWrite: args.allowWrite === true,
            projectRef: ref,
          }),
        });
        return mcpInjectResult(res);
      }
      case "invoke_function": {
        const ref = args.projectRef;
        const slug = args.slug;
        if (typeof ref !== "string" || !isValidRef(ref))
          return mcpToolError("projectRef is required");
        if (typeof slug !== "string" || !slug.trim())
          return mcpToolError("slug is required");
        await checkIpAllowed(req, ref);
        const isOwner = caller.kind === "admin" && caller.admin.role === "owner";
        const access = isOwner ? "owner" : await getAdminProjectAccess(adminId, ref);
        if (access === null) return mcpToolError("project not found");
        if (access === "org-viewer")
          return mcpToolError("viewer role is read-only: invoking functions is not allowed");
        // Execute through the real function-invoke route.
        const input =
          args.input !== undefined && args.input !== null ? args.input : {};
        if (typeof input !== "object" || Array.isArray(input))
          return mcpToolError("input must be a JSON object");
        const res = await app.inject({
          method: "POST",
          url: `/functions/v1/${encodeURIComponent(ref)}/${encodeURIComponent(slug)}`,
          headers: {
            authorization: await mcpForwardAuth(req, caller),
            "content-type": "application/json",
            "x-forgebase-internal": "mcp",
          },
          payload: JSON.stringify(input),
        });
        return mcpInjectResult(res);
      }
      default:
        return mcpToolError(`unknown tool: ${name}`);
    }
  } catch (err) {
    if (err instanceof ApiError) return mcpToolError(err.message);
    return mcpToolError((err as Error).message || "internal error");
  }
}

/** Map an app.inject sub-call back into an MCP tool result. */
function mcpInjectResult(res: {
  statusCode: number;
  body: string;
}): Record<string, unknown> {
  let parsed: unknown = null;
  try {
    parsed = res.body ? JSON.parse(res.body) : null;
  } catch {
    parsed = res.body;
  }
  if (res.statusCode >= 400) {
    const msg =
      (parsed as { error?: string } | null)?.error ||
      `request failed with HTTP ${res.statusCode}`;
    return mcpToolError(String(msg));
  }
  return mcpToolResult(parsed);
}
