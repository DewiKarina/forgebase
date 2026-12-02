import type { FastifyInstance, FastifyRequest } from "fastify";
import * as jwt from "jsonwebtoken";
import { pool } from "./db";
import {
  requireConsoleProject,
  type EndUserIdentity,
  type ProjectRole,
} from "./auth";
import { badRequest, isValidIdent } from "./util";

/**
 * Fase 3 item 18 — audit trail perubahan DATA end-user.
 *
 * Beda dengan forge.audit_log (routes/audit.ts, aksi console): modul ini
 * mencatat baca/tulis data end-user lewat auto REST (routes/tables.ts),
 * batch (routes/batch.ts) dan pemanggilan RPC (routes/dbExtras.ts):
 * insert/update/delete per baris dengan nilai sebelum/sesudah, baca
 * secara ringkas (jumlah baris + filter, TANPA isi baris), dan RPC
 * sebagai satu baris invokasi (lihat DataAuditAction "rpc").
 *
 * Format audit & batas payload:
 * - before/after: satu baris penuh (kolom date sudah dinormalisasi ke
 *   YYYY-MM-DD dan kolom yang tidak boleh dibaca actor sudah dibuang
 *   oleh pemanggil). JSON di atas DATA_AUDIT_MAX_BYTES (7 KiB, sama
 *   seperti batas realtime NOTIFY_TRUNCATE_BYTES) diganti marker
 *   {"truncated": true} dan kolom truncated=true; row_id tetap
 *   tersimpan supaya barisnya bisa diidentifikasi.
 * - read: satu baris audit per request GET (bukan per baris hasil),
 *   dengan row_count = total baris yang cocok (count) dan filter =
 *   query string (dipotong 1000 karakter). Isi baris tidak disimpan.
 * - rpc (Fase 4 item 5): satu baris audit per pemanggilan RPC yang
 *   berhasil, dengan table_name = nama fungsi, filter = argumen JSON
 *   (dipotong 1000 karakter), row_count = jumlah baris yang
 *   dikembalikan (null untuk fungsi void). BATASAN JUJUR: isi fungsi
 *   RPC adalah SQL arbitrer — baris tabel yang diubah DI DALAM fungsi
 *   tidak bisa ditentukan dengan pasti, jadi tidak ada baris audit
 *   insert/update/delete per baris untuk efek samping RPC; yang
 *   tercatat hanya invokasinya (fungsi, argumen, aktor, jumlah baris
 *   hasil). Siapa pun yang butuh audit per baris atas efek RPC harus
 *   memakai jalur REST/batch, atau menulis fungsi yang mengembalikan
 *   baris yang diubah.
 * - actor: anon | authenticated (user:<uuid>) | service (api key
 *   proyek) | console (JWT console yang memanggil data-plane).
 *
 * Audit write bersifat best-effort: logDataAudit tidak pernah throw —
 * gagal tulis (mis. tabel belum termigrasi) hanya dicatat ke console
 * dan tidak pernah menggagalkan request data yang memicunya. Pemanggil
 * boleh `await` (supaya tes bisa membaca audit tepat setelah respons)
 * atau `void`-kan.
 */

export const DATA_AUDIT_MAX_BYTES = 7000;
export const DATA_AUDIT_MAX_FILTER_CHARS = 1000;

export type DataAuditActorType = "anon" | "authenticated" | "service" | "console";

export interface DataAuditActor {
  type: DataAuditActorType;
  id: string | null;
  email: string | null;
}

export type DataAuditAction = "read" | "insert" | "update" | "delete" | "rpc";

export interface DataAuditEntry {
  projectRef: string;
  table: string;
  action: DataAuditAction;
  actor: DataAuditActor;
  /** UUID baris (string) untuk tulis; null untuk baca. */
  rowId?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  /** Total baris yang cocok, hanya untuk baca. Untuk rpc: jumlah baris
   * yang dikembalikan fungsi (null untuk fungsi void). */
  rowCount?: number | null;
  /** Query string mentah (?a=eq.1&...), hanya untuk baca. Untuk rpc:
   * argumen pemanggilan sebagai JSON (dipotong 1000 karakter). */
  filter?: string | null;
}

/**
 * Bangun actor audit dari hasil requireProjectAccess. Peran service
 * dibedakan: JWT console (payload punya `sub`, tanpa klaim `project`)
 * dicatat sebagai actor console dengan email-nya; api key proyek
 * dicatat sebagai service tanpa identitas orang.
 */
export function actorFromProjectAccess(
  req: FastifyRequest,
  auth: { role: ProjectRole; user?: EndUserIdentity },
): DataAuditActor {
  if (auth.user) {
    return { type: "authenticated", id: auth.user.userId, email: auth.user.email || null };
  }
  if (auth.role === "anon") return { type: "anon", id: null, email: null };
  // service: console JWT atau api key proyek.
  const header = req.headers.authorization || "";
  const m = header.match(/^Bearer\s+(.+)$/);
  if (m) {
    try {
      const decoded = jwt.decode(m[1]) as { sub?: unknown; email?: unknown; project?: unknown } | null;
      if (decoded && decoded.sub && !decoded.project) {
        return {
          type: "console",
          id: String(decoded.sub),
          email: typeof decoded.email === "string" ? decoded.email : null,
        };
      }
    } catch {
      /* bukan JWT — tetap service */
    }
  }
  return { type: "service", id: null, email: null };
}

/** Potong satu payload baris ke batas byte; kembalikan [jsonb, truncated]. */
function capPayload(
  value: Record<string, unknown> | null | undefined,
): [string | null, boolean] {
  if (value === null || value === undefined) return [null, false];
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, "utf8") <= DATA_AUDIT_MAX_BYTES) return [json, false];
  return [JSON.stringify({ truncated: true }), true];
}

/** Tulis satu entri audit data. Tidak pernah throw. */
export async function logDataAudit(entry: DataAuditEntry): Promise<void> {
  const [beforeJson, beforeTruncated] = capPayload(entry.before ?? null);
  const [afterJson, afterTruncated] = capPayload(entry.after ?? null);
  const filter =
    entry.filter && entry.filter.length > DATA_AUDIT_MAX_FILTER_CHARS
      ? entry.filter.slice(0, DATA_AUDIT_MAX_FILTER_CHARS)
      : entry.filter ?? null;
  try {
    await pool.query(
      `INSERT INTO forge.data_audit_log
         (project_ref, table_name, action, actor_type, actor_id, actor_email,
          row_id, before, after, row_count, filter, truncated)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        entry.projectRef,
        entry.table,
        entry.action,
        entry.actor.type,
        entry.actor.id,
        entry.actor.email,
        entry.rowId ?? null,
        beforeJson,
        afterJson,
        entry.rowCount ?? null,
        filter,
        beforeTruncated || afterTruncated,
      ],
    );
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[data-audit] failed to write data audit log:", (err as Error).message);
  }
}

export function registerDataAuditRoutes(app: FastifyInstance): void {
  // GET /api/v1/:ref/data-audit (console, paginated) — audit trail
  // perubahan data end-user untuk satu proyek. Hanya pemilik proyek /
  // anggota org-nya (requireConsoleProject: non-member -> 404, tanpa
  // token -> 401, viewer org boleh baca karena ini GET).
  // Filter: ?table= &action=read|insert|update|delete|rpc &actor_type=
  // &actor=<id atau email, cocok persis> &row_id=. Urutan terbaru dulu.
  // Untuk action=rpc, table_name adalah nama fungsi RPC-nya.
  app.get("/api/v1/:ref/data-audit", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const q = req.query as Record<string, string | undefined>;
    const limitRaw = Number(q.limit ?? 50);
    const offsetRaw = Number(q.offset ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 0), 100) : 50;
    const offset = Number.isFinite(offsetRaw) ? Math.max(offsetRaw, 0) : 0;
    const where: string[] = [];
    const params: unknown[] = [ref];
    where.push(`project_ref = $1`);
    if (typeof q.table === "string" && q.table) {
      if (!isValidIdent(q.table)) throw badRequest("invalid table filter");
      params.push(q.table);
      where.push(`table_name = $${params.length}`);
    }
    if (typeof q.action === "string" && q.action) {
      if (!["read", "insert", "update", "delete", "rpc"].includes(q.action))
        throw badRequest(`invalid action filter: ${q.action}`);
      params.push(q.action);
      where.push(`action = $${params.length}`);
    }
    if (typeof q.actor_type === "string" && q.actor_type) {
      if (!["anon", "authenticated", "service", "console"].includes(q.actor_type))
        throw badRequest(`invalid actor_type filter: ${q.actor_type}`);
      params.push(q.actor_type);
      where.push(`actor_type = $${params.length}`);
    }
    if (typeof q.actor === "string" && q.actor) {
      params.push(q.actor);
      where.push(`(actor_id = $${params.length} OR actor_email = $${params.length})`);
    }
    if (typeof q.row_id === "string" && q.row_id) {
      params.push(q.row_id);
      where.push(`row_id = $${params.length}`);
    }
    const whereSql = `WHERE ${where.join(" AND ")}`;
    const countRes = await pool.query(
      `SELECT count(*)::int AS c FROM forge.data_audit_log ${whereSql}`,
      params,
    );
    const { rows } = await pool.query(
      `SELECT id, project_ref, table_name, action, actor_type, actor_id,
              actor_email, row_id, before, after, row_count, filter,
              truncated, created_at
         FROM forge.data_audit_log ${whereSql}
        ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { data: rows, count: countRes.rows[0].c, limit, offset };
  });
}
