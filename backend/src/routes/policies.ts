import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireConsoleUser, requireConsoleProject, type ProjectRole } from "../auth";
import { badRequest, notFound, isValidIdent, qi, ApiError } from "../util";
import { logAudit } from "./audit";

export type RlsOperation = "select" | "insert" | "update" | "delete";

export interface Policy {
  id: string;
  role: "anon" | "authenticated";
  operation: RlsOperation;
  allowed: boolean;
  filter_column: string | null;
  filter_value: string | null;
}

const OPERATIONS: RlsOperation[] = ["select", "insert", "update", "delete"];

async function getPolicies(
  ref: string,
  table: string,
  role: "anon" | "authenticated",
  operation: RlsOperation,
): Promise<Policy[]> {
  const { rows } = await pool.query(
    `SELECT id, role, operation, allowed, filter_column, filter_value
       FROM forge.table_policies
      WHERE project_ref = $1 AND table_name = $2 AND role = $3 AND operation = $4`,
    [ref, table, role, operation],
  );
  return rows as Policy[];
}

/**
 * Enforce row-level policies for one auto-REST operation.
 * - role "service" (project API key / console JWT) always bypasses.
 * - No policy for (table, role, operation) = open (the v0.1 behaviour).
 * - A deny policy (allowed=false) rejects with 403.
 * - An allow policy with a filter only permits rows whose filter_column
 *   equals filter_value; `row` is the row being written/read (null for a
 *   list read — the caller adds the filter to the SQL instead).
 */
export async function checkPolicy(
  ref: string,
  table: string,
  role: ProjectRole,
  operation: RlsOperation,
  row?: Record<string, unknown> | null,
): Promise<void> {
  if (role === "service") return;
  const policies = await getPolicies(ref, table, role, operation);
  if (policies.length === 0) return; // no policy = open
  const policy = policies[0];
  if (!policy.allowed) {
    throw new ApiError(403, `row-level policy denies ${operation} for role ${role} on ${table}`);
  }
  if (policy.filter_column && row) {
    const val = row[policy.filter_column];
    if (String(val ?? "") !== String(policy.filter_value ?? "")) {
      throw new ApiError(
        403,
        `row-level policy denies ${operation} for role ${role} on ${table} (filter ${policy.filter_column}=${policy.filter_value})`,
      );
    }
  }
}

/** Extra WHERE clause (with params) a list read must satisfy for this role. */
export async function policyFilterWhere(
  ref: string,
  table: string,
  role: ProjectRole,
  operation: RlsOperation,
  params: unknown[],
): Promise<string> {
  if (role === "service") return "";
  const policies = await getPolicies(ref, table, role, operation);
  if (policies.length === 0) return "";
  const policy = policies[0];
  if (!policy.allowed) {
    throw new ApiError(403, `row-level policy denies ${operation} for role ${role} on ${table}`);
  }
  if (policy.filter_column) {
    params.push(policy.filter_value);
    return `${qi(policy.filter_column)} = $${params.length}`;
  }
  return "";
}

export function registerPolicyRoutes(app: FastifyInstance): void {
  // GET /api/v1/:ref/tables/:table/policies (console) — list policies
  app.get("/api/v1/:ref/tables/:table/policies", async (req) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT id, role, operation, allowed, filter_column, filter_value, created_at
         FROM forge.table_policies
        WHERE project_ref = $1 AND table_name = $2
        ORDER BY role, operation`,
      [ref, table],
    );
    return rows;
  });

  // POST /api/v1/:ref/tables/:table/policies (console) — create/upsert one policy
  app.post("/api/v1/:ref/tables/:table/policies", async (req, reply) => {
    const { ref, table } = req.params as { ref: string; table: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const role = body.role as string;
    const operation = body.operation as string;
    if (role !== "anon" && role !== "authenticated")
      throw badRequest("role must be 'anon' or 'authenticated'");
    if (!OPERATIONS.includes(operation as RlsOperation))
      throw badRequest("operation must be select, insert, update or delete");
    if (typeof body.allowed !== "boolean") throw badRequest("allowed must be a boolean");
    const filterColumn =
      typeof body.filter_column === "string" && body.filter_column ? body.filter_column : null;
    if (filterColumn && !isValidIdent(filterColumn))
      throw badRequest("invalid filter_column");
    const filterValue =
      typeof body.filter_value === "string" ? body.filter_value : null;
    if (filterColumn && filterValue === null)
      throw badRequest("filter_value is required when filter_column is set");
    const { rows } = await pool.query(
      `INSERT INTO forge.table_policies
         (project_ref, table_name, role, operation, allowed, filter_column, filter_value)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (project_ref, table_name, role, operation)
       DO UPDATE SET allowed = EXCLUDED.allowed,
                     filter_column = EXCLUDED.filter_column,
                     filter_value = EXCLUDED.filter_value
       RETURNING id, role, operation, allowed, filter_column, filter_value, created_at`,
      [ref, table, role, operation, body.allowed, filterColumn, filterValue],
    );
    await logAudit(user.email, "policy.set", ref, {
      table, role, operation, allowed: body.allowed, filter_column: filterColumn,
    });
    return reply.code(201).send(rows[0]);
  });

  // DELETE /api/v1/:ref/tables/:table/policies/:id (console)
  app.delete("/api/v1/:ref/tables/:table/policies/:id", async (req, reply) => {
    const { ref, table, id } = req.params as { ref: string; table: string; id: string };
    if (!isValidIdent(table)) throw badRequest("invalid table name");
    const { user } = await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "DELETE FROM forge.table_policies WHERE id = $1 AND project_ref = $2 AND table_name = $3 RETURNING id, role, operation",
      [id, ref, table],
    );
    if (rows.length === 0) throw notFound("policy not found");
    await logAudit(user.email, "policy.delete", ref, {
      table, role: rows[0].role, operation: rows[0].operation,
    });
    return reply.code(204).send();
  });
}
