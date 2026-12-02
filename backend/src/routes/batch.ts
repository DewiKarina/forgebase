import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireProjectAccess, getProjectByRef } from "../auth";
import {
  badRequest,
  isValidIdent,
  qi,
  validateValue,
  dbError,
  ApiError,
} from "../util";
import { broadcast } from "../realtime";
import { checkPolicy } from "./policies";
import { fireWebhooks, checkColumnWrite } from "./dbExtras";
import { getTableDef, projectSchema, buildWhere, auditableRow, serializeRow } from "./tables";
import {
  logDataAudit,
  actorFromProjectAccess,
  type DataAuditEntry,
} from "../dataAudit";

/**
 * POST /api/v1/:ref/batch — run multiple inserts/updates/deletes in ONE
 * Postgres transaction (all or nothing). This is what multi-step flows
 * such as a coin grant (insert transaction row + update wallet balance)
 * need instead of two separate REST calls, where the second call failing
 * would leave the data inconsistent.
 *
 * Body: { operations: [{ method, table, row?, data?, filter? }] }
 *   insert: { method: "insert", table, row: {...} } -> the inserted row
 *   update: { method: "update", table, filter: {col: "eq.val"}, data: {...} } -> updated rows
 *   delete: { method: "delete", table, filter: {col: "eq.val"} } -> { deleted: n }
 * At most 50 operations per request. Row-level policies are enforced per
 * operation with the caller's role (anon / authenticated / service).
 *
 * Fase 4 item 5 — audit trail: setiap baris yang berubah dicatat di
 * forge.data_audit_log dengan pola yang SAMA seperti jalur REST
 * (routes/tables.ts): satu baris audit per baris yang berubah, dengan
 * before/after (pre-SELECT untuk before pada update/delete, kolom yang
 * tidak boleh dibaca actor dibuang, kolom date dinormalisasi — lewat
 * auditableRow/serializeRow yang sama). Entri dikumpulkan selama
 * transaksi dan baru ditulis SETELAH COMMIT berhasil, supaya batch yang
 * di-rollback tidak meninggalkan jejak audit; audit tetap best-effort
 * (logDataAudit tidak pernah throw).
 */
const MAX_OPERATIONS = 50;

type OpResult =
  | Record<string, unknown>
  | Record<string, unknown>[]
  | { deleted: number };

export function registerBatchRoutes(app: FastifyInstance): void {
  app.post("/api/v1/:ref/batch", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const auth = await requireProjectAccess(req, ref);
    const { role } = auth;
    await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const operations = body.operations as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(operations) || operations.length === 0)
      throw badRequest("operations must be a non-empty array");
    if (operations.length > MAX_OPERATIONS)
      throw badRequest(`at most ${MAX_OPERATIONS} operations per batch`);

    const client = await pool.connect();
    const results: OpResult[] = [];
    const events: Array<{ project: string; table: string; event: string; row: Record<string, unknown> | null; old_row?: Record<string, unknown> }> = [];
    // Fase 4 item 5: entri audit dikumpulkan selama transaksi, ditulis
    // setelah COMMIT (lihat bawah) supaya rollback tidak meninggalkan audit.
    const auditEntries: DataAuditEntry[] = [];
    const auditActor = actorFromProjectAccess(req, auth);
    try {
      await client.query("BEGIN");
      for (const op of operations) {
        const method = op.method as string;
        const table = op.table as string;
        if (!isValidIdent(table)) throw badRequest(`invalid table name: ${String(table)}`);
        const cols = await getTableDef(ref, table);
        const byName = new Map(cols.map((c) => [c.name, c]));

        if (method === "insert") {
          const row = op.row as Record<string, unknown> | undefined;
          if (!row || typeof row !== "object") throw badRequest("insert requires a row object");
          const names: string[] = [];
          const values: unknown[] = [];
          for (const [key, val] of Object.entries(row)) {
            const col = byName.get(key);
            if (!col) throw badRequest(`unknown column: ${key}`);
            names.push(key);
            values.push(validateValue(col, val));
          }
          for (const col of cols) {
            if (col.nullable === false && !(col.name in row))
              throw badRequest(`column ${col.name} is required`);
          }
          const candidate = Object.fromEntries(
            names.map((n, i) => [n, values[i]]),
          );
          await checkPolicy(ref, table, role, "insert", candidate);
          await checkColumnWrite(ref, table, role, names);
          const placeholders = values.map((_, i) => `$${i + 1}`).join(", ");
          const sql =
            names.length > 0
              ? `INSERT INTO ${qi(projectSchema(ref))}.${qi(table)} (${names.map(qi).join(", ")}) VALUES (${placeholders}) RETURNING *`
              : `INSERT INTO ${qi(projectSchema(ref))}.${qi(table)} DEFAULT VALUES RETURNING *`;
          const { rows } = await client.query(sql, values);
          results.push(rows[0]);
          events.push({ project: ref, table, event: "INSERT", row: rows[0] });
          auditEntries.push({
            projectRef: ref,
            table,
            action: "insert",
            actor: auditActor,
            rowId: String(rows[0].id),
            before: null,
            after: await auditableRow(ref, table, role, serializeRow(rows[0], cols), cols),
          });
        } else if (method === "update") {
          const data = op.data as Record<string, unknown> | undefined;
          if (!data || typeof data !== "object" || Object.keys(data).length === 0)
            throw badRequest("update requires a non-empty data object");
          const filter = toFilter(op.filter);
          const sets: string[] = [];
          const params: unknown[] = [];
          for (const [key, val] of Object.entries(data)) {
            const col = byName.get(key);
            if (!col) throw badRequest(`unknown column: ${key}`);
            params.push(validateValue(col, val));
            sets.push(`${qi(key)} = $${params.length}`);
          }
          const where = buildWhere(filter, cols, params);
          const checkParams: unknown[] = [];
          const checkWhere = buildWhere(filter, cols, checkParams);
          const target = await client.query(
            `SELECT * FROM ${qi(projectSchema(ref))}.${qi(table)} ${checkWhere.sql}`,
            checkWhere.params,
          );
          for (const row of target.rows) await checkPolicy(ref, table, role, "update", row);
          await checkColumnWrite(ref, table, role, Object.keys(data));
          const oldById = new Map(target.rows.map((r) => [String(r.id), r]));
          const sql = `UPDATE ${qi(projectSchema(ref))}.${qi(table)} SET ${sets.join(", ")} ${where.sql} RETURNING *`;
          const { rows } = await client.query(sql, where.params);
          results.push(rows);
          for (const row of rows) {
            events.push({ project: ref, table, event: "UPDATE", row, old_row: oldById.get(String(row.id)) });
            auditEntries.push({
              projectRef: ref,
              table,
              action: "update",
              actor: auditActor,
              rowId: String(row.id),
              before: await auditableRow(ref, table, role, oldById.get(String(row.id)) ?? null, cols),
              after: await auditableRow(ref, table, role, serializeRow(row, cols), cols),
            });
          }
        } else if (method === "delete") {
          const filter = toFilter(op.filter);
          const params: unknown[] = [];
          const where = buildWhere(filter, cols, params);
          if (!where.sql) throw badRequest("delete requires a filter, e.g. {id: \"eq.<id>\"}");
          const target = await client.query(
            `SELECT * FROM ${qi(projectSchema(ref))}.${qi(table)} ${where.sql}`,
            where.params,
          );
          for (const row of target.rows) await checkPolicy(ref, table, role, "delete", row);
          const sql = `DELETE FROM ${qi(projectSchema(ref))}.${qi(table)} ${where.sql} RETURNING *`;
          const { rows } = await client.query(sql, where.params);
          results.push({ deleted: rows.length });
          for (const row of rows) {
            events.push({ project: ref, table, event: "DELETE", row: null, old_row: row });
            auditEntries.push({
              projectRef: ref,
              table,
              action: "delete",
              actor: auditActor,
              rowId: String(row.id),
              before: await auditableRow(ref, table, role, serializeRow(row, cols), cols),
              after: null,
            });
          }
        } else {
          throw badRequest(`unknown method: ${String(method)} (insert, update, delete)`);
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err instanceof ApiError) throw err;
      throw dbError(err);
    } finally {
      client.release();
    }
    // Only broadcast/fire webhooks after the commit succeeded.
    // Fase 4 item 5: audit juga baru ditulis setelah COMMIT — batch yang
    // di-rollback (satu operasi gagal) tidak meninggalkan jejak audit.
    // Di-await supaya pembaca audit langsung melihat entrinya setelah
    // respons; logDataAudit best-effort dan tidak pernah throw.
    for (const entry of auditEntries) await logDataAudit(entry);
    for (const e of events) broadcast(e);
    for (const e of events) {
      void fireWebhooks(
        e.project,
        e.table,
        e.event as "INSERT" | "UPDATE" | "DELETE",
        e.row,
        e.old_row ?? null,
      );
    }
    return reply.send({ results });
  });
}

function toFilter(raw: unknown): Record<string, string | string[] | undefined> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw badRequest("filter must be an object, e.g. {id: \"eq.<id>\"}");
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") throw badRequest(`filter value for ${k} must be a string`);
    out[k] = v;
  }
  return out;
}
