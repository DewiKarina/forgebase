import type { FastifyInstance } from "fastify";
import * as crypto from "crypto";
import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLInt,
  GraphQLList,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  Kind,
  graphql as runGraphQL,
  type GraphQLFieldConfig,
  type GraphQLInputType,
  type GraphQLOutputType,
} from "graphql";
import { pool } from "../db";
import { requireConsoleUserLive, requireConsoleProject, requireProjectAccess, getProjectByRef, type ProjectRole } from "../auth";
import {
  badRequest,
  notFound,
  conflict,
  isValidIdent,
  qi,
  validateValue,
  dbError,
  ApiError,
  COLUMN_TYPES,
  type ColumnDef,
} from "../util";
import { getTableDef, projectSchema } from "./tables";
import { policyFilterWhere } from "./policies";
import { logAudit } from "./audit";
import { logDataAudit, actorFromProjectAccess } from "../dataAudit";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Postgres type for a column definition (vector carries dimensions,
 * numeric carries optional precision/scale). */
export function pgTypeFor(col: ColumnDef): string {
  if (col.type === "vector") return `vector(${col.dimensions ?? 3})`;
  if (col.type === "numeric") {
    if (col.precision !== undefined)
      return `numeric(${col.precision}${col.scale !== undefined ? `,${col.scale}` : ""})`;
    return "numeric";
  }
  const map: Record<string, string> = {
    text: "text",
    integer: "integer",
    real: "double precision",
    boolean: "boolean",
    timestamp: "timestamptz",
    jsonb: "jsonb",
    uuid: "uuid",
    date: "date",
    bigint: "bigint",
  };
  return map[col.type];
}

// ---------------------------------------------------------------------------
// Column privileges (1.17) — shared by the REST read/write paths.
// ---------------------------------------------------------------------------

export interface ColumnPrivilege {
  id: string;
  project_ref: string;
  table_name: string;
  column_name: string;
  role: "anon" | "authenticated";
  can_read: boolean;
  can_write: boolean;
  created_at: string;
}

export async function getColumnPrivileges(
  ref: string,
  table: string,
  role?: "anon" | "authenticated",
): Promise<ColumnPrivilege[]> {
  const params: unknown[] = [ref, table];
  let sql =
    `SELECT id, project_ref, table_name, column_name, role, can_read, can_write, created_at
       FROM forge.column_privileges WHERE project_ref = $1 AND table_name = $2`;
  if (role) {
    sql += ` AND role = $3`;
    params.push(role);
  }
  sql += ` ORDER BY column_name, role`;
  const { rows } = await pool.query(sql, params);
  return rows as ColumnPrivilege[];
}

/** Columns this role may not read (empty for the service role). */
export async function deniedReadColumns(
  ref: string,
  table: string,
  role: ProjectRole,
): Promise<Set<string>> {
  if (role === "service") return new Set();
  const privs = await getColumnPrivileges(ref, table, role);
  return new Set(privs.filter((p) => !p.can_read).map((p) => p.column_name));
}

/** Columns this role may not write (empty for the service role). */
export async function deniedWriteColumns(
  ref: string,
  table: string,
  role: ProjectRole,
): Promise<Set<string>> {
  if (role === "service") return new Set();
  const privs = await getColumnPrivileges(ref, table, role);
  return new Set(privs.filter((p) => !p.can_write).map((p) => p.column_name));
}

/** Remove denied columns from result rows (documented read behaviour). */
export function stripDeniedColumns(
  rows: Record<string, unknown>[],
  denied: Set<string>,
): Record<string, unknown>[] {
  if (denied.size === 0) return rows;
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) if (!denied.has(k)) out[k] = v;
    return out;
  });
}

/** Reject a write that includes a column this role may not write. */
export async function checkColumnWrite(
  ref: string,
  table: string,
  role: ProjectRole,
  keys: string[],
): Promise<void> {
  const denied = await deniedWriteColumns(ref, table, role);
  for (const key of keys) {
    if (denied.has(key)) {
      throw new ApiError(
        400,
        `column privilege denies ${role} writes to column ${key} on ${table}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Webhooks (1.5) — fire after a committed write, never failing the write.
// ---------------------------------------------------------------------------

export interface WebhookRow {
  id: string;
  url: string;
  secret: string;
}

async function logWebhookDelivery(
  webhookId: string,
  event: string,
  httpStatus: number | null,
  attempts: number,
  error: string | null,
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO forge.webhook_deliveries (webhook_id, event, http_status, attempts, error)
       VALUES ($1,$2,$3,$4,$5)`,
      [webhookId, event, httpStatus, attempts, error],
    );
  } catch {
    // Delivery logging must never break the write path.
  }
}

async function deliverWebhook(
  wh: WebhookRow,
  ref: string,
  table: string,
  event: string,
  record: Record<string, unknown> | null,
  oldRecord: Record<string, unknown> | null,
): Promise<{ delivered: boolean; http_status: number | null; attempts: number; error: string | null }> {
  const body = JSON.stringify({
    event,
    project: ref,
    table,
    record,
    old_record: oldRecord ?? null,
  });
  const signature = crypto.createHmac("sha256", wh.secret).update(body).digest("hex");
  let attempts = 0;
  let httpStatus: number | null = null;
  let error: string | null = null;
  for (let i = 0; i < 3; i++) {
    attempts++;
    try {
      const res = await fetch(wh.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ForgeBase-Signature": signature,
        },
        body,
        signal: AbortSignal.timeout(5000),
      });
      httpStatus = res.status;
      if (res.ok) {
        error = null;
        break;
      }
      error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).message || "fetch failed";
      httpStatus = null;
    }
    if (i < 2) await sleep(300 * 2 ** i);
  }
  await logWebhookDelivery(wh.id, event, httpStatus, attempts, error);
  return { delivered: error === null, http_status: httpStatus, attempts, error };
}

/** Fire all active webhooks for (project, table, event). Fire-and-forget. */
export async function fireWebhooks(
  ref: string,
  table: string,
  event: "INSERT" | "UPDATE" | "DELETE",
  record: Record<string, unknown> | null,
  oldRecord: Record<string, unknown> | null,
): Promise<void> {
  let rows: WebhookRow[];
  try {
    const res = await pool.query(
      `SELECT id, url, secret FROM forge.webhooks
        WHERE project_ref = $1 AND table_name = $2 AND active = true
          AND $3 = ANY(events)`,
      [ref, table, event.toLowerCase()],
    );
    rows = res.rows as WebhookRow[];
  } catch {
    return; // never fail the original write
  }
  for (const wh of rows) {
    // Deliberately not awaited by the caller; each delivery logs itself.
    void deliverWebhook(wh, ref, table, event, record, oldRecord).catch(() => undefined);
  }
}

const WEBHOOK_EVENTS = ["insert", "update", "delete"] as const;

function validateWebhookBody(body: Record<string, unknown>): {
  table_name: string;
  events: string[];
  url: string;
  secret: string;
} {
  const tableName = body.table_name as string;
  if (!isValidIdent(tableName)) throw badRequest("invalid table_name (only [a-z0-9_])");
  const events = body.events as unknown;
  if (!Array.isArray(events) || events.length === 0)
    throw badRequest("events must be a non-empty array of insert, update, delete");
  for (const e of events) {
    if (typeof e !== "string" || !(WEBHOOK_EVENTS as readonly string[]).includes(e.toLowerCase()))
      throw badRequest(`invalid webhook event: ${String(e)}`);
  }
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
  const secret = body.secret as string;
  if (typeof secret !== "string" || secret.length < 8)
    throw badRequest("secret is required (at least 8 characters, used for the HMAC signature)");
  return { table_name: tableName, events: (events as string[]).map((e) => e.toLowerCase()), url, secret };
}

// ---------------------------------------------------------------------------
// RPC / database functions (1.12)
// ---------------------------------------------------------------------------

const RPC_ARG_TYPES: readonly string[] = COLUMN_TYPES;
const RPC_RETURN_TYPES: readonly string[] = [...COLUMN_TYPES, "void", "trigger"];
/** Scalar types a SETOF / TABLE return may carry. bigint/numeric are
 *  output-only (count() etc.): they are never accepted as RPC arguments. */
const RPC_SETOF_TYPES: readonly string[] = [...COLUMN_TYPES, "bigint", "numeric"];
/** Roles that may be granted permission to call an RPC function. */
const RPC_ROLES: readonly string[] = ["anon", "authenticated", "service"];

function pgTypeForRpc(type: string): string {
  if (type === "real") return "double precision";
  if (type === "timestamp") return "timestamptz";
  return type;
}

/** A validated RPC return definition: one scalar, SETOF <scalar>, or
 *  TABLE (<validated columns>). Column names must be plain identifiers
 *  and types come from the allow-list above, so no raw SQL from the
 *  caller can reach the CREATE FUNCTION statement. */
type RpcReturns =
  | { kind: "scalar"; type: string }
  | { kind: "setof"; type: string }
  | { kind: "table"; columns: { name: string; type: string }[] };

function parseRpcReturns(raw: unknown): RpcReturns {
  if (typeof raw === "string") {
    if (!RPC_RETURN_TYPES.includes(raw))
      throw badRequest(
        `invalid returns type: ${raw} (allowed: ${RPC_RETURN_TYPES.join(", ")}, ` +
          `or {"setof": "<type>"} / {"table": [{"name", "type"}]})`,
      );
    return { kind: "scalar", type: raw };
  }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.setof === "string" && obj.table === undefined) {
      if (!RPC_SETOF_TYPES.includes(obj.setof))
        throw badRequest(
          `invalid setof type: ${obj.setof} (allowed: ${RPC_SETOF_TYPES.join(", ")})`,
        );
      return { kind: "setof", type: obj.setof };
    }
    if (Array.isArray(obj.table) && obj.setof === undefined) {
      const cols = obj.table as unknown[];
      if (cols.length === 0 || cols.length > 64)
        throw badRequest("table returns needs 1..64 columns");
      const seen = new Set<string>();
      const columns = cols.map((c) => {
        const col = c as Record<string, unknown>;
        if (!isValidIdent(col.name))
          throw badRequest(`invalid return column name: ${String(col.name)} (only [a-z0-9_])`);
        if (typeof col.type !== "string" || !RPC_SETOF_TYPES.includes(col.type))
          throw badRequest(
            `invalid return column type: ${String(col.type)} (allowed: ${RPC_SETOF_TYPES.join(", ")})`,
          );
        const name = String(col.name).toLowerCase();
        if (seen.has(name)) throw badRequest(`duplicate return column: ${name}`);
        seen.add(name);
        return { name, type: col.type as string };
      });
      return { kind: "table", columns };
    }
  }
  throw badRequest(
    "invalid returns: use a scalar type, {\"setof\": \"<type>\"}, or " +
      "{\"table\": [{\"name\": \"<col>\", \"type\": \"<type>\"}]}",
  );
}

function rpcReturnsSql(r: RpcReturns): string {
  if (r.kind === "scalar") return r.type === "vector" ? "vector" : pgTypeForRpc(r.type);
  if (r.kind === "setof") return `SETOF ${pgTypeForRpc(r.type)}`;
  return `TABLE (${r.columns.map((c) => `${qi(c.name)} ${pgTypeForRpc(c.type)}`).join(", ")})`;
}

/** Validate the optional `allowed_roles` create field. `undefined` =
 *  legacy open default (no rows stored, every role may call — kept so
 *  pre-existing functions keep working). A non-empty array stores an
 *  explicit allow-list; an empty array is rejected here (use
 *  PUT /rpc/:name/roles with [] to re-open a locked function). */
function parseRpcAllowedRoles(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0)
    throw badRequest("allowed_roles must be a non-empty array, or omitted for the open default");
  const roles: string[] = [];
  for (const r of raw) {
    if (typeof r !== "string" || !RPC_ROLES.includes(r))
      throw badRequest(`invalid role: ${String(r)} (allowed: ${RPC_ROLES.join(", ")})`);
    if (!roles.includes(r)) roles.push(r);
  }
  return roles;
}

/** Allow-list for one function, or null when no rows exist (legacy open
 *  default: any role may call). */
async function getRpcAllowedRoles(ref: string, name: string): Promise<string[] | null> {
  const { rows } = await pool.query(
    `SELECT role FROM forge.rpc_authorizations
      WHERE project_ref = $1 AND function_name = $2 ORDER BY role`,
    [ref, name],
  );
  if (rows.length === 0) return null;
  return rows.map((r) => r.role as string);
}

/** Replace the allow-list for one function. `null` (or []) deletes all
 *  rows, restoring the legacy open default. */
async function setRpcAllowedRoles(
  ref: string,
  name: string,
  roles: string[] | null,
): Promise<void> {
  await pool.query(
    `DELETE FROM forge.rpc_authorizations WHERE project_ref = $1 AND function_name = $2`,
    [ref, name],
  );
  if (roles) {
    for (const role of roles) {
      await pool.query(
        `INSERT INTO forge.rpc_authorizations (project_ref, function_name, role)
           VALUES ($1, $2, $3) ON CONFLICT (project_ref, function_name, role) DO NOTHING`,
        [ref, name, role],
      );
    }
  }
}

/** Map a Postgres type name back to a ForgeBase column type (for RPC args). */
function columnTypeForPg(pgType: string): string | null {
  const t = pgType.trim().toLowerCase();
  if (t === "text") return "text";
  if (t === "integer") return "integer";
  if (t === "double precision" || t === "real") return "real";
  if (t === "boolean") return "boolean";
  if (t === "timestamp with time zone" || t === "timestamp without time zone") return "timestamp";
  if (t === "jsonb") return "jsonb";
  if (t === "uuid") return "uuid";
  if (t === "vector" || t.startsWith("vector(")) return "vector";
  if (t === "numeric" || t.startsWith("numeric(")) return "numeric";
  if (t === "date") return "date";
  if (t === "bigint") return "bigint";
  return null;
}

const RPC_BODY_BLOCKED_RE =
  /\b(CREATE\s+EXTENSION|DROP\s+EXTENSION|CREATE\s+ROLE|ALTER\s+ROLE|DROP\s+ROLE|CREATE\s+SCHEMA|DROP\s+SCHEMA|CREATE\s+DATABASE|DROP\s+DATABASE|ALTER\s+SYSTEM|GRANT\s|REVOKE\s|COPY\s|TRUNCATE\s|VACUUM|CLUSTER\s|CREATE\s+TABLE|DROP\s+TABLE|ALTER\s+TABLE)\b/i;
const FORGE_SCHEMA_RE = /\bforge\s*\./i;

interface RpcFunction {
  name: string;
  args: { name: string; type: string }[];
  identity_args: string;
  returns: string;
  language: string;
  /** True when the function runs SECURITY DEFINER (as its owner). */
  security_definer: boolean;
  /** Roles allowed to call it, or null for the legacy open default
   *  (no rows in forge.rpc_authorizations: any role may call). */
  allowed_roles: string[] | null;
}

async function listProjectFunctions(ref: string): Promise<RpcFunction[]> {
  const { rows } = await pool.query(
    `SELECT p.proname AS name,
            pg_get_function_arguments(p.oid) AS args_sql,
            pg_get_function_identity_arguments(p.oid) AS identity_args,
            pg_get_function_result(p.oid) AS returns,
            l.lanname AS language,
            p.prosecdef AS security_definer
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
      WHERE n.nspname = $1
      ORDER BY p.proname`,
    [projectSchema(ref)],
  );
  const authz = await pool.query(
    `SELECT function_name, role FROM forge.rpc_authorizations
      WHERE project_ref = $1 ORDER BY function_name, role`,
    [ref],
  );
  const rolesByFn = new Map<string, string[]>();
  for (const r of authz.rows) {
    const list = rolesByFn.get(r.function_name as string) ?? [];
    list.push(r.role as string);
    rolesByFn.set(r.function_name as string, list);
  }
  return rows.map((r) => ({
    name: r.name as string,
    args: parseFunctionArgs(r.args_sql as string),
    identity_args: r.identity_args as string,
    returns: r.returns as string,
    language: r.language as string,
    security_definer: r.security_definer as boolean,
    allowed_roles: rolesByFn.get(r.name as string) ?? null,
  }));
}

/** Parse "a integer, b text" (or "" for no args) into [{name, type}]. */
function parseFunctionArgs(argsSql: string): { name: string; type: string }[] {
  if (!argsSql.trim()) return [];
  return argsSql.split(",").map((part) => {
    const m = part.trim().match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?\s+(.+)$/);
    if (!m) return { name: part.trim(), type: "" };
    return { name: m[1], type: m[2].replace(/\s+DEFAULT\s+.*$/i, "").trim() };
  });
}

async function getProjectFunction(ref: string, name: string): Promise<RpcFunction | null> {
  const all = await listProjectFunctions(ref);
  return all.find((f) => f.name === name) ?? null;
}

// ---------------------------------------------------------------------------
// Triggers (1.13) + Indexes (1.14) helpers
// ---------------------------------------------------------------------------

interface TriggerRow {
  name: string;
  timing: string;
  events: string[];
  function_name: string;
}

async function listTableTriggers(ref: string, table: string): Promise<TriggerRow[]> {
  const { rows } = await pool.query(
    `SELECT t.tgname AS name,
            CASE WHEN (t.tgtype & 2) <> 0 THEN 'BEFORE' ELSE 'AFTER' END AS timing,
            ARRAY_REMOVE(ARRAY[
              CASE WHEN (t.tgtype & 4) <> 0 THEN 'INSERT' END,
              CASE WHEN (t.tgtype & 8) <> 0 THEN 'DELETE' END,
              CASE WHEN (t.tgtype & 16) <> 0 THEN 'UPDATE' END
            ], NULL) AS events,
            p.proname AS function_name
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
        AND t.tgname NOT LIKE 'fb_notify_%'
      ORDER BY t.tgname`,
    [projectSchema(ref), table],
  );
  return rows as TriggerRow[];
}

interface IndexRow {
  name: string;
  definition: string;
  unique: boolean;
}

async function listTableIndexes(ref: string, table: string): Promise<IndexRow[]> {
  const { rows } = await pool.query(
    `SELECT indexname AS name, indexdef AS definition,
            (indexdef ILIKE 'CREATE UNIQUE%') AS unique
       FROM pg_indexes WHERE schemaname = $1 AND tablename = $2
      ORDER BY indexname`,
    [projectSchema(ref), table],
  );
  return rows as IndexRow[];
}

// ---------------------------------------------------------------------------
// Schema export / apply (1.15)
// ---------------------------------------------------------------------------

/** Split SQL into statements, respecting '...', "...", $tag$...$tag$ and comments. */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    // line comment
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    // block comment
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    // single-quoted string
    if (ch === "'") {
      cur += ch;
      i++;
      while (i < n) {
        cur += sql[i];
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            cur += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // double-quoted identifier
    if (ch === '"') {
      cur += ch;
      i++;
      while (i < n) {
        cur += sql[i];
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            cur += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // dollar-quoted string $tag$...$tag$
    if (ch === "$") {
      const m = sql.slice(i).match(/^\$[A-Za-z_0-9]*\$/);
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) throw badRequest("unterminated dollar-quoted string in migration");
        cur += sql.slice(i, end + tag.length);
        i = end + tag.length;
        continue;
      }
      cur += ch;
      i++;
      continue;
    }
    if (ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const APPLY_ALLOWED_START_RE =
  /^\s*(ALTER\s+TABLE|CREATE\s+(UNIQUE\s+)?INDEX|CREATE\s+TABLE|DROP\s+TABLE|DROP\s+INDEX|INSERT\b|UPDATE\b|DELETE\b|CREATE\s+(OR\s+REPLACE\s+)?FUNCTION|DROP\s+FUNCTION|CREATE\s+TRIGGER|DROP\s+TRIGGER)\b/i;
const APPLY_BLOCKED_RE =
  /\b(CREATE\s+EXTENSION|DROP\s+EXTENSION|CREATE\s+ROLE|ALTER\s+ROLE|DROP\s+ROLE|CREATE\s+SCHEMA|DROP\s+SCHEMA|CREATE\s+DATABASE|DROP\s+DATABASE|ALTER\s+SYSTEM|GRANT\b|REVOKE\b|COPY\b|DO\b|TRUNCATE\b|VACUUM|ANALYZE\b|CLUSTER\b|REINDEX|SET\b|RESET\b)\b/i;

function validateApplyStatement(ref: string, stmt: string): void {
  if (!APPLY_ALLOWED_START_RE.test(stmt)) {
    throw badRequest(
      `migration statement not allowed (only ALTER/CREATE/DROP TABLE, CREATE/DROP INDEX, INSERT/UPDATE/DELETE, CREATE/DROP FUNCTION, CREATE/DROP TRIGGER): ${stmt.slice(0, 80)}`,
    );
  }
  if (APPLY_BLOCKED_RE.test(stmt)) {
    throw badRequest(`migration statement contains a blocked keyword: ${stmt.slice(0, 80)}`);
  }
  if (FORGE_SCHEMA_RE.test(stmt) || /\bvault\s*\./i.test(stmt)) {
    throw badRequest("migrations must not touch the internal forge or vault schemas");
  }
  // Any schema-qualified name must be this project's schema.
  const schemaRefs = [...stmt.matchAll(/"?p_[a-z0-9_-]+"?\s*\./gi)];
  for (const m of schemaRefs) {
    const schemaName = m[0].replace(/["\s.]/g, "");
    if (schemaName !== projectSchema(ref)) {
      throw badRequest(`migration must not touch schema ${schemaName} (this project is ${projectSchema(ref)})`);
    }
  }
}

/** Rebuild forge.project_tables from the real schema after a migration. */
async function syncRegistry(ref: string): Promise<void> {
  const { rows: tables } = await pool.query(
    `SELECT c.relname AS table_name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY c.relname`,
    [projectSchema(ref)],
  );
  const live = new Set<string>(tables.map((r) => r.table_name as string));
  const { rows: cols } = await pool.query(
    `SELECT c.relname AS table_name, a.attname AS column_name,
            format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = $1 AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`,
    [projectSchema(ref)],
  );
  // Foreign keys, for rebuilding `references` entries.
  const { rows: fks } = await pool.query(
    `SELECT conrelid::regclass::text AS table_name,
            pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE connamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1)
        AND contype = 'f'`,
    [projectSchema(ref)],
  );
  const fkByCol = new Map<string, { table: string; column: string; onDelete: string }>();
  for (const fk of fks) {
    const def = fk.def as string;
    const m = def.match(
      /FOREIGN KEY \("?([a-z0-9_]+)"?\) REFERENCES "?p_[a-z0-9_-]+"?\."?([a-z0-9_]+)"? \("?([a-z0-9_]+)"?\)(?: ON DELETE (CASCADE|SET NULL|RESTRICT))?/i,
    );
    if (!m) continue;
    fkByCol.set(`${fk.table_name}.${m[1]}`, {
      table: m[2],
      column: m[3],
      onDelete: (m[4] || "restrict").toLowerCase(),
    });
  }
  const byTable = new Map<string, ColumnDef[]>();
  for (const c of cols) {
    const tableName = c.table_name as string;
    const colName = c.column_name as string;
    if (colName === "id" || colName === "created_at") continue;
    const fullType = (c.type as string).toLowerCase();
    let type: string | null = columnTypeForPg(fullType);
    let dimensions: number | undefined;
    if (fullType.startsWith("vector(")) {
      type = "vector";
      dimensions = Number(fullType.match(/^vector\((\d+)\)/)?.[1] ?? 3);
    }
    // numeric(10,2) / numeric(10): pertahankan precision/scale supaya
    // registry tidak kehilangan batas kolom setelah schema-apply.
    let precision: number | undefined;
    let scale: number | undefined;
    const numMatch = fullType.match(/^numeric\((\d+)(?:,(\d+))?\)$/);
    if (numMatch) {
      type = "numeric";
      precision = Number(numMatch[1]);
      if (numMatch[2] !== undefined) scale = Number(numMatch[2]);
    }
    if (!type) continue; // unknown type: leave the registry entry alone
    const fk = fkByCol.get(`${tableName}.${colName}`);
    const def: ColumnDef = {
      name: colName,
      type: type as ColumnDef["type"],
      nullable: Boolean(c.nullable),
      ...(dimensions !== undefined ? { dimensions } : {}),
      ...(precision !== undefined ? { precision } : {}),
      ...(scale !== undefined ? { scale } : {}),
      ...(fk
        ? {
            references: {
              table: fk.table,
              column: fk.column,
              onDelete: fk.onDelete as "cascade" | "set null" | "restrict",
            },
          }
        : {}),
    };
    const list = byTable.get(tableName) ?? [];
    list.push(def);
    byTable.set(tableName, list);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const tableName of live) {
      const columns = byTable.get(tableName);
      if (columns === undefined) continue; // has an unmapped type: keep old registry
      await client.query(
        `INSERT INTO forge.project_tables (project_ref, table_name, columns)
         VALUES ($1,$2,$3)
         ON CONFLICT (project_ref, table_name) DO UPDATE SET columns = EXCLUDED.columns`,
        [ref, tableName, JSON.stringify(columns)],
      );
    }
    await client.query(
      `DELETE FROM forge.project_tables WHERE project_ref = $1
         AND table_name <> ALL($2::text[])`,
      [ref, [...live]],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Realtime triggers (Fase 2 item 10c)
// ---------------------------------------------------------------------------

/**
 * Create the missing `fb_notify_<table>` triggers for every table in the
 * project schema, so tables created outside POST /tables (schema apply,
 * SQL editor, backfills) still emit realtime events. Tables that
 * already have the trigger are left alone. Returns the created trigger
 * names. Shared with the schema/apply path below; other writers (SQL
 * editor) should call it after DDL too.
 */
export async function ensureNotifyTriggers(ref: string): Promise<string[]> {
  const schema = projectSchema(ref);
  const { rows: tables } = await pool.query(
    `SELECT c.relname AS table_name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY c.relname`,
    [schema],
  );
  const { rows: trigs } = await pool.query(
    `SELECT DISTINCT c.relname AS table_name
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND t.tgname LIKE 'fb_notify_%'`,
    [schema],
  );
  const have = new Set<string>(trigs.map((r) => r.table_name as string));
  const created: string[] = [];
  for (const t of tables) {
    const table = t.table_name as string;
    if (have.has(table)) continue;
    await pool.query(
      `CREATE TRIGGER ${qi(`fb_notify_${table}`)} ` +
        `AFTER INSERT OR UPDATE OR DELETE ON ${qi(schema)}.${qi(table)} ` +
        `FOR EACH ROW EXECUTE FUNCTION forge.notify_change()`,
    );
    created.push(`fb_notify_${table}`);
  }
  return created;
}

// ---------------------------------------------------------------------------
// GraphQL basic (1.4) — schema built from the project's tables.
// Resolvers run the same read path as the REST API: table registry,
// row-level policy filter, column-privilege stripping.
// ---------------------------------------------------------------------------

function parseJsonLiteral(node: { kind: string; value?: unknown; fields?: Array<{ name: { value: string }; value: never }>; values?: never[] }): unknown {
  switch (node.kind) {
    case Kind.STRING:
    case Kind.BOOLEAN:
      return node.value;
    case Kind.INT:
    case Kind.FLOAT:
      return Number(node.value);
    case Kind.OBJECT: {
      const out: Record<string, unknown> = {};
      for (const f of (node as unknown as { fields: Array<{ name: { value: string }; value: Parameters<typeof parseJsonLiteral>[0] }> }).fields)
        out[f.name.value] = parseJsonLiteral(f.value);
      return out;
    }
    case Kind.LIST:
      return ((node as unknown as { values: Parameters<typeof parseJsonLiteral>[0][] }).values).map((v) => parseJsonLiteral(v));
    case Kind.NULL:
      return null;
    default:
      return undefined;
  }
}

const JSONScalar = new GraphQLScalarType({
  name: "JSON",
  description: "Arbitrary JSON value (jsonb columns).",
  serialize: (v) => v,
  parseValue: (v) => v,
  parseLiteral: (node) => parseJsonLiteral(node as never),
});

function gqlTypeName(table: string): string {
  const parts = table.split("_").filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1));
  const name = parts.join("") || "Table";
  return /^[A-Za-z_]/.test(name) ? name : `T${name}`;
}

function gqlFieldType(col: ColumnDef): GraphQLInputType {
  switch (col.type) {
    case "integer":
      return GraphQLInt;
    case "real":
      return GraphQLFloat;
    case "boolean":
      return GraphQLBoolean;
    case "jsonb":
      return JSONScalar;
    default:
      return GraphQLString;
  }
}

/** Output-side twin of gqlFieldType (GraphQL output types are a distinct TS type). */
function gqlOutputType(col: ColumnDef): GraphQLOutputType {
  return gqlFieldType(col) as unknown as GraphQLOutputType;
}

function toJsonable(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  return value;
}

async function graphqlRead(
  ref: string,
  table: string,
  role: ProjectRole,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>[]> {
  const cols = await getTableDef(ref, table);
  const byName = new Map(cols.map((c) => [c.name, c]));
  byName.set("id", { name: "id", type: "uuid" });
  byName.set("created_at", { name: "created_at", type: "timestamp" });

  const where: string[] = [];
  const params: unknown[] = [];
  const OP_MAP: Record<string, string> = { eq: "=", neq: "<>", gt: ">", lt: "<", like: "LIKE" };
  for (const [key, value] of Object.entries(args)) {
    if (["orderBy", "limit", "offset"].includes(key) || value === undefined || value === null) continue;
    const m = key.match(/^([a-z0-9_]+)_(eq|neq|gt|lt|like)$/);
    if (!m || !byName.has(m[1])) throw badRequest(`unknown GraphQL filter argument: ${key}`);
    params.push(value);
    where.push(`${qi(m[1])} ${OP_MAP[m[2]]} $${params.length}`);
  }
  const policyWhere = await policyFilterWhere(ref, table, role, "select", params);
  if (policyWhere) where.push(policyWhere);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  let orderSql = "";
  if (typeof args.orderBy === "string" && args.orderBy.trim()) {
    const m = args.orderBy.match(/^([a-z0-9_]+)\.(asc|desc)$/);
    if (!m || !byName.has(m[1])) throw badRequest(`invalid orderBy: ${String(args.orderBy)}`);
    orderSql = `ORDER BY ${qi(m[1])} ${m[2].toUpperCase()}`;
  }
  const limit =
    typeof args.limit === "number" && Number.isFinite(args.limit)
      ? Math.min(Math.max(Math.floor(args.limit), 0), 1000)
      : 20;
  const offset =
    typeof args.offset === "number" && Number.isFinite(args.offset)
      ? Math.max(Math.floor(args.offset), 0)
      : 0;
  const tbl = `${qi(projectSchema(ref))}.${qi(table)}`;
  const { rows } = await pool.query(
    `SELECT * FROM ${tbl} ${whereSql} ${orderSql} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  const denied = await deniedReadColumns(ref, table, role);
  const cleaned = stripDeniedColumns(rows as Record<string, unknown>[], denied);
  return cleaned.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) out[k] = toJsonable(v);
    return out;
  });
}

function buildGraphQLSchema(
  ref: string,
  tables: { name: string; columns: ColumnDef[] }[],
  role: ProjectRole,
): GraphQLSchema {
  const fields: Record<string, GraphQLFieldConfig<unknown, { ref: string; role: ProjectRole }>> = {
    _health: {
      type: GraphQLString,
      resolve: () => "ok",
    },
  };
  for (const t of tables) {
    const typeName = gqlTypeName(t.name);
    const allCols: ColumnDef[] = [
      { name: "id", type: "uuid" },
      { name: "created_at", type: "timestamp" },
      ...t.columns,
    ];
    const objType = new GraphQLObjectType({
      name: typeName,
      fields: Object.fromEntries(
        allCols.map((c) => [c.name, { type: gqlOutputType(c) }]),
      ),
    });
    const args: Record<string, { type: GraphQLInputType }> = {
      orderBy: { type: GraphQLString },
      limit: { type: GraphQLInt },
      offset: { type: GraphQLInt },
    };
    for (const c of allCols) {
      const ft = gqlFieldType(c);
      args[`${c.name}_eq`] = { type: ft };
      args[`${c.name}_neq`] = { type: ft };
      args[`${c.name}_gt`] = { type: ft };
      args[`${c.name}_lt`] = { type: ft };
      if (c.type === "text") args[`${c.name}_like`] = { type: GraphQLString };
    }
    fields[t.name] = {
      type: new GraphQLList(objType),
      args,
      resolve: (_src, gqlArgs) => graphqlRead(ref, t.name, role, gqlArgs as Record<string, unknown>),
    };
  }
  return new GraphQLSchema({
    query: new GraphQLObjectType({ name: "Query", fields }),
  });
}

// ---------------------------------------------------------------------------
// Schema export (1.15)
// ---------------------------------------------------------------------------

async function exportSchemaSql(ref: string): Promise<string> {
  const schema = projectSchema(ref);
  const { rows: tables } = await pool.query(
    `SELECT c.relname AS table_name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY c.relname`,
    [schema],
  );
  const lines: string[] = [
    `-- ForgeBase schema export for project ${ref} (schema ${schema})`,
    `-- Generated from live database metadata. Re-apply with POST /api/v1/${ref}/schema/apply.`,
    ``,
  ];
  for (const t of tables) {
    const table = t.table_name as string;
    const { rows: cols } = await pool.query(
      `SELECT a.attname AS column_name,
              format_type(a.atttypid, a.atttypmod) AS type,
              a.attnotnull AS not_null,
              pg_get_expr(d.adbin, d.adrelid) AS default_expr
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid
         LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [schema, table],
    );
    const { rows: cons } = await pool.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = (SELECT oid FROM pg_class WHERE relname = $2
          AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1))
        ORDER BY conname`,
      [schema, table],
    );
    const colSql = cols.map((c) => {
      let s = `${qi(c.column_name as string)} ${c.type as string}`;
      if (c.not_null) s += " NOT NULL";
      if (c.default_expr) s += ` DEFAULT ${c.default_expr as string}`;
      return s;
    });
    const conSql = cons.map((c) => `CONSTRAINT ${qi(c.conname as string)} ${c.def as string}`);
    lines.push(`CREATE TABLE ${qi(schema)}.${qi(table)} (`);
    lines.push(`  ${[...colSql, ...conSql].join(",\n  ")}`);
    lines.push(`);`);
    lines.push(``);
  }
  const { rows: indexes } = await pool.query(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY tablename, indexname`,
    [schema],
  );
  for (const ix of indexes) {
    lines.push(`${ix.indexdef as string};`);
  }
  if (indexes.length) lines.push(``);
  // Row-level + column policies are app-level, not Postgres RLS: export
  // them as comments so the dump is honest about what it represents.
  const { rows: policies } = await pool.query(
    `SELECT table_name, role, operation, allowed, filter_column, filter_value
       FROM forge.table_policies WHERE project_ref = $1 ORDER BY table_name, role, operation`,
    [ref],
  );
  const { rows: colPrivs } = await pool.query(
    `SELECT table_name, column_name, role, can_read, can_write
       FROM forge.column_privileges WHERE project_ref = $1 ORDER BY table_name, column_name, role`,
    [ref],
  );
  if (policies.length || colPrivs.length) {
    lines.push(`-- Row-level policies (ForgeBase app-level, not Postgres RLS):`);
    for (const p of policies) {
      lines.push(
        `-- POLICY ${p.table_name} ${p.role} ${p.operation} ${p.allowed ? "allow" : "deny"}` +
          (p.filter_column ? ` WHERE ${p.filter_column}=${p.filter_value}` : ``),
      );
    }
    for (const p of colPrivs) {
      lines.push(
        `-- COLUMN PRIVILEGE ${p.table_name}.${p.column_name} ${p.role} read=${p.can_read} write=${p.can_write}`,
      );
    }
    lines.push(``);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

const EXTENSION_ALLOWLIST = [
  "pgcrypto",
  "uuid-ossp",
  "pg_trgm",
  "hstore",
  "pg_stat_statements",
  "vector",
];

async function consoleUserIdByEmail(email: string): Promise<string> {
  const { rows } = await pool.query(`SELECT id FROM forge.console_users WHERE email = $1`, [email]);
  if (rows.length === 0) throw new ApiError(401, "console user not found");
  return rows[0].id as string;
}

export function registerDbExtrasRoutes(app: FastifyInstance): void {
  // ---- Webhooks (1.5) ----
  app.get("/api/v1/:ref/webhooks", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT id, table_name, events, url, active, created_at
         FROM forge.webhooks WHERE project_ref = $1 ORDER BY created_at`,
      [ref],
    );
    return rows.map((r) => ({ ...r, has_secret: true }));
  });

  app.post("/api/v1/:ref/webhooks", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const v = validateWebhookBody(body);
    await getTableDef(ref, v.table_name); // 404 if the table does not exist
    const { rows } = await pool.query(
      `INSERT INTO forge.webhooks (project_ref, table_name, events, url, secret)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING id, table_name, events, url, active, created_at`,
      [ref, v.table_name, v.events, v.url, v.secret],
    );
    await logAudit(user.email, "webhook.create", ref, { table: v.table_name, url: v.url });
    return reply.code(201).send({ ...rows[0], has_secret: true });
  });

  app.delete("/api/v1/:ref/webhooks/:id", async (req, reply) => {
    const { ref, id } = req.params as { ref: string; id: string };
    const { user } = await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `DELETE FROM forge.webhooks WHERE id = $1 AND project_ref = $2 RETURNING id, table_name`,
      [id, ref],
    );
    if (rows.length === 0) throw notFound("webhook not found");
    await logAudit(user.email, "webhook.delete", ref, { table: rows[0].table_name });
    return reply.code(204).send();
  });

  app.post("/api/v1/:ref/webhooks/:id/test", async (req) => {
    const { ref, id } = req.params as { ref: string; id: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT id, url, secret, table_name FROM forge.webhooks
        WHERE id = $1 AND project_ref = $2`,
      [id, ref],
    );
    if (rows.length === 0) throw notFound("webhook not found");
    const wh = rows[0] as WebhookRow & { table_name: string };
    return deliverWebhook(wh, ref, wh.table_name, "test", null, null);
  });

  app.get("/api/v1/:ref/webhooks/:id/deliveries", async (req) => {
    const { ref, id } = req.params as { ref: string; id: string };
    await requireConsoleProject(req, ref);
    const { rows: wh } = await pool.query(
      `SELECT id FROM forge.webhooks WHERE id = $1 AND project_ref = $2`,
      [id, ref],
    );
    if (wh.length === 0) throw notFound("webhook not found");
    const { rows } = await pool.query(
      `SELECT id, event, http_status, attempts, error, created_at
         FROM forge.webhook_deliveries WHERE webhook_id = $1
        ORDER BY created_at DESC LIMIT 50`,
      [id],
    );
    return rows;
  });

  // ---- RPC / database functions (1.12) ----
  app.post("/api/v1/:ref/rpc", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const name = body.name as string;
    if (!isValidIdent(name)) throw badRequest("invalid function name (only [a-z0-9_])");
    const args = (body.args ?? []) as Array<Record<string, unknown>>;
    if (!Array.isArray(args)) throw badRequest("args must be an array");
    const argSql: string[] = [];
    for (const a of args) {
      if (!isValidIdent(a.name)) throw badRequest(`invalid argument name: ${String(a.name)}`);
      if (typeof a.type !== "string" || !RPC_ARG_TYPES.includes(a.type))
        throw badRequest(`invalid argument type: ${String(a.type)} (allowed: ${RPC_ARG_TYPES.join(", ")})`);
      argSql.push(`${qi(a.name as string)} ${a.type === "vector" ? "vector" : pgTypeForRpc(a.type as string)}`);
    }
    const returns = parseRpcReturns(body.returns);
    const language = body.language as string;
    if (language !== "sql" && language !== "plpgsql")
      throw badRequest("language must be 'sql' or 'plpgsql'");
    // SECURITY DEFINER runs the body as the function owner, so it can
    // read tables the caller cannot. The search_path is pinned below
    // (project schema, public) — a definer function must never resolve
    // unqualified names through a caller-controlled search_path.
    const securityDefiner = body.security_definer === true;
    const allowedRoles = parseRpcAllowedRoles(body.allowed_roles);
    const fnBody = body.body as string;
    if (typeof fnBody !== "string" || !fnBody.trim()) throw badRequest("body is required");
    if (fnBody.includes("$func$") || fnBody.includes("$$"))
      throw badRequest("body must not contain $$ delimiters");
    if (FORGE_SCHEMA_RE.test(fnBody) || RPC_BODY_BLOCKED_RE.test(fnBody))
      throw badRequest("function body contains a blocked statement or references the internal forge schema");
    const sql =
      `CREATE OR REPLACE FUNCTION ${qi(projectSchema(ref))}.${qi(name)}(${argSql.join(", ")}) ` +
      `RETURNS ${rpcReturnsSql(returns)} ` +
      // Unquoted list on purpose — but the schema name itself must be a
      // quoted identifier: SET search_path = 'p_my-app, public' (one quoted
      // string) stores a single schema literally named "p_my-app, public",
      // and SET search_path = p_my-app, public is a syntax error for refs
      // with a hyphen. "p_my-app", public is the correct two-entry path.
      `LANGUAGE ${language} SET search_path = ${qi(projectSchema(ref))}, public ` +
      `AS $func$${fnBody}$func$`;
    try {
      await pool.query(sql);
      // CREATE OR REPLACE keeps the old SECURITY attribute when the
      // clause is omitted, so set it explicitly either way.
      await pool.query(
        `ALTER FUNCTION ${qi(projectSchema(ref))}.${qi(name)}(${argSql.join(", ")}) ` +
          (securityDefiner ? `SECURITY DEFINER` : `SECURITY INVOKER`),
      );
    } catch (err) {
      throw dbError(err);
    }
    await setRpcAllowedRoles(ref, name, allowedRoles ?? null);
    await logAudit(user.email, "rpc.create", ref, {
      function: name,
      returns: body.returns,
      security_definer: securityDefiner,
      allowed_roles: allowedRoles ?? null,
    });
    const fn = await getProjectFunction(ref, name);
    return reply.code(201).send({ function: fn });
  });

  app.get("/api/v1/:ref/rpc", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    return listProjectFunctions(ref);
  });

  // ---- RPC authorization (per-function allow-list) ----
  // No rows = legacy open default (any role may call). Rows = only the
  // listed roles may call; everyone else gets 403. The service role
  // (project API key / console JWT) always bypasses the list, like it
  // bypasses row-level policies elsewhere.
  app.get("/api/v1/:ref/rpc/:name/roles", async (req) => {
    const { ref, name } = req.params as { ref: string; name: string };
    if (!isValidIdent(name)) throw badRequest("invalid function name");
    await requireConsoleProject(req, ref);
    const fn = await getProjectFunction(ref, name);
    if (!fn) throw notFound(`function not found: ${name}`);
    const allowed = await getRpcAllowedRoles(ref, name);
    return { function: name, allowed_roles: allowed, open: allowed === null };
  });

  app.put("/api/v1/:ref/rpc/:name/roles", async (req, reply) => {
    const { ref, name } = req.params as { ref: string; name: string };
    if (!isValidIdent(name)) throw badRequest("invalid function name");
    const { user } = await requireConsoleProject(req, ref);
    const fn = await getProjectFunction(ref, name);
    if (!fn) throw notFound(`function not found: ${name}`);
    const body = (req.body || {}) as Record<string, unknown>;
    const roles = body.roles as unknown;
    if (!Array.isArray(roles))
      throw badRequest("roles must be an array (empty array re-opens the function to all roles)");
    const parsed: string[] = [];
    for (const r of roles) {
      if (typeof r !== "string" || !RPC_ROLES.includes(r))
        throw badRequest(`invalid role: ${String(r)} (allowed: ${RPC_ROLES.join(", ")})`);
      if (!parsed.includes(r)) parsed.push(r);
    }
    await setRpcAllowedRoles(ref, name, parsed.length === 0 ? null : parsed);
    await logAudit(user.email, "rpc.roles", ref, { function: name, allowed_roles: parsed });
    return reply.send({ function: name, allowed_roles: parsed.length === 0 ? null : parsed, open: parsed.length === 0 });
  });

  app.delete("/api/v1/:ref/rpc/:name", async (req, reply) => {
    const { ref, name } = req.params as { ref: string; name: string };
    if (!isValidIdent(name)) throw badRequest("invalid function name");
    const { user } = await requireConsoleProject(req, ref);
    const fns = (await listProjectFunctions(ref)).filter((f) => f.name === name);
    if (fns.length === 0) throw notFound(`function not found: ${name}`);
    for (const fn of fns) {
      try {
        await pool.query(
          `DROP FUNCTION ${qi(projectSchema(ref))}.${qi(name)}(${fn.identity_args})`,
        );
      } catch (err) {
        throw dbError(err);
      }
    }
    await setRpcAllowedRoles(ref, name, null);
    await logAudit(user.email, "rpc.delete", ref, { function: name });
    return reply.code(204).send();
  });

  app.post("/api/v1/:ref/rpc/:name", async (req, reply) => {
    const { ref, name } = req.params as { ref: string; name: string };
    const auth = await requireProjectAccess(req, ref);
    const { role } = auth;
    if (!isValidIdent(name)) throw badRequest("invalid function name");
    const fn = await getProjectFunction(ref, name);
    if (!fn) throw notFound(`function not found: ${name}`);
    if (fn.returns === "trigger")
      throw badRequest("trigger functions cannot be called directly; attach one to a table trigger instead");
    // Per-function authorization (forge.rpc_authorizations). No rows =
    // legacy open default. The service role (project API key / console
    // JWT) always bypasses the list, like it bypasses row-level
    // policies elsewhere; SECURITY DEFINER functions additionally run
    // as the function owner inside Postgres.
    if (role !== "service") {
      const allowed = await getRpcAllowedRoles(ref, name);
      if (allowed !== null && !allowed.includes(role))
        throw new ApiError(403, `role '${role}' is not allowed to call RPC function '${name}'`);
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const argsIn = (body.args ?? {}) as Record<string, unknown>;
    if (typeof argsIn !== "object" || Array.isArray(argsIn))
      throw badRequest("args must be an object, e.g. {\"a\": 2, \"b\": 3}");
    const placeholders: string[] = [];
    const params: unknown[] = [];
    for (const arg of fn.args) {
      if (!(arg.name in argsIn)) throw badRequest(`missing argument: ${arg.name}`);
      const colType = columnTypeForPg(arg.type);
      if (!colType) throw badRequest(`unsupported argument type: ${arg.type}`);
      const col: ColumnDef = { name: arg.name, type: colType as ColumnDef["type"] };
      params.push(validateValue(col, argsIn[arg.name]));
      placeholders.push(`$${params.length}::${arg.type}`);
    }
    for (const key of Object.keys(argsIn)) {
      if (!fn.args.some((a) => a.name === key)) throw badRequest(`unknown argument: ${key}`);
    }
    const callSql =
      fn.returns === "void"
        ? `SELECT ${qi(projectSchema(ref))}.${qi(name)}(${placeholders.join(", ")})`
        : `SELECT * FROM ${qi(projectSchema(ref))}.${qi(name)}(${placeholders.join(", ")})`;
    let rows: Record<string, unknown>[];
    try {
      rows = (await pool.query(callSql, params)).rows as Record<string, unknown>[];
    } catch (err) {
      throw dbError(err);
    }
    // Fase 4 item 5 — audit invokasi RPC (satu baris per pemanggilan
    // yang berhasil; action "rpc", table_name = nama fungsi, filter =
    // argumen JSON, row_count = baris hasil; null untuk void). BATASAN
    // JUJUR: isi fungsi RPC adalah SQL arbitrer, jadi baris tabel yang
    // diubah DI DALAM fungsi tidak bisa ditentukan dengan pasti — tidak
    // ada baris audit insert/update/delete per baris untuk efek samping
    // RPC. Yang tercatat hanya invokasinya; audit per baris atas efek
    // RPC harus lewat jalur REST/batch. Di-await supaya pembaca audit
    // langsung melihat entrinya setelah respons; best-effort, tidak
    // pernah throw. Panggilan yang gagal (400/403/500) tidak diaudit.
    await logDataAudit({
      projectRef: ref,
      table: name,
      action: "rpc",
      actor: actorFromProjectAccess(req, auth),
      rowCount: fn.returns === "void" ? null : rows.length,
      filter: JSON.stringify(argsIn),
    });
    if (fn.returns === "void") return reply.send({ ok: true });
    return reply.send({
      data: rows.map((row) => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) out[k] = toJsonable(v);
        return out;
      }),
    });
  });

  // ---- Triggers (1.13) ----
  app.get("/api/v1/:ref/tables/:table/triggers", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    await requireConsoleProject(req, ref);
    await getTableDef(ref, table);
    return listTableTriggers(ref, table);
  });

  app.post("/api/v1/:ref/tables/:table/triggers", async (req, reply) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const { user } = await requireConsoleProject(req, ref);
    await getTableDef(ref, table);
    const body = (req.body || {}) as Record<string, unknown>;
    const name = body.name as string;
    if (!isValidIdent(name)) throw badRequest("invalid trigger name (only [a-z0-9_])");
    const timing = body.timing as string;
    if (timing !== "BEFORE" && timing !== "AFTER")
      throw badRequest("timing must be BEFORE or AFTER");
    const events = body.events as unknown;
    if (!Array.isArray(events) || events.length === 0)
      throw badRequest("events must be a non-empty array of INSERT, UPDATE, DELETE");
    const upper = (events as unknown[]).map((e) => String(e).toUpperCase());
    for (const e of upper) {
      if (!["INSERT", "UPDATE", "DELETE"].includes(e))
        throw badRequest(`invalid trigger event: ${e}`);
    }
    const functionName = body.function_name as string;
    if (!isValidIdent(functionName)) throw badRequest("invalid function_name");
    const fn = await getProjectFunction(ref, functionName);
    if (!fn) throw notFound(`function not found: ${functionName}`);
    if (fn.returns !== "trigger")
      throw badRequest(`function ${functionName} does not return trigger (returns ${fn.returns})`);
    const existing = await listTableTriggers(ref, table);
    if (existing.some((t) => t.name === name)) throw conflict(`trigger already exists: ${name}`);
    const sql =
      `CREATE TRIGGER ${qi(name)} ${timing} ${upper.join(" OR ")} ` +
      `ON ${qi(projectSchema(ref))}.${qi(table)} FOR EACH ROW ` +
      `EXECUTE FUNCTION ${qi(projectSchema(ref))}.${qi(functionName)}()`;
    try {
      await pool.query(sql);
    } catch (err) {
      throw dbError(err);
    }
    await logAudit(user.email, "trigger.create", ref, { table, trigger: name });
    return reply.code(201).send({ trigger: { name, timing, events: upper, function_name: functionName } });
  });

  app.delete("/api/v1/:ref/tables/:table/triggers/:name", async (req, reply) => {
    const { ref, table, name } = req.params as { ref: string; table: string; name: string };
    if (!isValidIdent(table) || !isValidIdent(name)) throw badRequest("invalid name");
    const { user } = await requireConsoleProject(req, ref);
    await getTableDef(ref, table);
    const existing = await listTableTriggers(ref, table);
    if (!existing.some((t) => t.name === name)) throw notFound(`trigger not found: ${name}`);
    try {
      await pool.query(`DROP TRIGGER ${qi(name)} ON ${qi(projectSchema(ref))}.${qi(table)}`);
    } catch (err) {
      throw dbError(err);
    }
    await logAudit(user.email, "trigger.delete", ref, { table, trigger: name });
    return reply.code(204).send();
  });

  // ---- Indexes (1.14) ----
  app.get("/api/v1/:ref/tables/:table/indexes", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    await requireConsoleProject(req, ref);
    await getTableDef(ref, table);
    return listTableIndexes(ref, table);
  });

  app.post("/api/v1/:ref/tables/:table/indexes", async (req, reply) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const { user } = await requireConsoleProject(req, ref);
    const cols = await getTableDef(ref, table);
    const body = (req.body || {}) as Record<string, unknown>;
    const columns = body.columns as unknown;
    if (!Array.isArray(columns) || columns.length === 0)
      throw badRequest("columns must be a non-empty array");
    const colNames = new Set([...cols.map((c) => c.name), "id", "created_at"]);
    for (const c of columns) {
      if (!isValidIdent(c) || !colNames.has(c as string))
        throw badRequest(`unknown column: ${String(c)}`);
    }
    const method = (body.method as string | undefined) ?? "btree";
    if (!["btree", "hash", "gin"].includes(method))
      throw badRequest("method must be btree, hash or gin");
    const unique = body.unique === true;
    const name = `idx_${table}_${(columns as string[]).join("_")}`.slice(0, 63);
    const existing = await listTableIndexes(ref, table);
    if (existing.some((ix) => ix.name === name)) throw conflict(`index already exists: ${name}`);
    const sql =
      `CREATE ${unique ? "UNIQUE " : ""}INDEX ${qi(name)} ON ${qi(projectSchema(ref))}.${qi(table)} ` +
      `USING ${method} (${(columns as string[]).map(qi).join(", ")})`;
    try {
      await pool.query(sql);
    } catch (err) {
      throw dbError(err);
    }
    await logAudit(user.email, "index.create", ref, { table, index: name });
    return reply.code(201).send({ index: { name, columns, method, unique } });
  });

  app.delete("/api/v1/:ref/tables/:table/indexes/:name", async (req, reply) => {
    const { ref, table, name } = req.params as { ref: string; table: string; name: string };
    if (!isValidIdent(table) || !isValidIdent(name)) throw badRequest("invalid name");
    const { user } = await requireConsoleProject(req, ref);
    await getTableDef(ref, table);
    const existing = await listTableIndexes(ref, table);
    if (!existing.some((ix) => ix.name === name)) throw notFound(`index not found: ${name}`);
    try {
      await pool.query(`DROP INDEX ${qi(projectSchema(ref))}.${qi(name)}`);
    } catch (err) {
      throw dbError(err);
    }
    await logAudit(user.email, "index.delete", ref, { table, index: name });
    return reply.code(204).send();
  });

  // ---- Extensions (1.11) ----
  app.get("/api/v1/extensions", async (req) => {
    await requireConsoleUserLive(req);
    const { rows } = await pool.query(
      `SELECT a.name, a.default_version, a.comment,
              (e.extname IS NOT NULL) AS installed
         FROM pg_available_extensions a
         LEFT JOIN pg_extension e ON e.extname = a.name
        ORDER BY a.name`,
    );
    return rows;
  });

  app.post("/api/v1/extensions", async (req, reply) => {
    const user = await requireConsoleUserLive(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const name = body.name as string;
    if (typeof name !== "string" || !EXTENSION_ALLOWLIST.includes(name))
      throw badRequest(`extension not allowed (allowlist: ${EXTENSION_ALLOWLIST.join(", ")})`);
    const { rows } = await pool.query(
      `SELECT 1 FROM pg_available_extensions WHERE name = $1`,
      [name],
    );
    if (rows.length === 0)
      throw badRequest(`extension ${name} is not available on this server`);
    try {
      await pool.query(`CREATE EXTENSION IF NOT EXISTS ${qi(name)}`);
    } catch (err) {
      throw badRequest(`could not enable extension ${name}: ${(err as Error).message}`);
    }
    await logAudit(user.email, "extension.enable", null, { extension: name });
    return reply.code(201).send({ name, installed: true });
  });

  app.delete("/api/v1/extensions/:name", async (req, reply) => {
    const user = await requireConsoleUserLive(req);
    const { name } = req.params as { name: string };
    if (!EXTENSION_ALLOWLIST.includes(name))
      throw badRequest(`extension not allowed (allowlist: ${EXTENSION_ALLOWLIST.join(", ")})`);
    try {
      await pool.query(`DROP EXTENSION IF EXISTS ${qi(name)}`);
    } catch (err) {
      // Postgres errors surface honestly as 400 (e.g. other objects depend
      // on the extension — dropping pgcrypto fails while vault.* exists).
      throw badRequest(`could not drop extension ${name}: ${(err as Error).message}`);
    }
    await logAudit(user.email, "extension.disable", null, { extension: name });
    return reply.code(204).send();
  });

  // ---- Roles (1.10) — Postgres roles are database-global, not per-project. ----
  app.get("/api/v1/roles", async (req) => {
    await requireConsoleUserLive(req);
    const { rows } = await pool.query(
      `SELECT rolname AS name, rolcanlogin AS login FROM pg_roles
        WHERE rolname NOT LIKE 'pg\\_%' AND rolname <> 'postgres'
          AND rolname <> current_user
        ORDER BY rolname`,
    );
    return rows;
  });

  app.post("/api/v1/roles", async (req, reply) => {
    const user = await requireConsoleUserLive(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const name = body.name as string;
    if (!isValidIdent(name)) throw badRequest("invalid role name (only [a-z0-9_])");
    const password = body.password as string;
    if (typeof password !== "string" || password.length < 8)
      throw badRequest("password is required (at least 8 characters)");
    const { rows: cur } = await pool.query(`SELECT current_user AS u`);
    const currentUser = cur[0].u as string;
    if (name === "postgres" || name === "forgebase" || name === currentUser)
      throw badRequest(`role name is reserved: ${name}`);
    const { rows: exists } = await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [name]);
    if (exists.length > 0) throw conflict(`role already exists: ${name}`);
    try {
      // Password cannot be a $n parameter in CREATE ROLE (utility
      // statement), so it is escaped as a literal instead.
      await pool.query(
        `CREATE ROLE ${qi(name)} LOGIN PASSWORD '${password.replace(/'/g, "''")}'`,
      );
    } catch (err) {
      throw badRequest(`could not create role ${name}: ${(err as Error).message}`);
    }
    await logAudit(user.email, "role.create", null, { role: name });
    return reply.code(201).send({ name, login: true });
  });

  app.delete("/api/v1/roles/:name", async (req, reply) => {
    const user = await requireConsoleUserLive(req);
    const { name } = req.params as { name: string };
    if (!isValidIdent(name)) throw badRequest("invalid role name");
    const { rows: cur } = await pool.query(`SELECT current_user AS u`);
    const currentUser = cur[0].u as string;
    if (name === "postgres" || name === "forgebase" || name === currentUser)
      throw badRequest(`role name is reserved: ${name}`);
    const { rows: exists } = await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [name]);
    if (exists.length === 0) throw notFound(`role not found: ${name}`);
    try {
      await pool.query(`DROP ROLE ${qi(name)}`);
    } catch (err) {
      throw badRequest(`could not drop role ${name}: ${(err as Error).message}`);
    }
    await logAudit(user.email, "role.delete", null, { role: name });
    return reply.code(204).send();
  });

  // ---- Saved SQL queries (1.9) ----
  app.get("/api/v1/saved-queries", async (req) => {
    const user = await requireConsoleUserLive(req);
    const consoleUserId = await consoleUserIdByEmail(user.email);
    const q = req.query as Record<string, string | undefined>;
    const params: unknown[] = [consoleUserId];
    let sql =
      `SELECT id, project_ref, name, sql, created_at FROM forge.saved_queries
        WHERE owner_id = $1`;
    if (q.project_ref) {
      params.push(q.project_ref);
      sql += ` AND project_ref = $${params.length}`;
    }
    sql += ` ORDER BY created_at DESC`;
    const { rows } = await pool.query(sql, params);
    return rows;
  });

  app.post("/api/v1/saved-queries", async (req, reply) => {
    const user = await requireConsoleUserLive(req);
    const consoleUserId = await consoleUserIdByEmail(user.email);
    const body = (req.body || {}) as Record<string, unknown>;
    const name = body.name as string;
    if (typeof name !== "string" || !name.trim() || name.length > 200)
      throw badRequest("name is required (max 200 characters)");
    const sqlText = body.sql as string;
    if (typeof sqlText !== "string" || !sqlText.trim()) throw badRequest("sql is required");
    let projectRef: string | null = null;
    if (body.project_ref !== undefined && body.project_ref !== null) {
      if (typeof body.project_ref !== "string") throw badRequest("invalid project_ref");
      await getProjectByRef(body.project_ref as string);
      await requireConsoleProject(req, body.project_ref as string);
      projectRef = body.project_ref as string;
    }
    const { rows } = await pool.query(
      `INSERT INTO forge.saved_queries (owner_id, project_ref, name, sql)
       VALUES ($1,$2,$3,$4) RETURNING id, project_ref, name, sql, created_at`,
      [consoleUserId, projectRef, name.trim(), sqlText],
    );
    return reply.code(201).send(rows[0]);
  });

  app.delete("/api/v1/saved-queries/:id", async (req, reply) => {
    const user = await requireConsoleUserLive(req);
    const consoleUserId = await consoleUserIdByEmail(user.email);
    const { id } = req.params as { id: string };
    const { rows } = await pool.query(
      `DELETE FROM forge.saved_queries WHERE id = $1 AND owner_id = $2 RETURNING id`,
      [id, consoleUserId],
    );
    if (rows.length === 0) throw notFound("saved query not found");
    return reply.code(204).send();
  });

  // ---- Vector similarity (1.2) ----
  app.post("/api/v1/:ref/tables/:table/similarity", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    const { role } = await requireProjectAccess(req, ref);
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const cols = await getTableDef(ref, table);
    const body = (req.body || {}) as Record<string, unknown>;
    const column = body.column as string;
    const col = cols.find((c) => c.name === column);
    if (!col) throw badRequest(`unknown column: ${String(column)}`);
    if (col.type !== "vector") throw badRequest(`column ${column} is not a vector column`);
    const vector = validateValue(col, body.vector) as string;
    const dims = vector.slice(1, -1).split(",").length;
    if (col.dimensions !== undefined && dims !== col.dimensions)
      throw badRequest(
        `vector has ${dims} dimensions but column ${column} expects ${col.dimensions}`,
      );
    const limitRaw = Number(body.limit ?? 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 100) : 10;
    const params: unknown[] = [vector];
    const policyWhere = await policyFilterWhere(ref, table, role, "select", params);
    const whereSql = policyWhere ? `WHERE ${policyWhere}` : "";
    const tbl = `${qi(projectSchema(ref))}.${qi(table)}`;
    let rows: Record<string, unknown>[];
    try {
      rows = (
        await pool.query(
          `SELECT *, (${qi(column)} <=> $1::vector) AS distance FROM ${tbl} ${whereSql} ORDER BY distance ASC LIMIT $${params.length + 1}`,
          [...params, limit],
        )
      ).rows as Record<string, unknown>[];
    } catch (err) {
      throw dbError(err);
    }
    const denied = await deniedReadColumns(ref, table, role);
    return { data: stripDeniedColumns(rows, denied) };
  });

  // ---- Schema export / apply (1.15) ----
  app.get("/api/v1/:ref/schema/export", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    return { sql: await exportSchemaSql(ref) };
  });

  app.post("/api/v1/:ref/schema/apply", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const sqlText = body.sql as string;
    if (typeof sqlText !== "string" || !sqlText.trim()) throw badRequest("sql is required");
    const statements = splitStatements(sqlText);
    if (statements.length === 0) throw badRequest("sql is required");
    for (const stmt of statements) validateApplyStatement(ref, stmt);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = '30s'");
      await client.query(`SET LOCAL search_path = ${qi(projectSchema(ref))}, public`);
      for (const stmt of statements) await client.query(stmt);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw badRequest(`migration failed: ${(err as Error).message}`);
    } finally {
      client.release();
    }
    await syncRegistry(ref);
    // Tables created by this migration (e.g. CREATE TABLE) need their
    // realtime trigger too — POST /tables is not the only way tables
    // come into being. A trigger failure must not report the whole
    // apply as failed: the migration itself already committed.
    let triggersCreated: string[] = [];
    let triggersError: string | null = null;
    try {
      triggersCreated = await ensureNotifyTriggers(ref);
    } catch (err) {
      triggersError = (err as Error).message || "could not create notify triggers";
    }
    await logAudit(user.email, "schema.apply", ref, { statements: statements.length });
    return reply.send({
      ok: true,
      statements: statements.length,
      triggers_created: triggersCreated,
      ...(triggersError ? { triggers_error: triggersError } : {}),
    });
  });

  // ---- Column privileges (1.17) ----
  app.get("/api/v1/:ref/tables/:table/column-privileges", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    await requireConsoleProject(req, ref);
    await getTableDef(ref, table);
    return getColumnPrivileges(ref, table);
  });

  app.post("/api/v1/:ref/tables/:table/column-privileges", async (req, reply) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const { user } = await requireConsoleProject(req, ref);
    const cols = await getTableDef(ref, table);
    const body = (req.body || {}) as Record<string, unknown>;
    const column = body.column as string;
    const colNames = new Set([...cols.map((c) => c.name), "id", "created_at"]);
    if (!isValidIdent(column) || !colNames.has(column))
      throw badRequest(`unknown column: ${String(column)}`);
    const role = body.role as string;
    if (role !== "anon" && role !== "authenticated")
      throw badRequest("role must be 'anon' or 'authenticated'");
    if (typeof body.can_read !== "boolean" || typeof body.can_write !== "boolean")
      throw badRequest("can_read and can_write must be booleans");
    const { rows } = await pool.query(
      `INSERT INTO forge.column_privileges (project_ref, table_name, column_name, role, can_read, can_write)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (project_ref, table_name, column_name, role)
       DO UPDATE SET can_read = EXCLUDED.can_read, can_write = EXCLUDED.can_write
       RETURNING id, project_ref, table_name, column_name, role, can_read, can_write, created_at`,
      [ref, table, column, role, body.can_read, body.can_write],
    );
    await logAudit(user.email, "column_privilege.set", ref, {
      table, column, role, can_read: body.can_read, can_write: body.can_write,
    });
    return reply.code(201).send(rows[0]);
  });

  app.delete("/api/v1/:ref/tables/:table/column-privileges/:id", async (req, reply) => {
    const { ref, table, id } = req.params as { ref: string; table: string; id: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const { user } = await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `DELETE FROM forge.column_privileges
        WHERE id = $1 AND project_ref = $2 AND table_name = $3
        RETURNING id, column_name, role`,
      [id, ref, table],
    );
    if (rows.length === 0) throw notFound("column privilege not found");
    await logAudit(user.email, "column_privilege.delete", ref, {
      table, column: rows[0].column_name, role: rows[0].role,
    });
    return reply.code(204).send();
  });

  // ---- GraphQL basic (1.4) ----
  app.post("/graphql/v1/:ref", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { role } = await requireProjectAccess(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const query = body.query as string;
    if (typeof query !== "string" || !query.trim()) throw badRequest("query is required");
    const { rows } = await pool.query(
      `SELECT table_name, columns FROM forge.project_tables WHERE project_ref = $1 ORDER BY created_at`,
      [ref],
    );
    const tables = rows.map((r) => ({ name: r.table_name as string, columns: r.columns as ColumnDef[] }));
    const schema = buildGraphQLSchema(ref, tables, role);
    const result = await runGraphQL({
      schema,
      source: query,
      variableValues:
        body.variables && typeof body.variables === "object"
          ? (body.variables as Record<string, unknown>)
          : undefined,
      contextValue: { ref, role },
    });
    return reply.send({
      data: result.data ?? null,
      errors: result.errors?.map((e) => ({ message: e.message })) ?? undefined,
    });
  });
}
