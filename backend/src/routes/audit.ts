import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireAdmin, getAccessibleProjectRefs } from "../auth";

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
  let auditId: string | null = null;
  try {
    const { rows } = await pool.query(
      `INSERT INTO forge.audit_log (admin_email, action, project_ref, details)
       VALUES ($1,$2,$3,$4) RETURNING id`,
      [adminEmail, action, projectRef, JSON.stringify(details)],
    );
    auditId = rows[0]?.id ?? null;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[audit] failed to write audit log:", (err as Error).message);
    return;
  }
  // 6.8 Log drains: forward the entry to every active drain for this
  // project. Fire-and-forget — a drain failure never fails the audit
  // write or the admin action that produced it.
  if (projectRef) {
    void deliverAuditToDrains({
      id: auditId,
      admin_email: adminEmail,
      action,
      project_ref: projectRef,
      details,
      created_at: new Date().toISOString(),
    }).catch(() => undefined);
  }
}

export interface AuditEntry {
  id: string | null;
  admin_email: string;
  action: string;
  project_ref: string;
  details: Record<string, unknown>;
  created_at: string;
}

interface LogDrainRow {
  id: string;
  url: string;
  secret_header_name: string | null;
  secret_header_value: string | null;
}

/**
 * 6.8 Log drains: POST one audit entry (as a one-element JSON batch) to
 * every active drain configured for the entry's project, and record each
 * delivery attempt. Drain URLs are admin-configured, so they may point
 * at a private target on purpose (same policy as webhook URLs). This
 * function never throws — callers must not let a drain break the
 * request that produced the audit entry.
 */
export async function deliverAuditToDrains(entry: AuditEntry): Promise<void> {
  let drains: LogDrainRow[];
  try {
    const res = await pool.query(
      `SELECT id, url, secret_header_name, secret_header_value
         FROM forge.log_drains WHERE project_ref = $1 AND active = true`,
      [entry.project_ref],
    );
    drains = res.rows as LogDrainRow[];
  } catch {
    return; // table missing (migration not run yet) or DB error: never fail the caller
  }
  const body = JSON.stringify([
    {
      id: entry.id,
      admin_email: entry.admin_email,
      action: entry.action,
      project_ref: entry.project_ref,
      details: entry.details,
      created_at: entry.created_at,
    },
  ]);
  for (const drain of drains) {
    let httpStatus: number | null = null;
    let error: string | null = null;
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (drain.secret_header_name && drain.secret_header_value) {
        headers[drain.secret_header_name] = drain.secret_header_value;
      }
      const res = await fetch(drain.url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(5000),
      });
      httpStatus = res.status;
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).message || "fetch failed";
    }
    try {
      await pool.query(
        `INSERT INTO forge.log_drain_deliveries (drain_id, audit_log_id, event, http_status, error)
         VALUES ($1,$2,'audit',$3,$4)`,
        [drain.id, entry.id, httpStatus, error],
      );
    } catch {
      /* delivery logging is best-effort */
    }
  }
}

/** Test-send for one drain: POST a test audit-shaped batch and report. */
export async function testLogDrain(
  drain: LogDrainRow,
  projectRef: string,
): Promise<{ delivered: boolean; http_status: number | null; error: string | null }> {
  const body = JSON.stringify([
    {
      id: null,
      admin_email: "test@forgebase.local",
      action: "log_drain.test",
      project_ref: projectRef,
      details: { test: true },
      created_at: new Date().toISOString(),
    },
  ]);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (drain.secret_header_name && drain.secret_header_value) {
      headers[drain.secret_header_name] = drain.secret_header_value;
    }
    const res = await fetch(drain.url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(5000),
    });
    return { delivered: res.ok, http_status: res.status, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { delivered: false, http_status: null, error: (err as Error).message || "fetch failed" };
  }
}

export function registerAuditRoutes(app: FastifyInstance): void {
  // GET /api/v1/audit (admin, paginated) — newest first.
  // Optional ?project_ref= filter.
  app.get("/api/v1/audit", async (req) => {
    const admin = requireAdmin(req);
    const q = req.query as Record<string, string | undefined>;
    const limitRaw = Number(q.limit ?? 50);
    const offsetRaw = Number(q.offset ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 0), 100) : 50;
    const offset = Number.isFinite(offsetRaw) ? Math.max(offsetRaw, 0) : 0;
    const where: string[] = [];
    const params: unknown[] = [];
    // Regular users only see audit entries for projects they can access;
    // the instance owner sees everything.
    if (admin.role !== "owner") {
      const refs = await getAccessibleProjectRefs(admin);
      params.push(refs);
      where.push(`project_ref = ANY($${params.length})`);
    }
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
