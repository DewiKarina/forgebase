import type { FastifyInstance } from "fastify";
import * as crypto from "crypto";
import type { PoolClient } from "pg";
import { pool } from "../db";
import { requireConsoleProject } from "../auth";
import {
  badRequest,
  notFound,
  conflict,
  isValidIdent,
  qi,
  validateColumns,
  validateValue,
  ApiError,
  type ColumnDef,
} from "../util";
import { pgTypeFor, ensureNotifyTriggers } from "./dbExtras";
import { projectSchema } from "./tables";
import { storage } from "./storage";
import { getProjectSettings, invalidateProjectSettingsCache } from "./projectSettings";
import { logAudit } from "./audit";

/**
 * Portable full-project export / import (Tim ForgeBase Base Server, item 3).
 *
 * Yang sudah ada sebelumnya (jangan diduplikasi):
 * - GET/POST /api/v1/:ref/schema/export|apply (dbExtras.ts): dump SQL
 *   skema saja, tanpa data baris dan tanpa storage. SQL-nya mengikat
 *   nama skema `p_<ref>` sumber, jadi tidak bisa di-restore ke proyek
 *   lain (ref berbeda).
 * - POST /api/v1/:ref/backups (+ restore/download, platformExtras.ts):
 *   pg_dump skema+data + registry.sql + storage.tar.gz di disk server.
 *   Restore-nya hanya ke proyek YANG SAMA (ref sama, proyek harus masih
 *   ada — baris forge.backups ikut terhapus CASCADE saat proyek dihapus,
 *   jadi backup tidak bisa dipakai lagi sesudah proyek dihapus), dan
 *   tidak ada format export tunggal yang bisa diunduh / diunggah ulang.
 *
 * Yang dibangun di sini, di atas potongan-potongan itu:
 * - GET  /api/v1/:ref/export — satu dokumen JSON portabel: skema
 *   (tabel + kolom + indeks + trigger + fungsi RPC), SELURUH baris data,
 *   policies, column privileges, webhooks, edge functions (+ jadwal
 *   cron), buckets + storage policies, settings proyek, daftar secret
 *   (nama saja), dan manifest storage + isi file (base64 + sha256).
 * - POST /api/v1/:ref/import — terima dokumen itu (JSON body, atau
 *   multipart field `backup`) dan restore ke proyek target (boleh proyek
 *   baru yang masih kosong). Nama skema ditulis ulang ke ref target,
 *   jadi export dari proyek A bisa hidup di proyek B.
 *
 * Yang SENGAJA tidak ikut ter-backup (lihat docs di backend/BACKUP.md):
 * - Nilai project_secrets + google_client_secret di settings: hanya
 *   nama / penanda "ada" yang diekspor; nilai harus diisi ulang manual
 *   sesudah restore. Kunci API proyek + jwt_secret target TIDAK pernah
 *   ditimpa (proyek hasil restore memakai kuncinya sendiri).
 * - Akun end-user (forge.users + hash sandi), audit trail, usage,
 *   log/run function, versi function, realtime history, email template,
 *   auth hooks, saved queries: state operasional / instance-level,
 *   bukan isi proyek.
 * - Default kolom di luar id/created_at: model ColumnDef tidak punya
 *   field default, jadi default kustom (mis. dari schema/apply) hilang.
 * - File storage dihitung dari driver aktif (disk/S3) lewat
 *   storage.getBuffer/put, jadi ikut ter-backup apa pun drivernya —
 *   tapi export JSON lewat HTTP dibatasi bodyLimit server (10 MiB
 *   untuk JSON, 50 MiB untuk multipart): proyek dengan file besar
 *   sebaiknya tetap memakai backup server-side lama (pg_dump + tar).
 */

export const EXPORT_FORMAT = "forgebase-project-export";
export const EXPORT_VERSION = 1;

// ---------------------------------------------------------------------------
// Tipe dokumen export
// ---------------------------------------------------------------------------

export interface ExportTable {
  name: string;
  columns: ColumnDef[];
  indexes: { name: string; definition: string; unique: boolean }[];
  triggers: { name: string; definition: string }[];
  rows: Record<string, unknown>[];
}

export interface ExportDoc {
  format: string;
  version: number;
  exported_at: string;
  source_project: { ref: string; name: string };
  project: { name: string; settings: Record<string, unknown> };
  tables: ExportTable[];
  rpc_functions: {
    name: string;
    args: { name: string; type: string }[];
    returns: string;
    language: string;
    security_definer: boolean;
    allowed_roles: string[] | null;
    definition: string;
  }[];
  policies: {
    table_name: string;
    role: string;
    operation: string;
    allowed: boolean;
    filter_column: string | null;
    filter_value: string | null;
  }[];
  column_privileges: {
    table_name: string;
    column_name: string;
    role: string;
    can_read: boolean;
    can_write: boolean;
  }[];
  webhooks: {
    table_name: string;
    events: string[];
    url: string;
    secret: string;
    active: boolean;
  }[];
  functions: {
    slug: string;
    code: string;
    auth_role: string;
    methods: string[];
    secret_keys: string[];
  }[];
  function_schedules: { slug: string; cron: string; active: boolean }[];
  buckets: { name: string; public: boolean; max_upload_bytes: number | null }[];
  storage_policies: {
    bucket: string;
    role: string;
    can_read: boolean;
    can_write: boolean;
  }[];
  storage: {
    bucket: string;
    path: string;
    size: number;
    mime: string;
    sha256: string | null;
    content_base64: string | null;
    missing: boolean;
  }[];
  /** Nama secret saja — NILAI tidak pernah diekspor. */
  secrets: { key: string; table_name: string | null }[];
}

// ---------------------------------------------------------------------------
// Helper: nama skema + validasi definisi SQL tersimpan
// ---------------------------------------------------------------------------

function schemaOf(ref: string): string {
  return projectSchema(ref);
}

/** Tulis ulang semua rujukan skema `p_<from>` menjadi `p_<to>` di dalam
 * satu definisi SQL (bentuk quoted "p_<ref>" maupun bare p_<ref>.). */
export function rewriteSchema(sql: string, fromRef: string, toRef: string): string {
  if (fromRef === toRef) return sql;
  const from = `p_${fromRef}`;
  const to = `p_${toRef}`;
  return sql
    .split(`"${from}"`)
    .join(`"${to}"`)
    .replace(new RegExp(`\\b${from.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}\\.`, "g"), `${to}.`);
}

const DEF_BLOCKED_RE =
  /\b(CREATE\s+EXTENSION|DROP\s+EXTENSION|CREATE\s+ROLE|ALTER\s+ROLE|DROP\s+ROLE|CREATE\s+SCHEMA|DROP\s+SCHEMA|CREATE\s+DATABASE|DROP\s+DATABASE|ALTER\s+SYSTEM|GRANT\b|REVOKE\b|COPY\b|TRUNCATE\b|VACUUM|RESET\b)\b/i;
const FORGE_SCHEMA_RE = /\bforge\s*\./i;
const VAULT_SCHEMA_RE = /\bvault\s*\./i;

/**
 * Validasi satu definisi SQL yang tersimpan di export sebelum dieksekusi
 * saat import. Dokumen export adalah input dari console user, jadi
 * definisi di dalamnya TIDAK dipercaya begitu saja: hanya bentuk yang
 * diharapkan (CREATE [UNIQUE] INDEX / CREATE TRIGGER / CREATE OR REPLACE
 * FUNCTION), hanya menyentuh skema proyek target, tanpa kata kunci
 * berbahaya. Fungsi RPC boleh membawa `SET search_path = ...` (bagian
 * dari definisi yang dihasilkan pg_get_functiondef); SET lain ditolak.
 */
function validateStoredDefinition(
  sql: string,
  kind: "index" | "trigger" | "function",
  targetRef: string,
): void {
  const startRe =
    kind === "index"
      ? /^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+/i
      : kind === "trigger"
        ? /^\s*CREATE\s+TRIGGER\s+/i
        : /^\s*CREATE\s+OR\s+REPLACE\s+FUNCTION\s+/i;
  if (!startRe.test(sql))
    throw badRequest(`invalid ${kind} definition in backup (unexpected statement start)`);
  if (DEF_BLOCKED_RE.test(sql) || FORGE_SCHEMA_RE.test(sql) || VAULT_SCHEMA_RE.test(sql))
    throw badRequest(`invalid ${kind} definition in backup (blocked keyword or internal schema)`);
  if (kind === "function") {
    // SET hanya boleh search_path; SET lain (mis. SET ROLE) ditolak.
    const sets = [...sql.matchAll(/\bSET\s+([A-Za-z_][A-Za-z0-9_]*)/gi)];
    for (const m of sets) {
      if (m[1].toLowerCase() !== "search_path")
        throw badRequest("invalid function definition in backup (SET other than search_path)");
    }
  } else if (/\bSET\b/i.test(sql)) {
    throw badRequest(`invalid ${kind} definition in backup (SET is not allowed)`);
  }
  const schemaRefs = [...sql.matchAll(/"?p_[a-z0-9_-]+"?\s*\./gi)];
  for (const m of schemaRefs) {
    const schemaName = m[0].replace(/["\s.]/g, "");
    if (schemaName !== schemaOf(targetRef))
      throw badRequest(
        `${kind} definition in backup touches schema ${schemaName} (target is ${schemaOf(targetRef)})`,
      );
  }
  if (sql.includes(";")) {
    // Satu definisi = satu statement; titik-koma di dalam body fungsi
    // ($func$...$func$) tetap dihitung — definisi pg_get_functiondef
    // selalu mengandung ';' di body. Jadi cek ini hanya untuk index /
    // trigger yang memang satu baris.
    if (kind !== "function")
      throw badRequest(`invalid ${kind} definition in backup (multiple statements)`);
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

async function listTableIndexes(ref: string, table: string): Promise<ExportTable["indexes"]> {
  // Hanya indeks mandiri: indeks primary-key dan indeks yang menopang
  // constraint UNIQUE/FK dibuat ulang oleh CREATE TABLE, jadi tidak
  // diekspor (menerapkannya lagi akan gagal duplikat).
  const { rows } = await pool.query(
    `SELECT c2.relname AS name, pg_get_indexdef(ix.indexrelid) AS definition,
            ix.indisunique AS unique
       FROM pg_index ix
       JOIN pg_class c ON c.oid = ix.indrelid
       JOIN pg_class c2 ON c2.oid = ix.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2
        AND NOT ix.indisprimary
        AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = ix.indexrelid)
      ORDER BY c2.relname`,
    [schemaOf(ref), table],
  );
  return rows.map((r) => ({
    name: r.name as string,
    definition: r.definition as string,
    unique: r.unique as boolean,
  }));
}

async function listTableTriggerDefs(ref: string, table: string): Promise<ExportTable["triggers"]> {
  // fb_notify_* dibuat ulang oleh ensureNotifyTriggers() saat import.
  const { rows } = await pool.query(
    `SELECT t.tgname AS name, pg_get_triggerdef(t.oid) AS definition
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
        AND t.tgname NOT LIKE 'fb_notify_%'
      ORDER BY t.tgname`,
    [schemaOf(ref), table],
  );
  return rows.map((r) => ({ name: r.name as string, definition: r.definition as string }));
}

interface RpcExport {
  name: string;
  args: { name: string; type: string }[];
  returns: string;
  language: string;
  security_definer: boolean;
  allowed_roles: string[] | null;
  definition: string;
}

async function listRpcFunctions(ref: string): Promise<RpcExport[]> {
  const { rows } = await pool.query(
    `SELECT p.proname AS name,
            pg_get_function_arguments(p.oid) AS args_sql,
            pg_get_function_result(p.oid) AS returns,
            l.lanname AS language,
            p.prosecdef AS security_definer,
            pg_get_functiondef(p.oid) AS definition
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
      WHERE n.nspname = $1
      ORDER BY p.proname`,
    [schemaOf(ref)],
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
  return rows.map((r) => {
    const argsSql = (r.args_sql as string).trim();
    const args =
      argsSql === ""
        ? []
        : argsSql.split(",").map((part) => {
            const m = part.trim().match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?\s+(.+)$/);
            return m ? { name: m[1], type: m[2].replace(/\s+DEFAULT\s+.*$/i, "").trim() } : { name: part.trim(), type: "" };
          });
    return {
      name: r.name as string,
      args,
      returns: r.returns as string,
      language: r.language as string,
      security_definer: r.security_definer as boolean,
      allowed_roles: rolesByFn.get(r.name as string) ?? null,
      definition: r.definition as string,
    };
  });
}

async function buildExport(
  ref: string,
  opts: { includeData: boolean; includeStorageContent: boolean },
): Promise<ExportDoc> {
  const proj = await pool.query(
    "SELECT ref, name FROM forge.projects WHERE ref = $1",
    [ref],
  );
  if (proj.rows.length === 0) throw notFound(`project not found: ${ref}`);
  const settings = await getProjectSettings(ref);
  // google_client_secret TIDAK PERNAH keluar dari server (sama seperti
  // GET /settings yang mem-mask-nya): ekspor hanya menandai ada/tidak.
  const settingsRec = settings as unknown as Record<string, unknown>;
  const { google_client_secret: _secret, ...settingsRest } = settingsRec;
  void _secret;
  const settingsOut: Record<string, unknown> = {
    ...settingsRest,
    google_client_secret: null,
    google_client_secret_set: Boolean(settingsRec.google_client_secret),
  };

  const tablesRes = await pool.query(
    "SELECT table_name, columns FROM forge.project_tables WHERE project_ref = $1 ORDER BY created_at",
    [ref],
  );
  const tables: ExportTable[] = [];
  for (const t of tablesRes.rows) {
    const name = t.table_name as string;
    const columns = t.columns as ColumnDef[];
    const indexes = await listTableIndexes(ref, name);
    const triggers = await listTableTriggerDefs(ref, name);
    let rows: Record<string, unknown>[] = [];
    if (opts.includeData) {
      const res = await pool.query(
        `SELECT * FROM ${qi(schemaOf(ref))}.${qi(name)} ORDER BY created_at, id`,
      );
      rows = res.rows as Record<string, unknown>[];
    }
    tables.push({ name, columns, indexes, triggers, rows });
  }

  const rpc_functions = await listRpcFunctions(ref);

  const q = async (sql: string): Promise<Record<string, unknown>[]> =>
    (await pool.query(sql, [ref])).rows as Record<string, unknown>[];
  const policies = await q(
    `SELECT table_name, role, operation, allowed, filter_column, filter_value
       FROM forge.table_policies WHERE project_ref = $1 ORDER BY table_name, role, operation`,
  );
  const column_privileges = await q(
    `SELECT table_name, column_name, role, can_read, can_write
       FROM forge.column_privileges WHERE project_ref = $1 ORDER BY table_name, column_name, role`,
  );
  const webhooks = await q(
    `SELECT table_name, events, url, secret, active
       FROM forge.webhooks WHERE project_ref = $1 ORDER BY table_name, created_at`,
  );
  const functions = await q(
    `SELECT slug, code, auth_role, methods, secret_keys
       FROM forge.functions WHERE project_ref = $1 ORDER BY slug`,
  );
  const function_schedules = await q(
    `SELECT slug, cron, active FROM forge.function_schedules
      WHERE project_ref = $1 ORDER BY slug`,
  );
  const buckets = await q(
    `SELECT name, public, max_upload_bytes FROM forge.buckets
      WHERE project_ref = $1 ORDER BY created_at`,
  );
  const storage_policies = await q(
    `SELECT bucket, role, can_read, can_write FROM forge.storage_policies
      WHERE project_ref = $1 ORDER BY bucket, role`,
  );
  const secrets = await q(
    `SELECT key, table_name FROM forge.project_secrets WHERE project_ref = $1 ORDER BY key`,
  );
  const filesRes = await pool.query(
    `SELECT bucket, path, size, mime FROM forge.files
      WHERE project_ref = $1 ORDER BY bucket, path`,
    [ref],
  );
  const storageEntries: ExportDoc["storage"] = [];
  for (const f of filesRes.rows) {
    const bucket = f.bucket as string;
    const filePath = f.path as string;
    let content_base64: string | null = null;
    let sha256: string | null = null;
    let missing = false;
    if (opts.includeStorageContent) {
      const buf = await storage.getBuffer(ref, bucket, filePath);
      if (buf === null) {
        missing = true;
      } else {
        content_base64 = buf.toString("base64");
        sha256 = crypto.createHash("sha256").update(buf).digest("hex");
      }
    }
    storageEntries.push({
      bucket,
      path: filePath,
      size: Number(f.size),
      mime: f.mime as string,
      sha256,
      content_base64,
      missing,
    });
  }

  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: new Date().toISOString(),
    source_project: { ref, name: proj.rows[0].name as string },
    project: { name: proj.rows[0].name as string, settings: settingsOut },
    tables,
    rpc_functions,
    policies: policies as ExportDoc["policies"],
    column_privileges: column_privileges as ExportDoc["column_privileges"],
    webhooks: webhooks as ExportDoc["webhooks"],
    functions: functions as ExportDoc["functions"],
    function_schedules: function_schedules as ExportDoc["function_schedules"],
    buckets: buckets as ExportDoc["buckets"],
    storage_policies: storage_policies as ExportDoc["storage_policies"],
    storage: storageEntries,
    secrets: secrets as ExportDoc["secrets"],
  };
}

// ---------------------------------------------------------------------------
// Import — validasi dokumen
// ---------------------------------------------------------------------------

const SETTINGS_KEYS = new Set([
  "allow_signup",
  "password_min_length",
  "max_upload_bytes",
  "default_bucket_public",
  "google_oauth_enabled",
  "google_client_id",
  "google_redirect_uri",
  "allowed_origins",
  "rate_limit_per_minute",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function reqArray(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) throw badRequest(`backup is invalid: ${what} must be an array`);
  return v;
}

/** Validasi struktur dokumen + kembalikan dokumen yang sudah dinormalisasi. */
function validateExportDoc(input: unknown): ExportDoc {
  if (!isPlainObject(input)) throw badRequest("backup is invalid: expected a JSON object");
  const doc = input as Record<string, unknown>;
  if (doc.format !== EXPORT_FORMAT)
    throw badRequest(`backup is invalid: format must be ${EXPORT_FORMAT}`);
  if (doc.version !== EXPORT_VERSION)
    throw badRequest(`backup is invalid: unsupported version ${String(doc.version)} (want ${EXPORT_VERSION})`);
  if (!isPlainObject(doc.project) || typeof doc.project.name !== "string" || !doc.project.name.trim())
    throw badRequest("backup is invalid: project.name is required");
  if (!isPlainObject(doc.project.settings))
    throw badRequest("backup is invalid: project.settings must be an object");
  for (const key of Object.keys(doc.project.settings)) {
    if (key === "google_client_secret" || key === "google_client_secret_set") continue;
    if (!SETTINGS_KEYS.has(key))
      throw badRequest(`backup is invalid: unknown settings key ${key}`);
  }
  const tables = reqArray(doc.tables, "tables").map((t, i) => {
    if (!isPlainObject(t)) throw badRequest(`backup is invalid: tables[${i}] must be an object`);
    if (!isValidIdent(t.name)) throw badRequest(`backup is invalid: bad table name ${String(t.name)}`);
    const columns = validateColumns(t.columns);
    const indexes = reqArray(t.indexes ?? [], `tables[${i}].indexes`).map((ix) => {
      if (!isPlainObject(ix) || !isValidIdent(ix.name) || typeof ix.definition !== "string")
        throw badRequest(`backup is invalid: bad index in table ${String(t.name)}`);
      return { name: ix.name as string, definition: ix.definition as string, unique: ix.unique === true };
    });
    const triggers = reqArray(t.triggers ?? [], `tables[${i}].triggers`).map((tr) => {
      if (!isPlainObject(tr) || !isValidIdent(tr.name) || typeof tr.definition !== "string")
        throw badRequest(`backup is invalid: bad trigger in table ${String(t.name)}`);
      return { name: tr.name as string, definition: tr.definition as string };
    });
    const rows = reqArray(t.rows ?? [], `tables[${i}].rows`).map((r) => {
      if (!isPlainObject(r)) throw badRequest(`backup is invalid: rows must be objects`);
      return r as Record<string, unknown>;
    });
    return { name: t.name as string, columns, indexes, triggers, rows };
  });
  const tableNames = new Set(tables.map((t) => t.name));
  const rpc_functions = reqArray(doc.rpc_functions ?? [], "rpc_functions").map((f) => {
    if (!isPlainObject(f) || !isValidIdent(f.name) || typeof f.definition !== "string")
      throw badRequest("backup is invalid: bad rpc function");
    if (!Array.isArray(f.args)) throw badRequest("backup is invalid: rpc args must be an array");
    for (const a of f.args as unknown[]) {
      if (!isPlainObject(a) || !isValidIdent(a.name) || typeof a.type !== "string")
        throw badRequest("backup is invalid: bad rpc argument");
    }
    const allowed = f.allowed_roles;
    if (allowed !== null && allowed !== undefined) {
      if (!Array.isArray(allowed) || allowed.some((r) => !["anon", "authenticated", "service"].includes(String(r))))
        throw badRequest("backup is invalid: bad rpc allowed_roles");
    }
    return {
      name: f.name as string,
      args: (f.args as { name: string; type: string }[]).map((a) => ({ name: a.name, type: a.type })),
      returns: String(f.returns ?? ""),
      language: String(f.language ?? ""),
      security_definer: f.security_definer === true,
      allowed_roles: (allowed as string[] | null) ?? null,
      definition: f.definition as string,
    };
  });
  const policies = reqArray(doc.policies ?? [], "policies").map((p) => {
    if (
      !isPlainObject(p) ||
      !isValidIdent(p.table_name) ||
      !tableNames.has(p.table_name as string) ||
      !["anon", "authenticated"].includes(String(p.role)) ||
      !["select", "insert", "update", "delete"].includes(String(p.operation)) ||
      typeof p.allowed !== "boolean" ||
      (p.filter_column !== null && !isValidIdent(p.filter_column)) ||
      (p.filter_value !== null && typeof p.filter_value !== "string")
    )
      throw badRequest("backup is invalid: bad policy");
    return {
      table_name: p.table_name as string,
      role: p.role as string,
      operation: p.operation as string,
      allowed: p.allowed as boolean,
      filter_column: p.filter_column as string | null,
      filter_value: p.filter_value as string | null,
    };
  });
  const column_privileges = reqArray(doc.column_privileges ?? [], "column_privileges").map((p) => {
    if (
      !isPlainObject(p) ||
      !isValidIdent(p.table_name) ||
      !tableNames.has(p.table_name as string) ||
      !isValidIdent(p.column_name) ||
      !["anon", "authenticated"].includes(String(p.role)) ||
      typeof p.can_read !== "boolean" ||
      typeof p.can_write !== "boolean"
    )
      throw badRequest("backup is invalid: bad column privilege");
    return {
      table_name: p.table_name as string,
      column_name: p.column_name as string,
      role: p.role as string,
      can_read: p.can_read as boolean,
      can_write: p.can_write as boolean,
    };
  });
  const webhooks = reqArray(doc.webhooks ?? [], "webhooks").map((w) => {
    if (
      !isPlainObject(w) ||
      !isValidIdent(w.table_name) ||
      !tableNames.has(w.table_name as string) ||
      !Array.isArray(w.events) ||
      (w.events as unknown[]).length === 0 ||
      (w.events as unknown[]).some((e) => !["insert", "update", "delete"].includes(String(e).toLowerCase())) ||
      typeof w.url !== "string" ||
      typeof w.secret !== "string" ||
      (w.secret as string).length < 8
    )
      throw badRequest("backup is invalid: bad webhook");
    let u: URL;
    try {
      u = new URL(w.url as string);
    } catch {
      throw badRequest("backup is invalid: bad webhook url");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:")
      throw badRequest("backup is invalid: bad webhook url");
    return {
      table_name: w.table_name as string,
      events: (w.events as string[]).map((e) => e.toLowerCase()),
      url: w.url as string,
      secret: w.secret as string,
      active: w.active !== false,
    };
  });
  const functions = reqArray(doc.functions ?? [], "functions").map((f) => {
    if (
      !isPlainObject(f) ||
      !isValidIdent(f.slug) ||
      typeof f.code !== "string" ||
      !(f.code as string).trim() ||
      !["anon", "authenticated", "service"].includes(String(f.auth_role ?? "anon")) ||
      !Array.isArray(f.methods) ||
      (f.methods as unknown[]).length === 0 ||
      (f.methods as unknown[]).some(
        (m) => !["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(String(m)),
      ) ||
      !Array.isArray(f.secret_keys)
    )
      throw badRequest("backup is invalid: bad edge function");
    return {
      slug: f.slug as string,
      code: f.code as string,
      auth_role: String(f.auth_role ?? "anon"),
      methods: (f.methods as string[]) ?? ["POST"],
      secret_keys: (f.secret_keys as string[]).filter((k) => typeof k === "string"),
    };
  });
  const function_schedules = reqArray(doc.function_schedules ?? [], "function_schedules").map((s) => {
    if (!isPlainObject(s) || !isValidIdent(s.slug) || typeof s.cron !== "string" || !(s.cron as string).trim())
      throw badRequest("backup is invalid: bad function schedule");
    return { slug: s.slug as string, cron: s.cron as string, active: s.active !== false };
  });
  const buckets = reqArray(doc.buckets ?? [], "buckets").map((b) => {
    if (
      !isPlainObject(b) ||
      !isValidIdent(b.name) ||
      typeof b.public !== "boolean" ||
      (b.max_upload_bytes !== null &&
        b.max_upload_bytes !== undefined &&
        (!Number.isInteger(b.max_upload_bytes) || (b.max_upload_bytes as number) < 0))
    )
      throw badRequest("backup is invalid: bad bucket");
    return {
      name: b.name as string,
      public: b.public as boolean,
      max_upload_bytes: (b.max_upload_bytes as number | null) ?? null,
    };
  });
  const bucketNames = new Set(buckets.map((b) => b.name));
  const storage_policies = reqArray(doc.storage_policies ?? [], "storage_policies").map((p) => {
    if (
      !isPlainObject(p) ||
      !bucketNames.has(p.bucket as string) ||
      !["anon", "authenticated"].includes(String(p.role)) ||
      typeof p.can_read !== "boolean" ||
      typeof p.can_write !== "boolean"
    )
      throw badRequest("backup is invalid: bad storage policy");
    return {
      bucket: p.bucket as string,
      role: p.role as string,
      can_read: p.can_read as boolean,
      can_write: p.can_write as boolean,
    };
  });
  const storage = reqArray(doc.storage ?? [], "storage").map((f) => {
    if (
      !isPlainObject(f) ||
      !bucketNames.has(f.bucket as string) ||
      typeof f.path !== "string" ||
      !(f.path as string) ||
      !Number.isInteger(f.size) ||
      typeof f.mime !== "string"
    )
      throw badRequest("backup is invalid: bad storage entry");
    if (f.content_base64 !== null && f.content_base64 !== undefined && typeof f.content_base64 !== "string")
      throw badRequest("backup is invalid: bad storage content");
    if (f.content_base64) {
      try {
        Buffer.from(f.content_base64 as string, "base64");
      } catch {
        throw badRequest("backup is invalid: storage content is not valid base64");
      }
    }
    return {
      bucket: f.bucket as string,
      path: f.path as string,
      size: f.size as number,
      mime: f.mime as string,
      sha256: (f.sha256 as string | null) ?? null,
      content_base64: (f.content_base64 as string | null) ?? null,
      missing: f.missing === true,
    };
  });
  const secrets = reqArray(doc.secrets ?? [], "secrets").map((s) => {
    if (!isPlainObject(s) || typeof s.key !== "string" || !s.key)
      throw badRequest("backup is invalid: bad secret entry");
    return { key: s.key as string, table_name: (s.table_name as string | null) ?? null };
  });
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: typeof doc.exported_at === "string" ? doc.exported_at : "",
    source_project: isPlainObject(doc.source_project)
      ? { ref: String(doc.source_project.ref ?? ""), name: String(doc.source_project.name ?? "") }
      : { ref: "", name: "" },
    project: {
      name: (doc.project as Record<string, unknown>).name as string,
      settings: (doc.project as Record<string, unknown>).settings as Record<string, unknown>,
    },
    tables,
    rpc_functions,
    policies,
    column_privileges,
    webhooks,
    functions,
    function_schedules,
    buckets,
    storage_policies,
    storage,
    secrets,
  };
}

// ---------------------------------------------------------------------------
// Import — eksekusi
// ---------------------------------------------------------------------------

function fkClause(ref: string, table: string, c: ColumnDef): string {
  const r = c.references!;
  const onDelete =
    r.onDelete === "cascade" ? "CASCADE" : r.onDelete === "set null" ? "SET NULL" : "RESTRICT";
  return (
    `CONSTRAINT ${qi(`fk_${table}_${c.name}`)} FOREIGN KEY (${qi(c.name)}) ` +
    `REFERENCES ${qi(schemaOf(ref))}.${qi(r.table)} (${qi(r.column)}) ON DELETE ${onDelete}`
  );
}

function buildCreateTableSql(ref: string, table: string, columns: ColumnDef[]): string {
  const colSql = columns
    .map((c) => `${qi(c.name)} ${pgTypeFor(c)}${c.nullable === false ? " NOT NULL" : ""}`)
    .join(", ");
  const fkSql = columns
    .filter((c) => c.references)
    .map((c) => fkClause(ref, table, c))
    .join(", ");
  return (
    `CREATE TABLE ${qi(schemaOf(ref))}.${qi(table)} (` +
    `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ` +
    `created_at timestamptz NOT NULL DEFAULT now()` +
    (colSql ? `, ${colSql}` : "") +
    (fkSql ? `, ${fkSql}` : "") +
    `)`
  );
}

/** Urutan tabel supaya FK selalu menunjuk tabel yang sudah dibuat.
 * Siklus FK (A↔B) tidak bisa diurutkan: kembalikan urutan asal dan
 * biarkan percobaan ulang saat insert data yang menanganinya. */
function topoSortTables(tables: ExportTable[]): ExportTable[] {
  const byName = new Map(tables.map((t) => [t.name, t]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const out: ExportTable[] = [];
  const visit = (name: string): void => {
    if (visited.has(name) || !byName.has(name)) return;
    if (visiting.has(name)) return; // siklus: berhenti, urutan asal dipakai
    visiting.add(name);
    const t = byName.get(name)!;
    for (const c of t.columns) {
      if (c.references && byName.has(c.references.table)) visit(c.references.table);
    }
    visiting.delete(name);
    visited.add(name);
    out.push(t);
  };
  for (const t of tables) visit(t.name);
  return out;
}

async function insertTableRows(
  client: PoolClient,
  ref: string,
  table: ExportTable,
  /** Retry pass (siklus FK): baris yang sudah masuk di percobaan pertama
   * dilewati (ON CONFLICT DO NOTHING), supaya retry tidak bentrok PK. */
  retry = false,
): Promise<number> {
  const byName = new Map<string, ColumnDef>(table.columns.map((c) => [c.name, c]));
  byName.set("id", { name: "id", type: "uuid", nullable: false });
  byName.set("created_at", { name: "created_at", type: "timestamp", nullable: false });
  let inserted = 0;
  for (const row of table.rows) {
    if (typeof row.id !== "string" || !row.id)
      throw badRequest(`backup is invalid: row in table ${table.name} is missing id`);
    const names: string[] = [];
    const values: unknown[] = [];
    const casts: string[] = [];
    for (const [key, val] of Object.entries(row)) {
      const col = byName.get(key);
      if (!col) throw badRequest(`backup is invalid: unknown column ${key} in table ${table.name}`);
      names.push(key);
      values.push(validateValue(col, val));
      casts.push(pgTypeFor(col));
    }
    const placeholders = values.map((_, i) => `$${i + 1}::${casts[i]}`).join(", ");
    try {
      const res = await client.query(
        `INSERT INTO ${qi(schemaOf(ref))}.${qi(table.name)} (${names.map(qi).join(", ")}) VALUES (${placeholders})` +
          (retry ? ` ON CONFLICT (id) DO NOTHING` : ``),
        values,
      );
      // rowCount 0 di retry pass = baris sudah ada dari percobaan pertama.
      inserted += res.rowCount ?? 0;
    } catch (err) {
      throw new ApiError(
        400,
        `import failed: cannot insert row ${String(row.id)} into ${table.name}: ${(err as Error).message}`,
      );
    }
  }
  return inserted;
}

async function assertTargetEmpty(ref: string): Promise<void> {
  const counts = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM forge.project_tables WHERE project_ref = $1) AS tables,
       (SELECT count(*)::int FROM forge.buckets WHERE project_ref = $1) AS buckets,
       (SELECT count(*)::int FROM forge.functions WHERE project_ref = $1) AS functions,
       (SELECT count(*)::int FROM forge.webhooks WHERE project_ref = $1) AS webhooks,
       (SELECT count(*)::int FROM forge.files WHERE project_ref = $1) AS files,
       (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $2) AS rpc_functions`,
    [ref, schemaOf(ref)],
  );
  const c = counts.rows[0] as Record<string, number>;
  const nonEmpty = Object.keys(c).filter((k) => Number(c[k]) > 0);
  if (nonEmpty.length > 0) {
    throw conflict(
      `target project ${ref} is not empty (${nonEmpty.map((k) => `${k}: ${c[k]}`).join(", ")}); ` +
        `import only restores into an empty project — create a new project first`,
    );
  }
}

interface ImportSummary {
  tables: number;
  rows: number;
  indexes: number;
  triggers: number;
  rpc_functions: number;
  policies: number;
  column_privileges: number;
  webhooks: number;
  functions: number;
  function_schedules: number;
  buckets: number;
  storage_policies: number;
  files: number;
  storage_bytes: number;
}

async function runImport(
  ref: string,
  doc: ExportDoc,
): Promise<{ summary: ImportSummary; warnings: string[] }> {
  const warnings: string[] = [];
  const sourceRef = doc.source_project.ref || "unknown";
  const orderedTables = topoSortTables(doc.tables);

  // -- 1. Storage dulu (di luar transaksi DB): bila transaksi DB gagal,
  // target tetap kosong sehingga import bisa diulang; file yatim di
  // disk akan ditimpa ulang oleh percobaan berikutnya.
  let filesRestored = 0;
  let storageBytes = 0;
  const storedFiles: { bucket: string; path: string; size: number; mime: string }[] = [];
  for (const f of doc.storage) {
    if (f.missing) {
      warnings.push(`storage file ${f.bucket}/${f.path} was already missing in the backup — skipped`);
      continue;
    }
    if (!f.content_base64) {
      warnings.push(
        `storage file ${f.bucket}/${f.path} has no content in the backup (manifest only) — metadata restored, re-upload the bytes`,
      );
      storedFiles.push({ bucket: f.bucket, path: f.path, size: f.size, mime: f.mime });
      continue;
    }
    const buf = Buffer.from(f.content_base64, "base64");
    if (f.sha256) {
      const hash = crypto.createHash("sha256").update(buf).digest("hex");
      if (hash !== f.sha256) {
        warnings.push(`storage file ${f.bucket}/${f.path} failed sha256 check — skipped`);
        continue;
      }
    }
    try {
      const size = await storage.put(ref, f.bucket, f.path, buf, f.mime);
      storedFiles.push({ bucket: f.bucket, path: f.path, size, mime: f.mime });
      filesRestored++;
      storageBytes += size;
    } catch (err) {
      warnings.push(`storage file ${f.bucket}/${f.path} could not be stored: ${(err as Error).message}`);
    }
  }

  // -- 2. Secret TIDAK PERNAH direstore nilainya (hanya nama yang
  // diekspor): laporkan, dan bersihkan secret_keys fungsi yang
  // menunjuk secret yang tidak ada (deploy akan menolaknya).
  const secretNames = new Set(doc.secrets.map((s) => s.key));
  if (doc.secrets.length > 0) {
    warnings.push(
      `secrets are NOT restored (values are never exported): recreate manually: ${doc.secrets.map((s) => s.key).join(", ")}`,
    );
  }
  if ((doc.project.settings as Record<string, unknown>).google_client_secret_set) {
    warnings.push("google_client_secret is NOT restored (values are never exported) — set it again in project settings");
  }
  const functions = doc.functions.map((fn) => {
    const missingKeys = fn.secret_keys.filter((k) => !secretNames.has(k));
    // secret_keys hanya valid bila secret-nya ada; karena nilai secret
    // tidak direstore, SEMUA secret_keys dibersihkan (secret-nya sendiri
    // belum ada di target) — kecuali bila pemanggil membuat ulang secret
    // itu dulu, di luar import ini.
    if (fn.secret_keys.length > 0) {
      warnings.push(
        `edge function ${fn.slug}: secret_keys [${fn.secret_keys.join(", ")}] cleared — recreate the secrets first, then reassign them to the function`,
      );
    }
    void missingKeys;
    return { ...fn, secret_keys: [] as string[] };
  });

  // -- 3. Transaksi DB: skema + registry + data (gagal = rollback penuh).
  const summary: ImportSummary = {
    tables: 0,
    rows: 0,
    indexes: 0,
    triggers: 0,
    rpc_functions: 0,
    policies: 0,
    column_privileges: 0,
    webhooks: 0,
    functions: 0,
    function_schedules: 0,
    buckets: 0,
    storage_policies: 0,
    files: filesRestored,
    storage_bytes: storageBytes,
  };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Settings (tanpa google_client_secret — tidak pernah ada di export).
    const settingsPatch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc.project.settings)) {
      if (k === "google_client_secret" || k === "google_client_secret_set") continue;
      if (!SETTINGS_KEYS.has(k)) continue;
      settingsPatch[k] = v;
    }
    if (Object.keys(settingsPatch).length > 0) {
      const current = await getProjectSettings(ref);
      const merged = { ...current, ...settingsPatch };
      delete (merged as Record<string, unknown>).google_client_secret;
      await client.query("UPDATE forge.projects SET settings = $1 WHERE ref = $2", [
        JSON.stringify(merged),
        ref,
      ]);
    }
    // Tabel (urutan topo) + registry project_tables.
    for (const t of orderedTables) {
      try {
        await client.query(buildCreateTableSql(ref, t.name, t.columns));
      } catch (err) {
        throw new ApiError(400, `import failed: cannot create table ${t.name}: ${(err as Error).message}`);
      }
      await client.query(
        `INSERT INTO forge.project_tables (project_ref, table_name, columns) VALUES ($1,$2,$3)`,
        [ref, t.name, JSON.stringify(t.columns)],
      );
      summary.tables++;
    }
    // Fungsi RPC (dulu, supaya trigger bisa merujuknya) + authorizations.
    for (const fn of doc.rpc_functions) {
      const def = rewriteSchema(fn.definition, sourceRef, ref);
      validateStoredDefinition(def, "function", ref);
      try {
        await client.query(def);
      } catch (err) {
        throw new ApiError(400, `import failed: cannot create RPC function ${fn.name}: ${(err as Error).message}`);
      }
      if (fn.allowed_roles) {
        for (const role of fn.allowed_roles) {
          await client.query(
            `INSERT INTO forge.rpc_authorizations (project_ref, function_name, role)
             VALUES ($1,$2,$3) ON CONFLICT (project_ref, function_name, role) DO NOTHING`,
            [ref, fn.name, role],
          );
        }
      }
      summary.rpc_functions++;
    }
    // Indeks + trigger per tabel.
    for (const t of orderedTables) {
      for (const ix of t.indexes) {
        const def = rewriteSchema(ix.definition, sourceRef, ref);
        validateStoredDefinition(def, "index", ref);
        try {
          await client.query(def);
        } catch (err) {
          throw new ApiError(400, `import failed: cannot create index ${ix.name} on ${t.name}: ${(err as Error).message}`);
        }
        summary.indexes++;
      }
      for (const tr of t.triggers) {
        const def = rewriteSchema(tr.definition, sourceRef, ref);
        validateStoredDefinition(def, "trigger", ref);
        try {
          await client.query(def);
        } catch (err) {
          throw new ApiError(400, `import failed: cannot create trigger ${tr.name} on ${t.name}: ${(err as Error).message}`);
        }
        summary.triggers++;
      }
    }
    // Registry: policies, column privileges, webhooks, edge functions,
    // jadwal, buckets, storage policies.
    for (const p of doc.policies) {
      await client.query(
        `INSERT INTO forge.table_policies (project_ref, table_name, role, operation, allowed, filter_column, filter_value)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [ref, p.table_name, p.role, p.operation, p.allowed, p.filter_column, p.filter_value],
      );
      summary.policies++;
    }
    for (const p of doc.column_privileges) {
      await client.query(
        `INSERT INTO forge.column_privileges (project_ref, table_name, column_name, role, can_read, can_write)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [ref, p.table_name, p.column_name, p.role, p.can_read, p.can_write],
      );
      summary.column_privileges++;
    }
    for (const w of doc.webhooks) {
      await client.query(
        `INSERT INTO forge.webhooks (project_ref, table_name, events, url, secret, active)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [ref, w.table_name, w.events, w.url, w.secret, w.active],
      );
      summary.webhooks++;
    }
    for (const fn of functions) {
      await client.query(
        `INSERT INTO forge.functions (project_ref, slug, code, auth_role, methods, secret_keys)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [ref, fn.slug, fn.code, fn.auth_role, fn.methods, fn.secret_keys],
      );
      // Riwayat versi TIDAK diekspor (hanya kode terbaru); tulis satu
      // baris versi 1 supaya GET /functions melaporkan version 1 seperti
      // fungsi yang baru di-deploy, bukan null.
      await client.query(
        `INSERT INTO forge.function_versions (project_ref, slug, version, code)
         VALUES ($1,$2,1,$3)`,
        [ref, fn.slug, fn.code],
      );
      summary.functions++;
    }
    for (const s of doc.function_schedules) {
      await client.query(
        `INSERT INTO forge.function_schedules (project_ref, slug, cron, active)
         VALUES ($1,$2,$3,$4)`,
        [ref, s.slug, s.cron, s.active],
      );
      summary.function_schedules++;
    }
    for (const b of doc.buckets) {
      await client.query(
        `INSERT INTO forge.buckets (project_ref, name, public, max_upload_bytes)
         VALUES ($1,$2,$3,$4)`,
        [ref, b.name, b.public, b.max_upload_bytes],
      );
      summary.buckets++;
    }
    for (const p of doc.storage_policies) {
      await client.query(
        `INSERT INTO forge.storage_policies (project_ref, bucket, role, can_read, can_write)
         VALUES ($1,$2,$3,$4,$5)`,
        [ref, p.bucket, p.role, p.can_read, p.can_write],
      );
      summary.storage_policies++;
    }
    // Metadata file storage (hanya yang berhasil / manifest-only).
    for (const f of storedFiles) {
      await client.query(
        `INSERT INTO forge.files (project_ref, bucket, path, size, mime)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (project_ref, bucket, path) DO UPDATE SET size = EXCLUDED.size, mime = EXCLUDED.mime`,
        [ref, f.bucket, f.path, f.size, f.mime],
      );
    }
    // Data baris, urutan topo; satu percobaan ulang untuk siklus FK.
    const failed: ExportTable[] = [];
    for (const t of orderedTables) {
      try {
        summary.rows += await insertTableRows(client, ref, t);
      } catch (err) {
        failed.push(t);
        void err;
      }
    }
    for (const t of failed) {
      // Baris tabel yang gagal di percobaan pertama dicoba lagi setelah
      // tabel lain terisi (menangani siklus FK A↔B). Bila tetap gagal,
      // error aslinya dilempar (transaksi di-rollback di bawah).
      summary.rows += await insertTableRows(client, ref, t, true);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, `import failed: ${(err as Error).message}`);
  } finally {
    client.release();
  }
  // Trigger realtime untuk tabel hasil restore (seperti schema/apply).
  try {
    await ensureNotifyTriggers(ref);
  } catch {
    warnings.push("could not create realtime notify triggers — realtime events may be missing until tables are recreated");
  }
  invalidateProjectSettingsCache(ref);
  return { summary, warnings };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerBackupRoutes(app: FastifyInstance): void {
  // GET /api/v1/:ref/export (console)
  //   ?include_data=1|0 (default 1), ?include_storage_content=1|0 (default 1),
  //   ?download=1 — Content-Disposition attachment.
  // Mengembalikan satu dokumen JSON (format forgebase-project-export v1).
  app.get("/api/v1/:ref/export", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const q = req.query as Record<string, string | undefined>;
    const doc = await buildExport(ref, {
      includeData: q.include_data !== "0" && q.include_data !== "false",
      includeStorageContent:
        q.include_storage_content !== "0" && q.include_storage_content !== "false",
    });
    await logAudit(user.email, "backup.export", ref, {
      tables: doc.tables.length,
      rows: doc.tables.reduce((n, t) => n + t.rows.length, 0),
      files: doc.storage.length,
      source_ref: ref,
    });
    if (q.download === "1" || q.download === "true") {
      reply.header(
        "Content-Disposition",
        `attachment; filename="${ref}-export.json"`,
      );
    }
    return doc;
  });

  // POST /api/v1/:ref/import (console) — restore dokumen export ke proyek
  // target yang masih KOSONG (0 tabel/bucket/function/webhook/file/RPC).
  // Body: dokumen JSON langsung, atau {"backup": {...}}, atau multipart
  // dengan field file `backup` berisi file JSON (untuk export besar —
  // batas multipart 50 MiB, di atas batas body JSON 10 MiB).
  app.post("/api/v1/:ref/import", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref, true);
    let input: unknown;
    const contentType = String(req.headers["content-type"] || "");
    if (contentType.includes("multipart/form-data")) {
      const file = await req.file();
      if (!file) throw badRequest("multipart field 'backup' (JSON file) is required");
      const buf = await file.toBuffer();
      try {
        input = JSON.parse(buf.toString("utf8"));
      } catch {
        throw badRequest("backup file is not valid JSON");
      }
    } else {
      const body = (req.body || {}) as Record<string, unknown>;
      input = isPlainObject(body.backup) ? body.backup : body;
    }
    const doc = validateExportDoc(input);
    await assertTargetEmpty(ref);
    const { summary, warnings } = await runImport(ref, doc);
    await logAudit(user.email, "project.import", ref, {
      source_ref: doc.source_project.ref || null,
      tables: summary.tables,
      rows: summary.rows,
      files: summary.files,
      warnings: warnings.length,
    });
    return reply.code(201).send({
      ok: true,
      target_ref: ref,
      source_ref: doc.source_project.ref || null,
      source_name: doc.source_project.name || doc.project.name,
      imported: summary,
      warnings,
    });
  });
}
