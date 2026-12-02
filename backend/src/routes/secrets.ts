import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireConsoleUser, requireConsoleProject } from "../auth";
import { badRequest, notFound, isValidIdent, isValidIdentLoose } from "../util";
import { logAudit } from "./audit";

/**
 * Server secrets (forge.project_secrets). Console-user-only.
 * Values are NEVER returned over HTTP — list calls return only key names
 * (+ whether a value exists). The backend and edge functions read values
 * server-side (edge functions receive them as ctx.secrets).
 */
export function registerSecretRoutes(app: FastifyInstance): void {
  // GET /api/v1/:ref/secrets (console) — list key names only, never values
  app.get("/api/v1/:ref/secrets", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT key, table_name, created_at, true AS has_value
         FROM forge.project_secrets WHERE project_ref = $1 ORDER BY key`,
      [ref],
    );
    return rows;
  });

  // POST /api/v1/:ref/secrets (console) {key, value, table_name?} — set/upsert
  app.post("/api/v1/:ref/secrets", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isValidIdentLoose(body.key))
      throw badRequest("invalid secret key (only [a-zA-Z0-9_])");
    if (typeof body.value !== "string" || !body.value)
      throw badRequest("value is required");
    const tableName =
      typeof body.table_name === "string" && body.table_name ? body.table_name : null;
    if (tableName && !isValidIdent(tableName)) throw badRequest("invalid table_name");
    const { rows } = await pool.query(
      `INSERT INTO forge.project_secrets (project_ref, key, value, table_name)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (project_ref, key)
       DO UPDATE SET value = EXCLUDED.value, table_name = EXCLUDED.table_name
       RETURNING key, table_name, created_at`,
      [ref, body.key, body.value, tableName],
    );
    await logAudit(user.email, "secret.set", ref, {
      key: body.key,
      table_name: tableName,
    });
    return reply.code(201).send({ ...rows[0], has_value: true });
  });

  // DELETE /api/v1/:ref/secrets/:key (console)
  app.delete("/api/v1/:ref/secrets/:key", async (req, reply) => {
    const { ref, key } = req.params as { ref: string; key: string };
    if (!isValidIdentLoose(key)) throw badRequest("invalid secret key");
    const { user } = await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "DELETE FROM forge.project_secrets WHERE project_ref = $1 AND key = $2 RETURNING key",
      [ref, key],
    );
    if (rows.length === 0) throw notFound("secret not found");
    await logAudit(user.email, "secret.delete", ref, { key });
    return reply.code(204).send();
  });
}

/** Server-side secret read for the backend and edge functions only. */
export async function getProjectSecrets(ref: string): Promise<Record<string, string>> {
  const { rows } = await pool.query(
    "SELECT key, value FROM forge.project_secrets WHERE project_ref = $1",
    [ref],
  );
  const out: Record<string, string> = {};
  for (const r of rows) out[r.key as string] = r.value as string;
  return out;
}

/**
 * Fase 2 item 16 — secrets per fungsi. A function receives ONLY the
 * secret keys listed in its `secret_keys` (migration 018). Default
 * is the empty list: a function with no assigned keys gets an EMPTY
 * object — it never sees another function's secrets. Unknown keys
 * cannot be assigned (deploy/config validates them), so every key
 * here exists in forge.project_secrets.
 */
export async function getFunctionSecrets(
  ref: string,
  slug: string,
): Promise<Record<string, string>> {
  const fn = await pool.query(
    "SELECT secret_keys FROM forge.functions WHERE project_ref = $1 AND slug = $2",
    [ref, slug],
  );
  const keys = (fn.rows[0]?.secret_keys as string[] | undefined) ?? [];
  if (keys.length === 0) return {};
  const { rows } = await pool.query(
    "SELECT key, value FROM forge.project_secrets WHERE project_ref = $1 AND key = ANY($2::text[])",
    [ref, keys],
  );
  const out: Record<string, string> = {};
  for (const r of rows) out[r.key as string] = r.value as string;
  return out;
}

/**
 * Validate a `secret_keys` value from a deploy/config body.
 * `undefined` means "not supplied" (caller keeps the current value /
 * default). Otherwise it must be an array of valid secret-key names,
 * de-duplicated, and every key must already exist as a project
 * secret — assigning an unknown key is a 400, never a silent empty.
 */
export async function parseFunctionSecretKeys(
  ref: string,
  value: unknown,
): Promise<string[] | undefined> {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw badRequest("secret_keys must be an array of secret key names");
  }
  const keys: string[] = [];
  for (const k of value) {
    if (typeof k !== "string" || !isValidIdentLoose(k)) {
      throw badRequest(`invalid secret key in secret_keys: ${String(k)}`);
    }
    if (!keys.includes(k)) keys.push(k);
  }
  if (keys.length > 0) {
    const { rows } = await pool.query(
      "SELECT key FROM forge.project_secrets WHERE project_ref = $1 AND key = ANY($2::text[])",
      [ref, keys],
    );
    const known = new Set(rows.map((r: { key: string }) => r.key as string));
    for (const k of keys) {
      if (!known.has(k)) throw badRequest(`unknown secret key: ${k}`);
    }
  }
  return keys;
}
