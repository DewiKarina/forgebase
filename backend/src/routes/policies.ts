import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireConsoleUser, requireConsoleProject, type ProjectRole, type EndUserIdentity } from "../auth";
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

/**
 * Caller-identity placeholders usable as a policy's `filter_value`
 * (whole value only — never embedded inside a longer string).
 * - `$auth.uid`   — the end-user id (`sub` claim of the project JWT)
 * - `$auth.email` — the end-user email from the same JWT
 * They are resolved server-side from the verified identity (see
 * requireProjectAccess / requireEndUser in auth.ts) and always passed
 * to Postgres as a bound parameter — never interpolated into SQL.
 * An `anon` caller has no identity, so a policy whose filter uses a
 * placeholder denies anon outright (403).
 */
export const AUTH_PLACEHOLDERS = ["$auth.uid", "$auth.email"] as const;
export type AuthPlaceholder = (typeof AUTH_PLACEHOLDERS)[number];

export function isAuthPlaceholder(value: string): value is AuthPlaceholder {
  return (AUTH_PLACEHOLDERS as readonly string[]).includes(value);
}

/**
 * Resolve a stored `filter_value` to the literal value a row must
 * match. A placeholder is replaced with the caller's verified
 * identity; anything else is returned unchanged (a static literal).
 * Throws 403 when a placeholder cannot be resolved — e.g. an anon
 * caller against a `$auth.uid` policy — instead of silently matching
 * nothing or everything.
 */
export function resolveFilterValue(
  filterValue: string,
  identity?: EndUserIdentity | null,
): string {
  if (filterValue === "$auth.uid") {
    if (!identity) {
      throw new ApiError(
        403,
        "row-level policy requires an authenticated user ($auth.uid)",
      );
    }
    return identity.userId;
  }
  if (filterValue === "$auth.email") {
    if (!identity) {
      throw new ApiError(
        403,
        "row-level policy requires an authenticated user ($auth.email)",
      );
    }
    return identity.email;
  }
  return filterValue;
}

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
 * - No policy for (table, role, operation) = DENIED (403). This is the
 *   post-015 default: tables are closed until the project owner adds
 *   an explicit policy. (Migration 015 seeds an explicit allow-all
 *   policy for every table that already existed, so pre-existing
 *   projects keep working; tables created after 015 start closed.)
 * - A deny policy (allowed=false) rejects with 403.
 * - An allow policy with a filter only permits rows whose filter_column
 *   equals the resolved filter_value (`row` is the row being
 *   written/read; null for a list read — the caller adds the filter to
 *   the SQL instead via policyFilterWhere).
 * - `identity` is the verified end-user from requireProjectAccess
 *   (undefined for anon/service). Callers that cannot supply it (batch,
 *   realtime, GraphQL) pass nothing: a placeholder filter then denies,
 *   i.e. fail-closed.
 */
export async function checkPolicy(
  ref: string,
  table: string,
  role: ProjectRole,
  operation: RlsOperation,
  row?: Record<string, unknown> | null,
  identity?: EndUserIdentity | null,
): Promise<void> {
  if (role === "service") return;
  const policies = await getPolicies(ref, table, role, operation);
  if (policies.length === 0) {
    throw new ApiError(
      403,
      `no row-level policy for role ${role} ${operation} on ${table}: access denied by default`,
    );
  }
  const policy = policies[0];
  if (!policy.allowed) {
    throw new ApiError(403, `row-level policy denies ${operation} for role ${role} on ${table}`);
  }
  if (policy.filter_column && row) {
    const expected = resolveFilterValue(policy.filter_value ?? "", identity);
    const val = row[policy.filter_column];
    if (String(val ?? "") !== String(expected)) {
      throw new ApiError(
        403,
        `row-level policy denies ${operation} for role ${role} on ${table} (filter ${policy.filter_column}=${policy.filter_value})`,
      );
    }
  }
}

/**
 * Extra WHERE clause (with params) a list read must satisfy for this role.
 * The filter value — literal or resolved `$auth.*` placeholder — is
 * appended to `params` and referenced as `$n`, never interpolated.
 * Throws 403 when there is no policy (default deny), when the policy
 * denies, or when a placeholder cannot be resolved for this caller.
 */
export async function policyFilterWhere(
  ref: string,
  table: string,
  role: ProjectRole,
  operation: RlsOperation,
  params: unknown[],
  identity?: EndUserIdentity | null,
): Promise<string> {
  if (role === "service") return "";
  const policies = await getPolicies(ref, table, role, operation);
  if (policies.length === 0) {
    throw new ApiError(
      403,
      `no row-level policy for role ${role} ${operation} on ${table}: access denied by default`,
    );
  }
  const policy = policies[0];
  if (!policy.allowed) {
    throw new ApiError(403, `row-level policy denies ${operation} for role ${role} on ${table}`);
  }
  if (policy.filter_column) {
    const expected = resolveFilterValue(policy.filter_value ?? "", identity);
    params.push(expected);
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
    // A `$`-prefixed filter_value is a caller-identity placeholder, not
    // a literal: only the documented ones are accepted, so a typo can
    // never silently become a literal that matches nothing (or, worse,
    // a value an attacker controls).
    if (filterValue !== null && filterValue.startsWith("$") && !isAuthPlaceholder(filterValue))
      throw badRequest(
        `unknown placeholder in filter_value: ${filterValue} (allowed: ${AUTH_PLACEHOLDERS.join(", ")})`,
      );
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
