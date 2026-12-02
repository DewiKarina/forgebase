import type { FastifyInstance, FastifyRequest } from "fastify";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { pool } from "../db";
import { requireConsoleUserLive, requireConsoleProject } from "../auth";
import {
  badRequest,
  notFound,
  unauthorized,
  randomKey,
  slugify,
  isValidRef,
  qi,
  ApiError,
} from "../util";
import { config } from "../env";
import { logAudit, testLogDrain } from "./audit";

const execFileAsync = promisify(execFile);

/** Repo-root backups directory: backups/<ref>/<id>/ (same root as scripts/backup.sh). */
const BACKUPS_ROOT = path.resolve(__dirname, "..", "..", "..", "backups");

// ---------------------------------------------------------------------------
// 6.10 Usage — daily request counter (Fastify onResponse hook)
// ---------------------------------------------------------------------------

const REF_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Classify a request URL into {project ref, route group}, or null when
 * the request is not project-scoped (health, console login, /projects…). */
export function classifyUsageRequest(
  url: string,
): { ref: string; group: string } | null {
  const parts = url.split("?")[0].split("/").filter(Boolean);
  let ref: string | undefined;
  let group: string | undefined;
  if (parts[0] === "api" && parts[1] === "v1" && parts[2]) {
    ref = parts[2];
    const rest = parts[3] || "";
    group =
      rest === "tables" || rest === "batch"
        ? "rest"
        : rest === "rpc"
          ? "rpc"
          : rest === "webhooks"
            ? "webhooks"
            : rest === "secrets"
              ? "secrets"
              : "api";
  } else if (parts[0] === "storage" && parts[1] === "v1" && parts[2]) {
    ref = parts[2];
    group = "storage";
  } else if (parts[0] === "functions" && parts[1] === "v1" && parts[2]) {
    ref = parts[2];
    group = "functions";
  } else if (parts[0] === "graphql" && parts[1] === "v1" && parts[2]) {
    ref = parts[2];
    group = "graphql";
  } else if (parts[0] === "auth" && parts[1] && !["login", "signup", "refresh", "google", "github"].includes(parts[1])) {
    ref = parts[1];
    group = "auth";
  } else if (parts[0] === "s3" && parts[1] === "v1" && parts[2]) {
    ref = parts[2];
    group = "storage";
  } else {
    return null;
  }
  if (!ref || !REF_RE.test(ref) || ref.length > 63 || !group) return null;
  return { ref, group };
}

/**
 * Increment forge.usage_daily for one finished request: one row per
 * project per day per route group (upsert, no per-request row). Never
 * throws and never blocks the response — it runs after the response
 * was sent (onResponse hook) and every failure is swallowed.
 */
export async function recordUsageRequest(req: FastifyRequest): Promise<void> {
  const classified = classifyUsageRequest(req.url || "");
  if (!classified) return;
  try {
    await pool.query(
      `INSERT INTO forge.usage_daily (project_ref, day, route_group, requests)
       SELECT $1, CURRENT_DATE, $2, 1
        WHERE EXISTS (SELECT 1 FROM forge.projects WHERE ref = $1)
       ON CONFLICT (project_ref, day, route_group)
       DO UPDATE SET requests = forge.usage_daily.requests + 1`,
      [classified.ref, classified.group],
    );
  } catch {
    /* usage counting must never break a request */
  }
}

/** Sum of real file sizes under a project's storage directory (derived
 * caches under dot-directories are excluded). */
function storageDiskBytes(ref: string): number {
  const root = path.join(config.storageDir, ref);
  let total = 0;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          total += fs.statSync(p).size;
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(root);
  return total;
}

// ---------------------------------------------------------------------------
// 6.13 Management API — personal access tokens
// ---------------------------------------------------------------------------

export interface ManagementIdentity {
  tokenId: string;
  consoleUserId: string;
  email: string;
}

/** Bearer auth for the Management API: only a `fbm_…` personal access
 * token is accepted — never a console session JWT, never a project key. */
export async function requireManagementToken(
  req: FastifyRequest,
): Promise<ManagementIdentity> {
  const header = req.headers.authorization || "";
  const m = header.match(/^Bearer\s+(.+)$/);
  if (!m || !m[1].startsWith("fbm_")) throw unauthorized("missing management token");
  const tokenHash = crypto.createHash("sha256").update(m[1]).digest("hex");
  const { rows } = await pool.query(
    `SELECT t.id, t.console_user_id, t.revoked_at, u.email, u.banned
       FROM forge.management_tokens t
       JOIN forge.console_users u ON u.id = t.console_user_id
      WHERE t.token_hash = $1`,
    [tokenHash],
  );
  if (rows.length === 0) throw unauthorized("invalid management token");
  if (rows[0].revoked_at) throw unauthorized("management token revoked");
  // Celah ban Fase 4: token management milik akun yang di-ban harus mati
  // saat akun di-ban — sebelumnya hanya revoked_at yang diperiksa, jadi
  // token fbm_ tetap jalan sampai pemiliknya mencabutnya manual.
  if (rows[0].banned) throw unauthorized("account is disabled");
  // Record last use (best-effort, awaited so the timestamp is real).
  await pool
    .query("UPDATE forge.management_tokens SET last_used_at = now() WHERE id = $1", [rows[0].id])
    .catch(() => undefined);
  return {
    tokenId: rows[0].id,
    consoleUserId: rows[0].console_user_id,
    email: rows[0].email,
  };
}

async function assertProjectOwnedBy(
  ref: string,
  consoleUserId: string,
): Promise<void> {
  // The Management API only manages projects the token owner owns.
  const { rows } = await pool.query(
    "SELECT 1 FROM forge.projects WHERE ref = $1 AND owner_id = $2",
    [ref, consoleUserId],
  );
  if (rows.length === 0) throw notFound("project not found");
}

// ---------------------------------------------------------------------------
// 6.1 Backups — registry SQL (forge rows for one project, for restore)
// ---------------------------------------------------------------------------

function sqlLit(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (v instanceof Date) return `'${v.toISOString()}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
}

function sqlJson(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  return `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`;
}

function sqlTextArray(v: unknown): string {
  if (!Array.isArray(v)) return "ARRAY[]::text[]";
  return `ARRAY[${v.map((x) => sqlLit(x)).join(", ")}]`;
}

/**
 * Build registry.sql: DELETE + INSERT statements that restore every
 * forge registry row for one project (project keys, table registry,
 * policies, secrets, buckets, file metadata, storage policies,
 * functions, webhooks). The project row itself is upserted (never
 * deleted — deleting it would cascade-delete the backup registry row
 * that points at this backup). Values are literal-escaped; the file
 * lives on disk under backups/<ref>/<id>/ and is never returned by
 * the API.
 */
async function buildRegistrySql(ref: string): Promise<string> {
  const lines: string[] = [
    "-- ForgeBase per-project backup: forge registry rows for project " + ref,
    "-- Generated by POST /api/v1/:ref/backups. Restore with psql -f registry.sql",
    "-- after the pg_dump (db.sql) has recreated the project schema.",
    "BEGIN;",
  ];
  const proj = await pool.query(
    `SELECT id, ref, name, api_key, anon_key, jwt_secret, owner_id, created_at
       FROM forge.projects WHERE ref = $1`,
    [ref],
  );
  if (proj.rows.length > 0) {
    const p = proj.rows[0];
    lines.push(
      `INSERT INTO forge.projects (id, ref, name, api_key, anon_key, jwt_secret, owner_id, created_at) VALUES ` +
        `(${sqlLit(p.id)}, ${sqlLit(p.ref)}, ${sqlLit(p.name)}, ${sqlLit(p.api_key)}, ${sqlLit(p.anon_key)}, ${sqlLit(p.jwt_secret)}, ${sqlLit(p.owner_id)}, ${sqlLit(p.created_at)}) ` +
        `ON CONFLICT (ref) DO UPDATE SET name = EXCLUDED.name, api_key = EXCLUDED.api_key, anon_key = EXCLUDED.anon_key, jwt_secret = EXCLUDED.jwt_secret;`,
    );
  }
  const dumpTable = async (
    table: string,
    columns: string[],
    build: (r: Record<string, unknown>) => string,
    orderBy = "created_at",
  ): Promise<void> => {
    const { rows } = await pool.query(
      `SELECT * FROM forge.${table} WHERE project_ref = $1 ORDER BY ${orderBy}`,
      [ref],
    );
    lines.push(`DELETE FROM forge.${table} WHERE project_ref = ${sqlLit(ref)};`);
    for (const r of rows) {
      lines.push(`INSERT INTO forge.${table} (${columns.join(", ")}) VALUES (${build(r)});`);
    }
  };
  await dumpTable(
    "project_tables",
    ["id", "project_ref", "table_name", "columns", "created_at"],
    (r) => `${sqlLit(r.id)}, ${sqlLit(r.project_ref)}, ${sqlLit(r.table_name)}, ${sqlJson(r.columns)}, ${sqlLit(r.created_at)}`,
  );
  await dumpTable(
    "table_policies",
    ["id", "project_ref", "table_name", "role", "operation", "allowed", "filter_column", "filter_value", "created_at"],
    (r) =>
      `${sqlLit(r.id)}, ${sqlLit(r.project_ref)}, ${sqlLit(r.table_name)}, ${sqlLit(r.role)}, ${sqlLit(r.operation)}, ${sqlLit(r.allowed)}, ${sqlLit(r.filter_column)}, ${sqlLit(r.filter_value)}, ${sqlLit(r.created_at)}`,
  );
  await dumpTable(
    "column_privileges",
    ["id", "project_ref", "table_name", "column_name", "role", "can_read", "can_write", "created_at"],
    (r) =>
      `${sqlLit(r.id)}, ${sqlLit(r.project_ref)}, ${sqlLit(r.table_name)}, ${sqlLit(r.column_name)}, ${sqlLit(r.role)}, ${sqlLit(r.can_read)}, ${sqlLit(r.can_write)}, ${sqlLit(r.created_at)}`,
  );
  await dumpTable(
    "project_secrets",
    ["id", "project_ref", "key", "value", "table_name", "created_at"],
    (r) => `${sqlLit(r.id)}, ${sqlLit(r.project_ref)}, ${sqlLit(r.key)}, ${sqlLit(r.value)}, ${sqlLit(r.table_name)}, ${sqlLit(r.created_at)}`,
  );
  await dumpTable(
    "buckets",
    ["id", "project_ref", "name", "public", "created_at"],
    (r) => `${sqlLit(r.id)}, ${sqlLit(r.project_ref)}, ${sqlLit(r.name)}, ${sqlLit(r.public)}, ${sqlLit(r.created_at)}`,
  );
  await dumpTable(
    "files",
    ["id", "project_ref", "bucket", "path", "size", "mime", "created_at"],
    (r) => `${sqlLit(r.id)}, ${sqlLit(r.project_ref)}, ${sqlLit(r.bucket)}, ${sqlLit(r.path)}, ${sqlLit(r.size)}, ${sqlLit(r.mime)}, ${sqlLit(r.created_at)}`,
  );
  await dumpTable(
    "storage_policies",
    ["id", "project_ref", "bucket", "role", "can_read", "can_write", "created_at"],
    (r) =>
      `${sqlLit(r.id)}, ${sqlLit(r.project_ref)}, ${sqlLit(r.bucket)}, ${sqlLit(r.role)}, ${sqlLit(r.can_read)}, ${sqlLit(r.can_write)}, ${sqlLit(r.created_at)}`,
  );
  await dumpTable(
    "functions",
    ["id", "project_ref", "slug", "code", "created_at", "updated_at"],
    (r) =>
      `${sqlLit(r.id)}, ${sqlLit(r.project_ref)}, ${sqlLit(r.slug)}, ${sqlLit(r.code)}, ${sqlLit(r.created_at)}, ${sqlLit(r.updated_at)}`,
  );
  await dumpTable(
    "webhooks",
    ["id", "project_ref", "table_name", "events", "url", "secret", "active", "created_at"],
    (r) =>
      `${sqlLit(r.id)}, ${sqlLit(r.project_ref)}, ${sqlLit(r.table_name)}, ${sqlTextArray(r.events)}, ${sqlLit(r.url)}, ${sqlLit(r.secret)}, ${sqlLit(r.active)}, ${sqlLit(r.created_at)}`,
  );
  lines.push("COMMIT;");
  return lines.join("\n") + "\n";
}

function dirSizeBytes(dir: string): number {
  let total = 0;
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          total += fs.statSync(p).size;
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(dir);
  return total;
}

async function runPg(args: string[], inputFile: string): Promise<void> {
  try {
    await execFileAsync(args[0], args.slice(1), { maxBuffer: 10 * 1024 * 1024 });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr || (err as Error).message || "command failed";
    throw new ApiError(500, `${path.basename(inputFile)} failed: ${String(stderr).slice(0, 500)}`);
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerPlatformExtrasRoutes(app: FastifyInstance): void {
  // ---- 6.10 Usage -------------------------------------------------------
  // GET /api/v1/:ref/usage (user) ?days=30 — real counts from live data.
  app.get("/api/v1/:ref/usage", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const q = req.query as Record<string, string | undefined>;
    const daysRaw = Number(q.days ?? 30);
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.floor(daysRaw), 1), 90) : 30;

    const tablesRes = await pool.query(
      "SELECT table_name FROM forge.project_tables WHERE project_ref = $1 ORDER BY table_name",
      [ref],
    );
    const tables: { name: string; rows: number | null }[] = [];
    for (const t of tablesRes.rows) {
      try {
        const c = await pool.query(`SELECT count(*)::int AS c FROM ${qi(`p_${ref}`)}.${qi(t.table_name)}`);
        tables.push({ name: t.table_name, rows: c.rows[0].c });
      } catch {
        tables.push({ name: t.table_name, rows: null });
      }
    }

    const filesRes = await pool.query(
      "SELECT count(*)::int AS files, COALESCE(sum(size),0)::bigint AS bytes FROM forge.files WHERE project_ref = $1",
      [ref],
    );
    const runsRes = await pool.query(
      `SELECT slug, count(*)::int AS invocations FROM forge.function_runs
        WHERE project_ref = $1 GROUP BY slug ORDER BY invocations DESC`,
      [ref],
    );
    const totalRuns = runsRes.rows.reduce((s: number, r: { invocations: number }) => s + r.invocations, 0);
    const usersRes = await pool.query(
      "SELECT count(*)::int AS c FROM forge.users WHERE project_ref = $1",
      [ref],
    );
    const auditRes = await pool.query(
      `SELECT count(*)::int AS c FROM forge.audit_log
        WHERE project_ref = $1 AND created_at >= now() - make_interval(days => $2::int)`,
      [ref, days],
    );
    const reqRes = await pool.query(
      `SELECT day::text AS day, route_group, sum(requests)::bigint AS requests
         FROM forge.usage_daily
        WHERE project_ref = $1 AND day >= CURRENT_DATE - $2::int
        GROUP BY day, route_group ORDER BY day ASC, route_group ASC`,
      [ref, days],
    );
    const byGroup: Record<string, number> = {};
    let totalRequests = 0;
    for (const r of reqRes.rows) {
      const n = Number(r.requests);
      byGroup[r.route_group] = (byGroup[r.route_group] || 0) + n;
      totalRequests += n;
    }

    return {
      project_ref: ref,
      days,
      generated_at: new Date().toISOString(),
      tables,
      table_count: tables.length,
      total_rows: tables.reduce((s, t) => s + (t.rows ?? 0), 0),
      storage: {
        files: filesRes.rows[0].files,
        bytes_db: Number(filesRes.rows[0].bytes),
        bytes_disk: storageDiskBytes(ref),
      },
      functions: {
        total_invocations: totalRuns,
        by_function: runsRes.rows,
      },
      end_users: usersRes.rows[0].c,
      audit_writes: auditRes.rows[0].c,
      requests: {
        total: totalRequests,
        by_group: byGroup,
        by_day: reqRes.rows.map((r: { day: string; route_group: string; requests: string }) => ({
          day: r.day,
          route_group: r.route_group,
          requests: Number(r.requests),
        })),
      },
    };
  });

  // ---- 6.15 Advisors ----------------------------------------------------
  // GET /api/v1/:ref/advisors (user) — checks computed live from real data.
  app.get("/api/v1/:ref/advisors", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    interface Finding {
      id: string;
      check: string;
      severity: "warning" | "info";
      title: string;
      detail: string;
      object_type: string;
      object_name: string;
    }
    const findings: Finding[] = [];

    // (a) Table with zero RLS policies — open to anon by default.
    const noPolicy = await pool.query(
      `SELECT table_name FROM forge.project_tables pt WHERE pt.project_ref = $1
        AND NOT EXISTS (SELECT 1 FROM forge.table_policies tp
                         WHERE tp.project_ref = $1 AND tp.table_name = pt.table_name)
        ORDER BY table_name`,
      [ref],
    );
    for (const r of noPolicy.rows) {
      findings.push({
        id: `rls_disabled:${r.table_name}`,
        check: "rls_disabled",
        severity: "warning",
        title: `Table "${r.table_name}" has no row-level security policies`,
        detail:
          "With no policies, the table is open to anon access by default. Add an allow or deny policy for the anon role in the Table Editor.",
        object_type: "table",
        object_name: r.table_name,
      });
    }

    // (b) Table with no index besides the primary key.
    const noIndex = await pool.query(
      `SELECT c.relname AS table_name FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind = 'r'
          AND NOT EXISTS (
            SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND NOT i.indisprimary
          )
        ORDER BY table_name`,
      [`p_${ref}`],
    );
    for (const r of noIndex.rows) {
      findings.push({
        id: `missing_index:${r.table_name}`,
        check: "missing_index",
        severity: "info",
        title: `Table "${r.table_name}" has no index besides the primary key`,
        detail:
          "Queries that filter or sort on other columns will scan the whole table. Add an index on the columns you filter by.",
        object_type: "table",
        object_name: r.table_name,
      });
    }

    // (c) Public bucket containing files.
    const pubBuckets = await pool.query(
      `SELECT b.name, count(f.id)::int AS files FROM forge.buckets b
         JOIN forge.files f ON f.project_ref = b.project_ref AND f.bucket = b.name
        WHERE b.project_ref = $1 AND b.public = true
        GROUP BY b.name ORDER BY b.name`,
      [ref],
    );
    for (const r of pubBuckets.rows) {
      findings.push({
        id: `public_bucket_with_files:${r.name}`,
        check: "public_bucket_with_files",
        severity: "warning",
        title: `Public bucket "${r.name}" contains ${r.files} file(s)`,
        detail:
          "Anyone can download these files without a key. Make the bucket private (or add a storage policy) if the files should not be public.",
        object_type: "bucket",
        object_name: r.name,
      });
    }

    // (d) Project API key never rotated (created / last rotated > 90 days ago).
    const projRow = await pool.query(
      "SELECT created_at FROM forge.projects WHERE ref = $1",
      [ref],
    );
    const lastRotate = await pool.query(
      `SELECT max(created_at) AS at FROM forge.audit_log
        WHERE project_ref = $1 AND action = 'key.rotate'`,
      [ref],
    );
    const base = lastRotate.rows[0]?.at
      ? new Date(lastRotate.rows[0].at)
      : new Date(projRow.rows[0].created_at);
    const ageDays = Math.floor((Date.now() - base.getTime()) / (24 * 60 * 60 * 1000));
    if (ageDays > 90) {
      findings.push({
        id: "api_key_not_rotated",
        check: "api_key_not_rotated",
        severity: "info",
        title: `Project API key has not been rotated in ${ageDays} days`,
        detail: lastRotate.rows[0]?.at
          ? "The last key rotation was more than 90 days ago. Rotate the keys from the Project Overview or Project Settings page."
          : "The keys have never been rotated since the project was created more than 90 days ago. Rotate the keys from the Project Overview or Project Settings page.",
        object_type: "project",
        object_name: ref,
      });
    }

    return { project_ref: ref, checked_at: new Date().toISOString(), findings };
  });

  // ---- 6.8 Log drains ---------------------------------------------------
  const drainPublic = (r: Record<string, unknown>) => ({
    id: r.id,
    project_ref: r.project_ref,
    url: r.url,
    secret_header_name: r.secret_header_name,
    has_secret_header: Boolean(r.secret_header_value),
    active: r.active,
    created_at: r.created_at,
  });

  function validateDrainBody(body: Record<string, unknown>): {
    url: string;
    secret_header_name: string | null;
    secret_header_value: string | null;
  } {
    const url = body.url as string;
    if (typeof url !== "string") throw badRequest("url is required");
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw badRequest("url must be a valid http(s) URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw badRequest("url must be a valid http(s) URL");
    const name = body.secret_header_name as string | undefined;
    const value = body.secret_header_value as string | undefined;
    if ((name && !value) || (!name && value))
      throw badRequest("secret_header_name and secret_header_value must be set together");
    if (name !== undefined && name !== null && (typeof name !== "string" || !/^[A-Za-z0-9-]+$/.test(name)))
      throw badRequest("secret_header_name must be a valid HTTP header name");
    return {
      url,
      secret_header_name: name || null,
      secret_header_value: value || null,
    };
  }

  // GET /api/v1/:ref/log-drains (user) — secret values are never returned.
  app.get("/api/v1/:ref/log-drains", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT id, project_ref, url, secret_header_name, secret_header_value, active, created_at
         FROM forge.log_drains WHERE project_ref = $1 ORDER BY created_at DESC`,
      [ref],
    );
    return rows.map(drainPublic);
  });

  // POST /api/v1/:ref/log-drains (user)
  app.post("/api/v1/:ref/log-drains", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const v = validateDrainBody(body);
    const { rows } = await pool.query(
      `INSERT INTO forge.log_drains (project_ref, url, secret_header_name, secret_header_value)
       VALUES ($1,$2,$3,$4)
       RETURNING id, project_ref, url, secret_header_name, secret_header_value, active, created_at`,
      [ref, v.url, v.secret_header_name, v.secret_header_value],
    );
    await logAudit(user.email, "log_drain.create", ref, { url: v.url });
    return reply.code(201).send(drainPublic(rows[0]));
  });

  // POST /api/v1/:ref/log-drains/:id/test (user) — real POST to the drain.
  app.post("/api/v1/:ref/log-drains/:id/test", async (req) => {
    const { ref, id } = req.params as { ref: string; id: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT id, url, secret_header_name, secret_header_value
         FROM forge.log_drains WHERE id = $1 AND project_ref = $2`,
      [id, ref],
    );
    if (rows.length === 0) throw notFound("log drain not found");
    const result = await testLogDrain(rows[0], ref);
    await pool
      .query(
        `INSERT INTO forge.log_drain_deliveries (drain_id, event, http_status, error)
         VALUES ($1,'test',$2,$3)`,
        [id, result.http_status, result.error],
      )
      .catch(() => undefined);
    return result;
  });

  // GET /api/v1/:ref/log-drains/:id/deliveries (user)
  app.get("/api/v1/:ref/log-drains/:id/deliveries", async (req) => {
    const { ref, id } = req.params as { ref: string; id: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT d.id, d.event, d.http_status, d.error, d.created_at
         FROM forge.log_drain_deliveries d
         JOIN forge.log_drains ld ON ld.id = d.drain_id
        WHERE d.drain_id = $1 AND ld.project_ref = $2
        ORDER BY d.created_at DESC LIMIT 50`,
      [id, ref],
    );
    return rows;
  });

  // DELETE /api/v1/:ref/log-drains/:id (user)
  app.delete("/api/v1/:ref/log-drains/:id", async (req, reply) => {
    const { ref, id } = req.params as { ref: string; id: string };
    const { user } = await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "DELETE FROM forge.log_drains WHERE id = $1 AND project_ref = $2 RETURNING id, url",
      [id, ref],
    );
    if (rows.length === 0) throw notFound("log drain not found");
    await logAudit(user.email, "log_drain.delete", ref, { url: rows[0].url });
    return reply.code(204).send();
  });

  // ---- 6.13 Management personal access tokens --------------------------
  // POST /api/v1/management-tokens (console JWT) — the token is returned
  // ONCE here and never again; only its SHA-256 hash is stored.
  app.post("/api/v1/management-tokens", async (req, reply) => {
    const user = await requireConsoleUserLive(req);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.name !== "string" || !body.name.trim())
      throw badRequest("name required");
    const token = "fbm_" + crypto.randomBytes(36).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const { rows } = await pool.query(
      `INSERT INTO forge.management_tokens (console_user_id, name, token_hash, token_prefix)
       VALUES ($1,$2,$3,$4)
       RETURNING id, name, token_prefix, created_at, last_used_at, revoked_at`,
      [user.id, body.name.trim(), tokenHash, token.slice(0, 12)],
    );
    await logAudit(user.email, "management_token.create", null, { name: body.name.trim() });
    return reply.code(201).send({ ...rows[0], token });
  });

  // GET /api/v1/management-tokens (console JWT) — hashes are never returned.
  app.get("/api/v1/management-tokens", async (req) => {
    const user = await requireConsoleUserLive(req);
    const { rows } = await pool.query(
      `SELECT id, name, token_prefix, created_at, last_used_at, revoked_at
         FROM forge.management_tokens WHERE console_user_id = $1 ORDER BY created_at DESC`,
      [user.id],
    );
    return rows;
  });

  // DELETE /api/v1/management-tokens/:id (console JWT) — revoke.
  app.delete("/api/v1/management-tokens/:id", async (req, reply) => {
    const user = await requireConsoleUserLive(req);
    const { id } = req.params as { id: string };
    const { rows } = await pool.query(
      `UPDATE forge.management_tokens SET revoked_at = now()
        WHERE id = $1 AND console_user_id = $2 AND revoked_at IS NULL RETURNING id`,
      [id, user.id],
    );
    if (rows.length === 0) throw notFound("token not found or already revoked");
    await logAudit(user.email, "management_token.revoke", null, {});
    return reply.code(204).send();
  });

  // ---- 6.13 Management API (Bearer fbm_… token only) --------------------
  app.get("/api/v1/management/projects", async (req) => {
    const mgmt = await requireManagementToken(req);
    const { rows } = await pool.query(
      `SELECT id, ref, name, created_at FROM forge.projects
        WHERE owner_id = $1 ORDER BY created_at DESC`,
      [mgmt.consoleUserId],
    );
    return rows;
  });

  app.post("/api/v1/management/projects", async (req, reply) => {
    const mgmt = await requireManagementToken(req);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.name !== "string" || !body.name.trim())
      throw badRequest("name required");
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
        [ref, body.name.trim(), apiKey, anonKey, jwtSecret, mgmt.consoleUserId],
      );
      await client.query("SELECT forge.create_project_schema($1)", [ref]);
      await client.query("COMMIT");
      const p = rows[0];
      await logAudit(mgmt.email, "project.create", ref, { via: "management_api" });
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

  app.get("/api/v1/management/projects/:ref", async (req) => {
    const mgmt = await requireManagementToken(req);
    const { ref } = req.params as { ref: string };
    await assertProjectOwnedBy(ref, mgmt.consoleUserId, );
    const { rows } = await pool.query(
      "SELECT id, ref, name, created_at FROM forge.projects WHERE ref = $1",
      [ref],
    );
    return rows[0];
  });

  app.get("/api/v1/management/projects/:ref/keys", async (req) => {
    const mgmt = await requireManagementToken(req);
    const { ref } = req.params as { ref: string };
    await assertProjectOwnedBy(ref, mgmt.consoleUserId, );
    const { rows } = await pool.query(
      "SELECT api_key, anon_key FROM forge.projects WHERE ref = $1",
      [ref],
    );
    return { apiKey: rows[0].api_key, anonKey: rows[0].anon_key };
  });

  app.delete("/api/v1/management/projects/:ref", async (req, reply) => {
    const mgmt = await requireManagementToken(req);
    const { ref } = req.params as { ref: string };
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        "DELETE FROM forge.projects WHERE ref = $1 AND owner_id = $2 RETURNING ref",
        [ref, mgmt.consoleUserId],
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
    const dir = path.join(config.storageDir, ref);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    await logAudit(mgmt.email, "project.delete", ref, { via: "management_api" });
    return reply.code(204).send();
  });

  // ---- 6.1 / 1.16 Per-project backups + restore -------------------------
  // POST /api/v1/:ref/backups (user) — pg_dump of the project schema +
  // registry SQL + storage tar, under backups/<ref>/<id>/.
  app.post("/api/v1/:ref/backups", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const id = crypto.randomUUID();
    const dir = path.join(BACKUPS_ROOT, ref, id);
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, "db.sql");
    const registryFile = path.join(dir, "registry.sql");
    const storageFile = path.join(dir, "storage.tar.gz");
    try {
      await execFileAsync("pg_dump", [config.databaseUrl, "-n", `p_${ref}`, "-f", dbFile], {
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      const stderr = (err as { stderr?: string }).stderr || (err as Error).message;
      throw new ApiError(500, `pg_dump failed: ${String(stderr).slice(0, 500)}`);
    }
    const registrySql = await buildRegistrySql(ref);
    fs.writeFileSync(registryFile, registrySql, "utf8");
    const storageDir = path.join(config.storageDir, ref);
    let hasStorage = false;
    if (fs.existsSync(storageDir)) {
      try {
        await execFileAsync("tar", ["-czf", storageFile, "-C", config.storageDir, ref], {
          maxBuffer: 10 * 1024 * 1024,
        });
        hasStorage = true;
      } catch {
        hasStorage = false;
      }
    }
    const tablesRes = await pool.query(
      "SELECT count(*)::int AS c FROM forge.project_tables WHERE project_ref = $1",
      [ref],
    );
    const filesRes = await pool.query(
      "SELECT count(*)::int AS files, COALESCE(sum(size),0)::bigint AS bytes FROM forge.files WHERE project_ref = $1",
      [ref],
    );
    const dbBytes = fs.existsSync(dbFile) ? fs.statSync(dbFile).size : 0;
    const storageBytes = hasStorage && fs.existsSync(storageFile) ? fs.statSync(storageFile).size : 0;
    const { rows } = await pool.query(
      `INSERT INTO forge.backups (id, project_ref, size_bytes, db_bytes, storage_bytes, file_count, table_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id, project_ref, size_bytes, db_bytes, storage_bytes, file_count, table_count, created_at`,
      [id, ref, dbBytes + storageBytes, dbBytes, storageBytes, filesRes.rows[0].files, tablesRes.rows[0].c],
    );
    await logAudit(user.email, "backup.create", ref, { backup_id: id });
    return reply.code(201).send(rows[0]);
  });

  // GET /api/v1/:ref/backups (user)
  app.get("/api/v1/:ref/backups", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT id, project_ref, size_bytes, db_bytes, storage_bytes, file_count, table_count, created_at
         FROM forge.backups WHERE project_ref = $1 ORDER BY created_at DESC`,
      [ref],
    );
    return rows;
  });

  // GET /api/v1/:ref/backups/:id/download (user) ?file=db|storage
  app.get("/api/v1/:ref/backups/:id/download", async (req, reply) => {
    const { ref, id } = req.params as { ref: string; id: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT id FROM forge.backups WHERE id = $1 AND project_ref = $2",
      [id, ref],
    );
    if (rows.length === 0) throw notFound("backup not found");
    const q = req.query as Record<string, string | undefined>;
    const which = q.file === "storage" ? "storage" : "db";
    const file = path.join(BACKUPS_ROOT, ref, id, which === "storage" ? "storage.tar.gz" : "db.sql");
    if (!fs.existsSync(file)) throw notFound("backup file not found on disk");
    reply.header(
      "Content-Disposition",
      `attachment; filename="${ref}-${id}.${which === "storage" ? "tar.gz" : "sql"}"`,
    );
    reply.header("Content-Type", which === "storage" ? "application/gzip" : "application/sql");
    return reply.send(fs.createReadStream(file));
  });

  // POST /api/v1/:ref/backups/:id/restore (user) — drop the project
  // schema and recreate it from db.sql + registry.sql, then restore
  // the storage files from storage.tar.gz.
  app.post("/api/v1/:ref/backups/:id/restore", async (req, reply) => {
    const { ref, id } = req.params as { ref: string; id: string };
    const { user } = await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT id FROM forge.backups WHERE id = $1 AND project_ref = $2",
      [id, ref],
    );
    if (rows.length === 0) throw notFound("backup not found");
    const dir = path.join(BACKUPS_ROOT, ref, id);
    const dbFile = path.join(dir, "db.sql");
    const registryFile = path.join(dir, "registry.sql");
    const storageFile = path.join(dir, "storage.tar.gz");
    if (!fs.existsSync(dbFile) || !fs.existsSync(registryFile))
      throw notFound("backup files not found on disk");
    await pool.query(`DROP SCHEMA IF EXISTS ${qi(`p_${ref}`)} CASCADE`);
    await runPg(["psql", config.databaseUrl, "-v", "ON_ERROR_STOP=1", "-q", "-f", dbFile], dbFile);
    await runPg(["psql", config.databaseUrl, "-v", "ON_ERROR_STOP=1", "-q", "-f", registryFile], registryFile);
    if (fs.existsSync(storageFile)) {
      const storageDir = path.join(config.storageDir, ref);
      try {
        fs.rmSync(storageDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      await runPg(["tar", "--no-same-owner", "-xzf", storageFile, "-C", config.storageDir], storageFile);
    }
    await logAudit(user.email, "backup.restore", ref, { backup_id: id });
    return reply.send({ ok: true, id, project_ref: ref, restored_at: new Date().toISOString() });
  });

  // DELETE /api/v1/:ref/backups/:id (user)
  app.delete("/api/v1/:ref/backups/:id", async (req, reply) => {
    const { ref, id } = req.params as { ref: string; id: string };
    const { user } = await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "DELETE FROM forge.backups WHERE id = $1 AND project_ref = $2 RETURNING id",
      [id, ref],
    );
    if (rows.length === 0) throw notFound("backup not found");
    try {
      fs.rmSync(path.join(BACKUPS_ROOT, ref, id), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    await logAudit(user.email, "backup.delete", ref, { backup_id: id });
    return reply.code(204).send();
  });
}
