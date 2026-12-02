import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireConsoleUser, requireConsoleProject } from "../auth";
import { badRequest, isValidRef } from "../util";
import { logAudit } from "./audit";
import { ensureNotifyTriggers } from "./dbExtras";

const READ_ONLY_RE = /^\s*(SELECT|WITH|EXPLAIN)\b/i;
const FORGE_SCHEMA_RE = /\bforge\s*\./i;
// Statements that must never run through the editor, even with allowWrite.
// Checked anywhere in the statement (these cannot appear legitimately in
// a data query), plus statement-start keywords checked separately below —
// a plain word check for SET would wrongly block `UPDATE ... SET ...`.
const BLOCKED_RE =
  /\b(CREATE\s+EXTENSION|DROP\s+EXTENSION|ALTER\s+SYSTEM|CREATE\s+ROLE|ALTER\s+ROLE|DROP\s+ROLE)\b/i;
const BLOCKED_START_RE =
  /^\s*(GRANT|REVOKE|COPY|SET|RESET|VACUUM|ANALYZE|CLUSTER|REINDEX)\b/i;

/** Strip line/block comments, then a single trailing semicolon. */
function normalizeSql(raw: string): string {
  let sql = raw.replace(/--[^\n]*\n/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
  sql = sql.trim();
  if (sql.endsWith(";")) sql = sql.slice(0, -1).trim();
  return sql;
}

export function registerSqlRoutes(app: FastifyInstance): void {
  // POST /api/v1/sql (console) {sql, allowWrite?, projectRef?}
  // Read-only SELECT/WITH queries run by default. INSERT/UPDATE/DELETE/DDL
  // need {allowWrite:true}. Safety: one statement only, 5s statement
  // timeout, max 1000 rows returned, never touch the internal `forge`
  // schema except with a read-only SELECT, never run blocked statements.
  // projectRef (optional) sets the search_path to that project's schema
  // so unqualified table names resolve to p_<projectRef>.
  app.post("/api/v1/sql", async (req, reply) => {
    const user = requireConsoleUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.sql !== "string" || !body.sql.trim())
      throw badRequest("sql is required");
    const sql = normalizeSql(body.sql);
    if (!sql) throw badRequest("sql is required");
    if (sql.includes(";")) throw badRequest("only one statement is allowed");
    if (BLOCKED_RE.test(sql) || BLOCKED_START_RE.test(sql))
      throw badRequest("statement type is not allowed in the SQL editor");

    const readOnly = READ_ONLY_RE.test(sql);
    const allowWrite = body.allowWrite === true;
    if (!readOnly && !allowWrite)
      throw badRequest("write/DDL statements require {allowWrite:true}");

    // The internal `forge` schema (console users, projects, keys,
    // policies) may never be touched from the SQL editor — it holds
    // every project's keys and there is no instance owner to exempt.
    if (FORGE_SCHEMA_RE.test(sql)) {
      throw badRequest("queries must not touch the internal forge schema");
    }

    let projectRef: string | null = null;
    if (body.projectRef !== undefined && body.projectRef !== null) {
      if (!isValidRef(body.projectRef)) throw badRequest("invalid projectRef");
      projectRef = body.projectRef as string;
      // 404 when the caller may not use this project (ownership/org).
      // Read-only SELECTs need only read access (org viewers may run
      // them); writes need write access.
      await requireConsoleProject(req, projectRef, !readOnly);
    } else {
      // A project must always be named: without one, the query would
      // run against the shared schemas.
      throw badRequest("projectRef is required");
    }

    const client = await pool.connect();
    try {
      // SET LOCAL only works inside a transaction; the transaction also
      // bounds the statement timeout to this one query.
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = '5s'");
      if (projectRef) {
        await client.query(`SET LOCAL search_path = "p_${projectRef}", public`);
      }
      let result;
      if (readOnly) {
        // Wrap so the row cap applies no matter what the query itself says.
        result = await client.query(
          `SELECT * FROM (${sql}) AS _forge_sql LIMIT 1000`,
        );
      } else {
        result = await client.query(sql);
      }
      await client.query("COMMIT");
      // Fase 2 item 10: tables created/altered via the SQL editor also
      // need their fb_notify_* realtime triggers — backfill any missing
      // ones (best-effort; the statement itself already succeeded).
      let triggersCreated: string[] = [];
      if (!readOnly && projectRef && /^\s*(CREATE|ALTER|DROP)\s+TABLE\b/i.test(sql)) {
        try {
          triggersCreated = await ensureNotifyTriggers(projectRef);
        } catch {
          /* trigger backfill must not fail an already-committed statement */
        }
      }
      const columns = (result.fields || []).map((f) => f.name);
      const rows = (result.rows || []).slice(0, 1000);
      if (!readOnly) {
        await logAudit(user.email, "sql.write", projectRef, {
          sql: sql.slice(0, 500),
          rowCount: result.rowCount ?? rows.length,
        });
      }
      return reply.send({ columns, rows, rowCount: result.rowCount ?? rows.length, triggers_created: triggersCreated });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      const msg = (err as Error).message || "query failed";
      throw badRequest(`SQL error: ${msg}`);
    } finally {
      client.release();
    }
  });
}
