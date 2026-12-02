import type { FastifyInstance } from "fastify";
import * as jwt from "jsonwebtoken";
import { pool } from "../db";
import { requireConsoleUser, requireConsoleProject, requireProjectAccess, getProjectByRef, type ProjectRole } from "../auth";
import {
  badRequest,
  notFound,
  conflict,
  isValidIdent,
  qi,
  validateColumns,
  validateValue,
  appendQueryFilters,
  ColumnDef,
  ApiError,
  dbError,
} from "../util";
import { broadcast } from "../realtime";
import { checkPolicy, policyFilterWhere } from "./policies";
import {
  fireWebhooks,
  checkColumnWrite,
  deniedReadColumns,
  stripDeniedColumns,
  pgTypeFor,
} from "./dbExtras";
import { logAudit } from "./audit";
import { logDataAudit, actorFromProjectAccess } from "../dataAudit";

const FK_ON_DELETE_SQL: Record<string, string> = {
  cascade: "CASCADE",
  "set null": "SET NULL",
  restrict: "RESTRICT",
};

export async function getTableDef(ref: string, table: string): Promise<ColumnDef[]> {
  const { rows } = await pool.query(
    "SELECT columns FROM forge.project_tables WHERE project_ref = $1 AND table_name = $2",
    [ref, table],
  );
  if (rows.length === 0) throw notFound(`table not found: ${table}`);
  return rows[0].columns as ColumnDef[];
}

export function projectSchema(ref: string): string {
  return `p_${ref}`;
}

function schema(ref: string): string {
  return projectSchema(ref);
}

/**
 * Normalisasi satu baris untuk respons REST / audit: kolom `date`
 * dikembalikan sebagai "YYYY-MM-DD". node-postgres mem-parse Postgres
 * `date` menjadi objek Date (yang bila di-JSON-kan jadi ISO datetime
 * lengkap "2026-12-02T00:00:00.000Z"); bigint/numeric sudah string
 * dari driver dan dibiarkan apa adanya (lihat validateValue).
 * Kolom lain tidak disentuh (timestamptz `created_at` tetap ISO).
 */
export function serializeRow(row: Record<string, unknown>, cols: ColumnDef[]): Record<string, unknown> {
  let dateCols: string[] | null = null;
  for (const c of cols) {
    if (c.type === "date") (dateCols ??= []).push(c.name);
  }
  if (!dateCols) return row;
  const out = { ...row };
  for (const name of dateCols) {
    const v = out[name];
    if (v instanceof Date) out[name] = v.toISOString().slice(0, 10);
  }
  return out;
}

/** Baris yang sama, tapi dengan kolom yang tidak boleh dibaca actor
 * sudah dibuang (dipakai untuk payload audit before/after). Diekspor
 * supaya jalur batch (routes/batch.ts) memakai pola audit yang sama
 * persis dengan REST (Fase 4 item 5). */
export async function auditableRow(
  ref: string,
  table: string,
  role: ProjectRole,
  row: Record<string, unknown> | null,
  cols: ColumnDef[],
): Promise<Record<string, unknown> | null> {
  if (!row) return null;
  const denied = await deniedReadColumns(ref, table, role);
  const cleaned = stripDeniedColumns([row], denied)[0];
  return serializeRow(cleaned, cols);
}

/** Build the FOREIGN KEY clause for one column (validated by validateColumns). */
function fkClause(ref: string, table: string, c: ColumnDef): string {
  const r = c.references!;
  return (
    `CONSTRAINT ${qi(`fk_${table}_${c.name}`)} FOREIGN KEY (${qi(c.name)}) ` +
    `REFERENCES ${qi(schema(ref))}.${qi(r.table)} (${qi(r.column)}) ` +
    `ON DELETE ${FK_ON_DELETE_SQL[r.onDelete]}`
  );
}

/** Verify every `references` in `columns` points at a real table + column. */
async function validateReferences(
  ref: string,
  columns: ColumnDef[],
): Promise<void> {
  for (const c of columns) {
    if (!c.references) continue;
    const targetCols = await getTableDef(ref, c.references.table).catch(() => {
      throw badRequest(`references table not found: ${c.references!.table}`);
    });
    const ok =
      c.references.column === "id" ||
      c.references.column === "created_at" ||
      targetCols.some((tc) => tc.name === c.references!.column);
    if (!ok) {
      throw badRequest(
        `references column not found: ${c.references.table}.${c.references.column}`,
      );
    }
  }
}

/** Accept console JWT OR project api key for read-only meta routes.
 * A console JWT (has `sub`, no `project` claim — end-user JWTs carry
 * `project`) is enforced with project access; anything else falls
 * through to project auth (api key / end-user JWT). */
async function requireConsoleUserOrProject(req: Parameters<typeof requireProjectAccess>[0], ref: string) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) {
    const decoded = jwt.decode(auth.slice("Bearer ".length)) as {
      sub?: unknown;
      project?: unknown;
    } | null;
    if (decoded && decoded.sub && !decoded.project) {
      await requireConsoleProject(req, ref);
      return;
    }
  }
  await requireProjectAccess(req, ref);
}

export function registerTableRoutes(app: FastifyInstance): void {
  // POST /api/v1/:ref/tables (console) {name, columns:[{name,type,nullable,references?}]} -> {table}
  // A column may declare references: {table, column, onDelete} to create a
  // foreign key inside this project (cross-project FKs are not supported).
  app.post("/api/v1/:ref/tables", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isValidIdent(body.name)) throw badRequest("invalid table name (only [a-z0-9_])");
    const table = body.name as string;
    const columns = validateColumns(body.columns);
    await validateReferences(ref, columns);

    const colSql = columns
      .map((c) => `${qi(c.name)} ${pgTypeFor(c)}${c.nullable === false ? " NOT NULL" : ""}`)
      .join(", ");
    const fkSql = columns
      .filter((c) => c.references)
      .map((c) => fkClause(ref, table, c))
      .join(", ");
    const createSql =
      `CREATE TABLE ${qi(schema(ref))}.${qi(table)} (` +
      `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ` +
      `created_at timestamptz NOT NULL DEFAULT now()` +
      (colSql ? `, ${colSql}` : "") +
      (fkSql ? `, ${fkSql}` : "") +
      `)`;
    const triggerSql =
      `CREATE TRIGGER ${qi(`fb_notify_${table}`)} ` +
      `AFTER INSERT OR UPDATE OR DELETE ON ${qi(schema(ref))}.${qi(table)} ` +
      `FOR EACH ROW EXECUTE FUNCTION forge.notify_change()`;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        "SELECT 1 FROM forge.project_tables WHERE project_ref = $1 AND table_name = $2",
        [ref, table],
      );
      if (rows.length > 0) {
        await client.query("ROLLBACK");
        throw conflict(`table already exists: ${table}`);
      }
      await client.query(createSql);
      await client.query(triggerSql);
      await client.query(
        "INSERT INTO forge.project_tables (project_ref, table_name, columns) VALUES ($1,$2,$3)",
        [ref, table, JSON.stringify(columns)],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err instanceof ApiError) throw err;
      throw dbError(err);
    } finally {
      client.release();
    }
    await logAudit(user.email, "table.create", ref, { table, columns: columns.map((c) => c.name) });
    return reply.code(201).send({ table: { name: table, columns } });
  });

  // GET /api/v1/:ref/tables (console or api key) -> [{name, columns}]
  app.get("/api/v1/:ref/tables", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleUserOrProject(req, ref);
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      "SELECT table_name, columns FROM forge.project_tables WHERE project_ref = $1 ORDER BY created_at",
      [ref],
    );
    return rows.map((r) => ({ name: r.table_name, columns: r.columns }));
  });

  // DELETE /api/v1/:ref/tables/:table/schema (console) — drop the whole table.
  // (DELETE on the bare path is row deletion per the SPEC contract.)
  // Dropping a table also removes its row-level policies and its
  // table-scoped secrets, so nothing dangles after the drop.
  app.delete("/api/v1/:ref/tables/:table/schema", async (req, reply) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const { user } = await requireConsoleProject(req, ref);
    await getTableDef(ref, table);
    try {
      await pool.query(`DROP TABLE ${qi(schema(ref))}.${qi(table)}`);
    } catch (err) {
      throw dbError(err);
    }
    await pool.query(
      "DELETE FROM forge.project_tables WHERE project_ref = $1 AND table_name = $2",
      [ref, table],
    );
    await pool.query(
      "DELETE FROM forge.table_policies WHERE project_ref = $1 AND table_name = $2",
      [ref, table],
    );
    await pool.query(
      "DELETE FROM forge.project_secrets WHERE project_ref = $1 AND table_name = $2",
      [ref, table],
    );
    await logAudit(user.email, "table.drop", ref, { table });
    return reply.code(204).send();
  });

  // POST /api/v1/:ref/tables/:table/columns (console) — add a column.
  // Body: {name, type, nullable?, references?}. Metadata in
  // forge.project_tables is updated in the same transaction as the
  // ALTER TABLE, so the registry never disagrees with the real schema.
  app.post("/api/v1/:ref/tables/:table/columns", async (req, reply) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const { user } = await requireConsoleProject(req, ref);
    const existing = await getTableDef(ref, table);
    const body = (req.body || {}) as Record<string, unknown>;
    const columns = validateColumns([body]);
    const col = columns[0];
    if (existing.some((c) => c.name === col.name))
      throw conflict(`column already exists: ${col.name}`);
    if (col.references) await validateReferences(ref, [col]);
    // A foreign key cannot be declared inline in ADD COLUMN, so the
    // column is added first and the constraint in a second step, in the
    // same transaction.
    const addColSql =
      `ALTER TABLE ${qi(schema(ref))}.${qi(table)} ADD COLUMN ${qi(col.name)} ` +
      `${pgTypeFor(col)}${col.nullable === false ? " NOT NULL" : ""}`;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(addColSql);
      if (col.references) {
        await client.query(
          `ALTER TABLE ${qi(schema(ref))}.${qi(table)} ADD ${fkClause(ref, table, col)}`,
        );
      }
      const updated = [...existing, col];
      await client.query(
        "UPDATE forge.project_tables SET columns = $1 WHERE project_ref = $2 AND table_name = $3",
        [JSON.stringify(updated), ref, table],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err instanceof ApiError) throw err;
      throw dbError(err);
    } finally {
      client.release();
    }
    await logAudit(user.email, "table.column_add", ref, { table, column: col.name });
    return reply.code(201).send({ column: col });
  });

  // DELETE /api/v1/:ref/tables/:table/columns/:column (console) — drop a column.
  app.delete("/api/v1/:ref/tables/:table/columns/:column", async (req, reply) => {
    const { ref, table, column } = req.params as { ref: string; table: string; column: string };
    if (!isValidIdent(table) || !isValidIdent(column)) throw badRequest("invalid name");
    const { user } = await requireConsoleProject(req, ref);
    if (column === "id" || column === "created_at")
      throw badRequest(`column is reserved and cannot be dropped: ${column}`);
    const existing = await getTableDef(ref, table);
    if (!existing.some((c) => c.name === column)) throw notFound(`column not found: ${column}`);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `ALTER TABLE ${qi(schema(ref))}.${qi(table)} DROP COLUMN ${qi(column)}`,
      );
      const updated = existing.filter((c) => c.name !== column);
      await client.query(
        "UPDATE forge.project_tables SET columns = $1 WHERE project_ref = $2 AND table_name = $3",
        [JSON.stringify(updated), ref, table],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err instanceof ApiError) throw err;
      throw dbError(err);
    } finally {
      client.release();
    }
    await logAudit(user.email, "table.column_drop", ref, { table, column });
    return reply.code(204).send();
  });

  // ---- Auto REST CRUD ----

  // GET /api/v1/:ref/tables/:table?limit&offset&order&select&<col>=eq.<val>
  app.get("/api/v1/:ref/tables/:table", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    const auth = await requireProjectAccess(req, ref);
    const { role, user } = auth;
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const cols = await getTableDef(ref, table);
    const q = req.query as Record<string, string | string[] | undefined>;

    const limitRaw = Number(q.limit ?? 20);
    const offsetRaw = Number(q.offset ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 0), 1000) : 20;
    const offset = Number.isFinite(offsetRaw) ? Math.max(offsetRaw, 0) : 0;

    const colNames = new Set(cols.map((c) => c.name));
    colNames.add("id");
    colNames.add("created_at");

    // select=
    let selectSql = "*";
    let selectCols: string[] | null = null;
    if (typeof q.select === "string" && q.select.trim()) {
      const wanted = q.select.split(",").map((s) => s.trim()).filter(Boolean);
      for (const w of wanted) {
        if (!colNames.has(w)) throw badRequest(`unknown column in select: ${w}`);
      }
      selectCols = wanted;
      selectSql = wanted.map((w) => qi(w)).join(", ");
    }

    // order=col.asc|desc
    let orderSql = "";
    if (typeof q.order === "string" && q.order.trim()) {
      const m = q.order.match(/^([a-z0-9_]+)\.(asc|desc)$/);
      if (!m || !colNames.has(m[1])) throw badRequest(`invalid order: ${q.order}`);
      orderSql = `ORDER BY ${qi(m[1])} ${m[2].toUpperCase()}`;
    }

    // filters: every other query param is <col>=<op>.<val>, plus the
    // logic params or/and/not (see util.logicFilterSql). All values are
    // bound parameters — never interpolated.
    const params: unknown[] = [];
    const filterDefs = new Map<string, ColumnDef>(cols.map((c) => [c.name, c]));
    filterDefs.set("id", { name: "id", type: "uuid", nullable: false });
    filterDefs.set("created_at", { name: "created_at", type: "timestamp", nullable: false });
    const where = appendQueryFilters(q, filterDefs, params, ["embed", "on_conflict"]);
    // search=: server-side substring search across every column (ILIKE
    // on the text cast). % and _ in the term are escaped so they match
    // literally; combined with the per-column filters above via AND.
    if (typeof q.search === "string" && q.search.trim()) {
      const term = q.search
        .replace(/\\/g, "\\\\")
        .replace(/%/g, "\\%")
        .replace(/_/g, "\\_");
      params.push(`%${term}%`);
      const idx = params.length;
      const searchCols = [...colNames].map(
        (c) => `${qi(c)}::text ILIKE $${idx} ESCAPE '\\'`,
      );
      where.push(`(${searchCols.join(" OR ")})`);
    }
    // Row-level policy filter (anon/authenticated only; service bypasses).
    // The verified end-user identity is passed so `$auth.*` placeholders
    // in the policy resolve to this caller — never to a client value.
    const policyWhere = await policyFilterWhere(ref, table, role, "select", params, user);
    if (policyWhere) where.push(policyWhere);
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const tbl = `${qi(schema(ref))}.${qi(table)}`;

    // embed=<table>[,<table>...]: one-level relation embed through the
    // foreign key from this table to the named table. Each embedded row
    // is the referenced row as a nested object under the table name,
    // e.g. GET /books?embed=authors -> {data:[{..., authors:{...}}]}.
    // The embedded table's own row-level policy and column privileges
    // apply (service role bypasses both, as elsewhere).
    const embedSelects: string[] = [];
    const embedDenied = new Map<string, Set<string>>();
    if (typeof q.embed === "string" && q.embed.trim()) {
      const embedNames: string[] = [];
      for (const e of q.embed.split(",")) {
        const name = e.trim();
        if (!name) continue;
        if (!isValidIdent(name)) throw badRequest(`invalid embed table: ${name}`);
        if (!embedNames.includes(name)) embedNames.push(name);
      }
      for (const emb of embedNames) {
        await getTableDef(ref, emb).catch(() => {
          throw badRequest(`unknown embed table: ${emb}`);
        });
        const fkCols = cols.filter((c) => c.references && c.references.table === emb);
        if (fkCols.length === 0)
          throw badRequest(`no foreign key from ${table} to ${emb}`);
        if (fkCols.length > 1)
          throw badRequest(
            `ambiguous embed ${emb}: multiple foreign keys (${fkCols.map((c) => c.name).join(", ")})`,
          );
        const fk = fkCols[0];
        const refCol = fk.references!.column;
        const embPolicy = await policyFilterWhere(ref, emb, role, "select", params, user);
        const embWhere =
          `${qi("e")}.${qi(refCol)} = ${qi("t")}.${qi(fk.name)}` +
          (embPolicy ? ` AND ${embPolicy}` : "");
        embedSelects.push(
          `(SELECT to_jsonb(e) FROM ${qi(schema(ref))}.${qi(emb)} e WHERE ${embWhere}) AS ${qi(emb)}`,
        );
        embedDenied.set(emb, await deniedReadColumns(ref, emb, role));
      }
    }
    // With an embed the main table needs an alias (`t`) so the
    // correlated subquery can reference its foreign-key column.
    const rowsSelect =
      embedSelects.length === 0
        ? selectSql
        : `${selectCols === null ? "t.*" : selectCols.map((w) => `t.${qi(w)}`).join(", ")}, ${embedSelects.join(", ")}`;
    const rowsFrom = embedSelects.length === 0 ? tbl : `${tbl} t`;

    // Safety net: any remaining invalid literal (e.g. LIKE on a uuid
    // column) is a client error (400 via dbError), never a 500.
    let countRes: { rows: { c: number }[] };
    let rowsRes: { rows: Record<string, unknown>[] };
    try {
      countRes = await pool.query(`SELECT count(*)::int AS c FROM ${tbl} ${whereSql}`, params);
      rowsRes = await pool.query(
        `SELECT ${rowsSelect} FROM ${rowsFrom} ${whereSql} ${orderSql} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      );
    } catch (err) {
      throw dbError(err);
    }
    // Column privileges: a role denied read on a column gets results
    // without that column (service role bypasses).
    const denied = await deniedReadColumns(ref, table, role);
    let data = stripDeniedColumns(rowsRes.rows, denied);
    if (embedDenied.size > 0) {
      data = data.map((row) => {
        const out = { ...row };
        for (const [emb, deniedSet] of embedDenied) {
          const v = out[emb];
          if (v && typeof v === "object" && !Array.isArray(v)) {
            const cleaned: Record<string, unknown> = {};
            for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
              if (!deniedSet.has(k)) cleaned[k] = val;
            }
            out[emb] = cleaned;
          }
        }
        return out;
      });
    }
    // Fase 3 item 18: kolom `date` dinormalisasi ke YYYY-MM-DD, dan
    // baca end-user dicatat ringkas di audit trail (jumlah baris +
    // filter, tanpa isi baris). Audit best-effort dan di-await supaya
    // pembaca audit langsung melihat entri ini setelah respons.
    data = data.map((row) => serializeRow(row, cols));
    await logDataAudit({
      projectRef: ref,
      table,
      action: "read",
      actor: actorFromProjectAccess(req, auth),
      rowCount: countRes.rows[0].c,
      filter: req.url.split("?")[1] ?? null,
    });
    return { data, count: countRes.rows[0].c };
  });

  // POST /api/v1/:ref/tables/:table (api key) -> row
  app.post("/api/v1/:ref/tables/:table", async (req, reply) => {
    const { ref, table } = req.params as { ref: string; table: string };
    const auth = await requireProjectAccess(req, ref);
    const { role, user } = auth;
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const cols = await getTableDef(ref, table);
    const body = (req.body || {}) as Record<string, unknown>;
    await checkPolicy(ref, table, role, "insert", body, user);
    await checkColumnWrite(ref, table, role, Object.keys(body));
    const byName = new Map(cols.map((c) => [c.name, c]));
    // `id` is implicit on every table but may be supplied explicitly
    // (validated as uuid) — upsert by id depends on it.
    byName.set("id", { name: "id", type: "uuid", nullable: false });
    const names: string[] = [];
    const values: unknown[] = [];
    for (const [key, val] of Object.entries(body)) {
      const col = byName.get(key);
      if (!col) throw badRequest(`unknown column: ${key}`);
      names.push(key);
      values.push(validateValue(col, val));
    }
    for (const col of cols) {
      if (col.nullable === false && !(col.name in body))
        throw badRequest(`column ${col.name} is required`);
    }
    // Upsert: POST ?on_conflict=<col>[,<col>...] inserts, or updates
    // the conflicting row when the key already exists (PostgREST
    // `resolution=merge-duplicates` semantics, key named explicitly).
    // The conflict target must be a real unique constraint / primary
    // key, and the body must carry at least one non-key column to
    // update. 201 when a row was inserted, 200 when one was updated.
    const onConflictRaw = (req.query as Record<string, string | undefined>).on_conflict;
    let conflictCols: string[] | null = null;
    if (typeof onConflictRaw === "string" && onConflictRaw.trim()) {
      conflictCols = onConflictRaw.split(",").map((s) => s.trim()).filter(Boolean);
      if (conflictCols.length === 0) throw badRequest("on_conflict must name at least one column");
      const known = new Set([...cols.map((c) => c.name), "id"]);
      for (const c of conflictCols) {
        if (!isValidIdent(c) || !known.has(c))
          throw badRequest(`unknown on_conflict column: ${c}`);
      }
      if (new Set(conflictCols).size !== conflictCols.length)
        throw badRequest("duplicate column in on_conflict");
      if (!(await hasUniqueConstraint(ref, table, conflictCols)))
        throw badRequest(
          `on_conflict columns (${conflictCols.join(", ")}) are not a unique constraint on ${table} — add a unique index first`,
        );
      const updatable = names.filter((n) => !conflictCols!.includes(n));
      if (updatable.length === 0)
        throw badRequest("upsert needs at least one non-conflict column to update");
    }
    const placeholders = values.map((_, i) => `$${i + 1}`).join(", ");
    // Fase 3 item 18: untuk upsert yang meng-update baris lama, ambil
    // dulu baris lamanya supaya audit trail mencatat before yang benar
    // (INSERT ... ON CONFLICT hanya mengembalikan baris baru).
    // Bila kunci konflik tidak ada di body, tidak ada baris lama yang
    // mungkin cocok — lewati lookup.
    let upsertOld: Record<string, unknown> | null = null;
    if (conflictCols) {
      const conds: string[] = [];
      const cparams: unknown[] = [];
      let allKeysPresent = true;
      for (const cc of conflictCols) {
        const idx = names.indexOf(cc);
        if (idx === -1) {
          allKeysPresent = false;
          break;
        }
        cparams.push(values[idx]);
        conds.push(`${qi(cc)} = $${cparams.length}`);
      }
      if (allKeysPresent) {
        const old = await pool.query(
          `SELECT * FROM ${qi(schema(ref))}.${qi(table)} WHERE ${conds.join(" AND ")}`,
          cparams,
        );
        upsertOld = old.rows[0] ?? null;
      }
    }
    let sql: string;
    if (conflictCols) {
      const updatable = names.filter((n) => !conflictCols!.includes(n));
      sql =
        `INSERT INTO ${qi(schema(ref))}.${qi(table)} (${names.map(qi).join(", ")}) ` +
        `VALUES (${placeholders}) ` +
        `ON CONFLICT (${conflictCols.map(qi).join(", ")}) DO UPDATE SET ` +
        updatable.map((c) => `${qi(c)} = EXCLUDED.${qi(c)}`).join(", ") +
        ` RETURNING *, (xmax = 0) AS _fb_inserted`;
    } else {
      sql =
        names.length > 0
          ? `INSERT INTO ${qi(schema(ref))}.${qi(table)} (${names.map(qi).join(", ")}) VALUES (${placeholders}) RETURNING *`
          : `INSERT INTO ${qi(schema(ref))}.${qi(table)} DEFAULT VALUES RETURNING *`;
    }
    let rows: Record<string, unknown>[];
    try {
      rows = (await pool.query(sql, values)).rows;
    } catch (err) {
      throw dbError(err);
    }
    const row = rows[0];
    // Fase 3 item 18: kolom `date` dinormalisasi ke YYYY-MM-DD di
    // respons, dan tulis end-user dicatat di audit trail (before/after).
    const outRow = serializeRow(row, cols);
    if (conflictCols) {
      const inserted = (row as Record<string, unknown>)._fb_inserted === true;
      delete (row as Record<string, unknown>)._fb_inserted;
      delete (outRow as Record<string, unknown>)._fb_inserted;
      // An upsert that updated an existing row must also pass the
      // update policy (service role bypasses, as elsewhere).
      if (!inserted) await checkPolicy(ref, table, role, "update", row, user);
      const event = inserted ? "INSERT" : "UPDATE";
      broadcast({ project: ref, table, event, row });
      void fireWebhooks(ref, table, event, row, null);
      await logDataAudit({
        projectRef: ref,
        table,
        action: inserted ? "insert" : "update",
        actor: actorFromProjectAccess(req, auth),
        rowId: String(row.id),
        before: inserted ? null : await auditableRow(ref, table, role, upsertOld, cols),
        after: await auditableRow(ref, table, role, outRow, cols),
      });
      return reply.code(inserted ? 201 : 200).send(outRow);
    }
    broadcast({ project: ref, table, event: "INSERT", row }); // fallback emit
    void fireWebhooks(ref, table, "INSERT", row, null);
    await logDataAudit({
      projectRef: ref,
      table,
      action: "insert",
      actor: actorFromProjectAccess(req, auth),
      rowId: String(row.id),
      before: null,
      after: await auditableRow(ref, table, role, outRow, cols),
    });
    return reply.code(201).send(outRow);
  });

  // PATCH /api/v1/:ref/tables/:table?id=eq.<id> (api key) -> updated rows
  app.patch("/api/v1/:ref/tables/:table", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    const auth = await requireProjectAccess(req, ref);
    const { role, user } = auth;
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const cols = await getTableDef(ref, table);
    const body = (req.body || {}) as Record<string, unknown>;
    const byName = new Map(cols.map((c) => [c.name, c]));
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, val] of Object.entries(body)) {
      const col = byName.get(key);
      if (!col) throw badRequest(`unknown column: ${key}`);
      params.push(validateValue(col, val));
      sets.push(`${qi(key)} = $${params.length}`);
    }
    if (sets.length === 0) throw badRequest("no fields to update");
    await checkColumnWrite(ref, table, role, Object.keys(body));
    const where = buildWhere(req.query as Record<string, string | undefined>, cols, params);
    // Row-level policy: every row about to be updated must pass the filter.
    // Build the WHERE clause a second time with a fresh params array for
    // this SELECT — the UPDATE's placeholders count the SET values first,
    // and Postgres rejects parameters the SELECT does not reference.
    const checkParams: unknown[] = [];
    const checkWhere = buildWhere(req.query as Record<string, string | undefined>, cols, checkParams);
    const target = await pool.query(
      `SELECT * FROM ${qi(schema(ref))}.${qi(table)} ${checkWhere.sql}`,
      checkWhere.params,
    );
    for (const row of target.rows) await checkPolicy(ref, table, role, "update", row, user);
    const oldById = new Map(target.rows.map((r) => [String(r.id), r]));
    const sql = `UPDATE ${qi(schema(ref))}.${qi(table)} SET ${sets.join(", ")} ${where.sql} RETURNING *`;
    let rows: Record<string, unknown>[];
    try {
      rows = (await pool.query(sql, where.params)).rows;
    } catch (err) {
      throw dbError(err);
    }
    for (const row of rows) {
      broadcast({
        project: ref,
        table,
        event: "UPDATE",
        row,
        old_row: oldById.get(String(row.id)) ?? null,
      });
      void fireWebhooks(ref, table, "UPDATE", row, oldById.get(String(row.id)) ?? null);
      // Fase 3 item 18: update end-user dicatat per baris dengan
      // before/after (kolom date dinormalisasi, kolom terlarang dibuang).
      await logDataAudit({
        projectRef: ref,
        table,
        action: "update",
        actor: actorFromProjectAccess(req, auth),
        rowId: String(row.id),
        before: await auditableRow(ref, table, role, oldById.get(String(row.id)) ?? null, cols),
        after: await auditableRow(ref, table, role, serializeRow(row, cols), cols),
      });
    }
    return rows.map((row) => serializeRow(row, cols));
  });

  // DELETE /api/v1/:ref/tables/:table?id=eq.<id> (api key)
  app.delete("/api/v1/:ref/tables/:table", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    const auth = await requireProjectAccess(req, ref);
    const { role, user } = auth;
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const cols = await getTableDef(ref, table);
    const params: unknown[] = [];
    const where = buildWhere(req.query as Record<string, string | undefined>, cols, params);
    if (!where.sql) throw badRequest("DELETE requires a filter, e.g. ?id=eq.<id>");
    // Row-level policy: every row about to be deleted must pass the filter.
    const target = await pool.query(
      `SELECT * FROM ${qi(schema(ref))}.${qi(table)} ${where.sql}`,
      where.params,
    );
    for (const row of target.rows) await checkPolicy(ref, table, role, "delete", row, user);
    const sql = `DELETE FROM ${qi(schema(ref))}.${qi(table)} ${where.sql} RETURNING *`;
    let rows: Record<string, unknown>[];
    try {
      rows = (await pool.query(sql, where.params)).rows;
    } catch (err) {
      throw dbError(err);
    }
    for (const row of rows) {
      broadcast({ project: ref, table, event: "DELETE", row: null, old_row: row });
      void fireWebhooks(ref, table, "DELETE", null, row);
      // Fase 3 item 18: delete end-user dicatat per baris dengan
      // before = baris yang dihapus.
      await logDataAudit({
        projectRef: ref,
        table,
        action: "delete",
        actor: actorFromProjectAccess(req, auth),
        rowId: String(row.id),
        before: await auditableRow(ref, table, role, serializeRow(row, cols), cols),
        after: null,
      });
    }
    return { deleted: rows.length };
  });
}

export function buildWhere(
  q: Record<string, string | string[] | undefined>,
  cols: ColumnDef[],
  params: unknown[],
): { sql: string; params: unknown[] } {
  const colNames = new Set(cols.map((c) => c.name));
  colNames.add("id");
  colNames.add("created_at");
  const filterDefs = new Map<string, ColumnDef>(cols.map((c) => [c.name, c]));
  filterDefs.set("id", { name: "id", type: "uuid", nullable: false });
  filterDefs.set("created_at", { name: "created_at", type: "timestamp", nullable: false });
  const where = appendQueryFilters(q, filterDefs, params, ["embed", "on_conflict"]);
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

/** True when the project table has a unique index (or primary key)
 * covering exactly `columns` (order-insensitive) — the precondition
 * for an upsert ON CONFLICT target. */
async function hasUniqueConstraint(
  ref: string,
  table: string,
  columns: string[],
): Promise<boolean> {
  const { rows } = await pool.query(
    // string_agg (not array_agg): node-postgres returns array_agg(name)
    // as the unparsed string "{id}", while string_agg gives plain text.
    // Column names are [a-z0-9_]+, so a comma split is safe.
    `SELECT string_agg(a.attname, ',' ORDER BY k.ord) AS cols
       FROM pg_index ix
       JOIN pg_class c ON c.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
      WHERE n.nspname = $1 AND c.relname = $2 AND ix.indisunique
      GROUP BY ix.indexrelid`,
    [projectSchema(ref), table],
  );
  const wanted = [...columns].sort();
  return rows.some((r) => {
    const got = String(r.cols).split(",").sort();
    return got.length === wanted.length && got.every((v, i) => v === wanted[i]);
  });
}
