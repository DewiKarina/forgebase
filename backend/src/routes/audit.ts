import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireAdmin } from "../auth";

/**
 * Audit log for admin writes. Every admin write (table create/drop/alter,
 * policy change, key rotation, secret set/delete, user delete, SQL write)
 * is recorded here. Audit writes are best-effort: if the insert fails it
 * is logged to the console and never fails the admin action itself.
 * End-user reads are never audited.
 */
export async function logAudit(
  adminEmail: string,
  action: string,
  projectRef: string | null,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO forge.audit_log (admin_email, action, project_ref, details)
       VALUES ($1,$2,$3,$4)`,
      [adminEmail, action, projectRef, JSON.stringify(details)],
    );
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[audit] failed to write audit log:", (err as Error).message);
  }
}

export function registerAuditRoutes(app: FastifyInstance): void {
  // GET /api/v1/audit (admin, paginated) — newest first.
  // Optional ?project_ref= filter.
  app.get("/api/v1/audit", async (req) => {
    requireAdmin(req);
    const q = req.query as Record<string, string | undefined>;
    const limitRaw = Number(q.limit ?? 50);
    const offsetRaw = Number(q.offset ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 0), 100) : 50;
    const offset = Number.isFinite(offsetRaw) ? Math.max(offsetRaw, 0) : 0;
    const where: string[] = [];
    const params: unknown[] = [];
    if (typeof q.project_ref === "string" && q.project_ref) {
      params.push(q.project_ref);
      where.push(`project_ref = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const countRes = await pool.query(
      `SELECT count(*)::int AS c FROM forge.audit_log ${whereSql}`,
      params,
    );
    const { rows } = await pool.query(
      `SELECT id, admin_email, action, project_ref, details, created_at
         FROM forge.audit_log ${whereSql}
        ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { data: rows, count: countRes.rows[0].c, limit, offset };
  });
}
