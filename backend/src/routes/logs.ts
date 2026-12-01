import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireConsoleUser, requireConsoleProject } from "../auth";
import { badRequest } from "../util";

/**
 * 8.5 Logs viewer — one endpoint over the REAL stored logs, newest
 * first, paginated. Two log kinds, selected by ?type=:
 *
 *   type=function (default): forge.function_logs — every edge-function
 *     invocation's console output (5.4). Filters: ?function=<slug>,
 *     ?level=info|error, ?trigger=manual|cron|hook.
 *   type=audit: forge.audit_log — every audited console write.
 *     Filters: ?action=<action>, ?console_email=<email>.
 *
 * Both kinds share limit/offset (max 100) and return
 * {type, data, count, limit, offset}. Console-user only.
 */
export function registerLogRoutes(app: FastifyInstance): void {
  app.get("/api/v1/:ref/logs", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const q = (req.query || {}) as Record<string, string | undefined>;
    const limitRaw = Number(q.limit ?? 50);
    const offsetRaw = Number(q.offset ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 0), 100) : 50;
    const offset = Number.isFinite(offsetRaw) ? Math.max(offsetRaw, 0) : 0;
    const type = q.type ?? "function";
    if (type !== "function" && type !== "audit")
      throw badRequest("type must be function or audit");

    if (type === "function") {
      const where: string[] = ["project_ref = $1"];
      const params: unknown[] = [ref];
      if (typeof q.function === "string" && q.function) {
        params.push(q.function);
        where.push(`slug = $${params.length}`);
      }
      if (typeof q.level === "string" && q.level) {
        if (q.level !== "info" && q.level !== "error")
          throw badRequest("level must be info or error");
        params.push(q.level);
        where.push(`level = $${params.length}`);
      }
      if (typeof q.trigger === "string" && q.trigger) {
        params.push(q.trigger);
        where.push(`trigger = $${params.length}`);
      }
      const whereSql = `WHERE ${where.join(" AND ")}`;
      const countRes = await pool.query(
        `SELECT count(*)::int AS c FROM forge.function_logs ${whereSql}`,
        params,
      );
      const { rows } = await pool.query(
        `SELECT id, invocation_id, slug, trigger, level, message, created_at
           FROM forge.function_logs ${whereSql}
          ORDER BY seq DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      );
      return { type, data: rows, count: countRes.rows[0].c, limit, offset };
    }

    const where: string[] = ["project_ref = $1"];
    const params: unknown[] = [ref];
    if (typeof q.action === "string" && q.action) {
      params.push(q.action);
      where.push(`action = $${params.length}`);
    }
    if (typeof q.console_email === "string" && q.console_email) {
      params.push(q.console_email);
      where.push(`console_email = $${params.length}`);
    }
    const whereSql = `WHERE ${where.join(" AND ")}`;
    const countRes = await pool.query(
      `SELECT count(*)::int AS c FROM forge.audit_log ${whereSql}`,
      params,
    );
    const { rows } = await pool.query(
      `SELECT id, console_email, action, project_ref, details, created_at
         FROM forge.audit_log ${whereSql}
        ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { type, data: rows, count: countRes.rows[0].c, limit, offset };
  });
}
