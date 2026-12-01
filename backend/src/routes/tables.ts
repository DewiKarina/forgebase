import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireAdmin, requireProjectAccess, getProjectByRef } from "../auth";
import {
  badRequest,
  notFound,
  conflict,
  isValidIdent,
  qi,
  validateColumns,
  validateValue,
  parseFilter,
  OP_SQL,
  ColumnDef,
  ApiError,
} from "../util";
import { broadcast } from "../realtime";

const PG_TYPE: Record<string, string> = {
  text: "text",
  integer: "integer",
  real: "double precision",
  boolean: "boolean",
  timestamp: "timestamptz",
  jsonb: "jsonb",
  uuid: "uuid",
};

async function getTableDef(ref: string, table: string): Promise<ColumnDef[]> {
  const { rows } = await pool.query(
    "SELECT columns FROM forge.project_tables WHERE project_ref = $1 AND table_name = $2",
    [ref, table],
  );
  if (rows.length === 0) throw notFound(`table not found: ${table}`);
  return rows[0].columns as ColumnDef[];
}

function schema(ref: string): string {
  return `p_${ref}`;
}

/** Accept admin JWT OR project api key for read-only meta routes. */
async function requireAdminOrProject(req: Parameters<typeof requireProjectAccess>[0], ref: string) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) {
    try {
      requireAdmin(req);
      return;
    } catch {
      // fall through to project auth
    }
  }
  await requireProjectAccess(req, ref);
}

export function registerTableRoutes(app: FastifyInstance): void {
  // POST /api/v1/:ref/tables (admin) {name, columns:[{name,type,nullable}]} -> {table}
  app.post("/api/v1/:ref/tables", async (req, reply) => {
    requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isValidIdent(body.name)) throw badRequest("invalid table name (only [a-z0-9_])");
    const table = body.name as string;
    const columns = validateColumns(body.columns);

    const colSql = columns
      .map((c) => `${qi(c.name)} ${PG_TYPE[c.type]}${c.nullable === false ? " NOT NULL" : ""}`)
      .join(", ");
    const createSql =
      `CREATE TABLE ${qi(schema(ref))}.${qi(table)} (` +
      `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ` +
      `created_at timestamptz NOT NULL DEFAULT now()` +
      (colSql ? `, ${colSql}` : "") +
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
      throw badRequest(`could not create table: ${(err as Error).message}`);
    } finally {
      client.release();
    }
    return reply.code(201).send({ table: { name: table, columns } });
  });

  // GET /api/v1/:ref/tables (admin or api key) -> [{name, columns}]
  app.get("/api/v1/:ref/tables", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireAdminOrProject(req, ref);
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      "SELECT table_name, columns FROM forge.project_tables WHERE project_ref = $1 ORDER BY created_at",
      [ref],
    );
    return rows.map((r) => ({ name: r.table_name, columns: r.columns }));
  });

  // DELETE /api/v1/:ref/tables/:table/schema (admin) — drop the whole table.
  // (DELETE on the bare path is row deletion per the SPEC contract.)
  app.delete("/api/v1/:ref/tables/:table/schema", async (req, reply) => {
    requireAdmin(req);
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    await getTableDef(ref, table);
    await pool.query(`DROP TABLE ${qi(schema(ref))}.${qi(table)}`);
    await pool.query(
      "DELETE FROM forge.project_tables WHERE project_ref = $1 AND table_name = $2",
      [ref, table],
    );
    return reply.code(204).send();
  });

  // ---- Auto REST CRUD ----

  // GET /api/v1/:ref/tables/:table?limit&offset&order&select&<col>=eq.<val>
  app.get("/api/v1/:ref/tables/:table", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    await requireProjectAccess(req, ref);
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
    if (typeof q.select === "string" && q.select.trim()) {
      const wanted = q.select.split(",").map((s) => s.trim()).filter(Boolean);
      for (const w of wanted) {
        if (!colNames.has(w)) throw badRequest(`unknown column in select: ${w}`);
      }
      selectSql = wanted.map((w) => qi(w)).join(", ");
    }

    // order=col.asc|desc
    let orderSql = "";
    if (typeof q.order === "string" && q.order.trim()) {
      const m = q.order.match(/^([a-z0-9_]+)\.(asc|desc)$/);
      if (!m || !colNames.has(m[1])) throw badRequest(`invalid order: ${q.order}`);
      orderSql = `ORDER BY ${qi(m[1])} ${m[2].toUpperCase()}`;
    }

    // filters: every other query param is <col>=eq.<val>
    const where: string[] = [];
    const params: unknown[] = [];
    for (const [key, raw] of Object.entries(q)) {
      if (["limit", "offset", "order", "select"].includes(key)) continue;
      if (!colNames.has(key)) throw badRequest(`unknown filter column: ${key}`);
      if (typeof raw !== "string") throw badRequest(`invalid filter for ${key}`);
      const { op, value } = parseFilter(raw);
      params.push(value);
      where.push(`${qi(key)} ${OP_SQL[op]} $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const tbl = `${qi(schema(ref))}.${qi(table)}`;

    const countRes = await pool.query(`SELECT count(*)::int AS c FROM ${tbl} ${whereSql}`, params);
    const rowsRes = await pool.query(
      `SELECT ${selectSql} FROM ${tbl} ${whereSql} ${orderSql} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { data: rowsRes.rows, count: countRes.rows[0].c };
  });

  // POST /api/v1/:ref/tables/:table (api key) -> row
  app.post("/api/v1/:ref/tables/:table", async (req, reply) => {
    const { ref, table } = req.params as { ref: string; table: string };
    await requireProjectAccess(req, ref);
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const cols = await getTableDef(ref, table);
    const body = (req.body || {}) as Record<string, unknown>;
    const byName = new Map(cols.map((c) => [c.name, c]));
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
    const placeholders = values.map((_, i) => `$${i + 1}`).join(", ");
    const sql =
      names.length > 0
        ? `INSERT INTO ${qi(schema(ref))}.${qi(table)} (${names.map(qi).join(", ")}) VALUES (${placeholders}) RETURNING *`
        : `INSERT INTO ${qi(schema(ref))}.${qi(table)} DEFAULT VALUES RETURNING *`;
    const { rows } = await pool.query(sql, values);
    const row = rows[0];
    broadcast({ project: ref, table, event: "INSERT", row }); // fallback emit
    return reply.code(201).send(row);
  });

  // PATCH /api/v1/:ref/tables/:table?id=eq.<id> (api key) -> updated rows
  app.patch("/api/v1/:ref/tables/:table", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    await requireProjectAccess(req, ref);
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
    const where = buildWhere(req.query as Record<string, string | undefined>, cols, params);
    const sql = `UPDATE ${qi(schema(ref))}.${qi(table)} SET ${sets.join(", ")} ${where.sql} RETURNING *`;
    const { rows } = await pool.query(sql, where.params);
    for (const row of rows) broadcast({ project: ref, table, event: "UPDATE", row });
    return rows;
  });

  // DELETE /api/v1/:ref/tables/:table?id=eq.<id> (api key)
  app.delete("/api/v1/:ref/tables/:table", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    await requireProjectAccess(req, ref);
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const cols = await getTableDef(ref, table);
    const params: unknown[] = [];
    const where = buildWhere(req.query as Record<string, string | undefined>, cols, params);
    if (!where.sql) throw badRequest("DELETE requires a filter, e.g. ?id=eq.<id>");
    const sql = `DELETE FROM ${qi(schema(ref))}.${qi(table)} ${where.sql} RETURNING *`;
    const { rows } = await pool.query(sql, where.params);
    for (const row of rows)
      broadcast({ project: ref, table, event: "DELETE", row: null, old_row: row });
    return { deleted: rows.length };
  });
}

function buildWhere(
  q: Record<string, string | string[] | undefined>,
  cols: ColumnDef[],
  params: unknown[],
): { sql: string; params: unknown[] } {
  const colNames = new Set(cols.map((c) => c.name));
  colNames.add("id");
  colNames.add("created_at");
  const where: string[] = [];
  for (const [key, raw] of Object.entries(q)) {
    if (["limit", "offset", "order", "select"].includes(key)) continue;
    if (!colNames.has(key)) throw badRequest(`unknown filter column: ${key}`);
    if (typeof raw !== "string") throw badRequest(`invalid filter for ${key}`);
    const { op, value } = parseFilter(raw);
    params.push(value);
    where.push(`${qi(key)} ${OP_SQL[op]} $${params.length}`);
  }
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}
