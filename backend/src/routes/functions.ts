import type { FastifyInstance } from "fastify";
import * as vm from "vm";
import { pool } from "../db";
import { requireAdmin, requireProjectAccess, getProjectByRef } from "../auth";
import { badRequest, notFound, isValidIdent } from "../util";
import { config } from "../env";
import { getProjectSecrets } from "./secrets";

const FN_TIMEOUT_MS = 5000;

/**
 * Run user-supplied JS in a Node `vm` sandbox.
 * The code is the body of `async (input, ctx) => { ... }` — it may use
 * `return` to produce the result, `console` for logs, and `fetch` to call
 * the project's own DB API only. No `require`, no other network.
 * ctx.secrets holds the project's server secrets (read server-side from
 * forge.project_secrets) so edge functions can use per-site credentials
 * without the values ever travelling over HTTP.
 */
async function runFunction(
  ref: string,
  apiKey: string,
  code: string,
  input: unknown,
): Promise<unknown> {
  const baseUrl = `http://127.0.0.1:${config.port}`;
  const allowedPrefix = `${baseUrl}/api/v1/${ref}/`;

  const sandboxFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const target = String(url);
    if (!target.startsWith(allowedPrefix) && target !== `${baseUrl}/api/v1/${ref}`) {
      throw new Error(`fetch blocked: only the project's own DB API is allowed (${allowedPrefix})`);
    }
    const headers = new Headers(init?.headers);
    headers.set("apikey", apiKey);
    return fetch(target, { ...init, headers });
  };

  const ctx = { project: ref, baseUrl, secrets: await getProjectSecrets(ref) };
  const sandbox: Record<string, unknown> = {
    console,
    fetch: sandboxFetch,
    ctx,
    setTimeout,
    clearTimeout,
    JSON,
    Math,
    Date,
    URL,
    encodeURIComponent,
    decodeURIComponent,
  };
  vm.createContext(sandbox);

  const wrapped = `__result = (async (input, ctx) => {\n${code}\n})(__input, __ctx);`;
  sandbox.__input = input;
  sandbox.__ctx = ctx;
  const script = new vm.Script(wrapped, { filename: "edge-function.js" });
  // Synchronous compile+start; the 5s vm timeout bounds sync execution.
  script.runInContext(sandbox, { timeout: FN_TIMEOUT_MS });
  const promise = sandbox.__result as Promise<unknown>;
  if (!promise || typeof promise.then !== "function") return promise;
  // Bound async completion too — vm timeout does not stop an awaiting fn.
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("function timed out after 5s")), FN_TIMEOUT_MS),
  );
  return Promise.race([promise, timeout]);
}

export function registerFunctionRoutes(app: FastifyInstance): void {
  // POST /functions/v1/:ref (admin) {slug, code} — deploy (upsert)
  app.post("/functions/v1/:ref", async (req, reply) => {
    requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isValidIdent(body.slug)) throw badRequest("invalid slug (only [a-z0-9_])");
    if (typeof body.code !== "string" || !body.code.trim())
      throw badRequest("code required");
    const slug = body.slug as string;
    const { rows } = await pool.query(
      `INSERT INTO forge.functions (project_ref, slug, code)
       VALUES ($1,$2,$3)
       ON CONFLICT (project_ref, slug) DO UPDATE SET code = EXCLUDED.code, updated_at = now()
       RETURNING slug, updated_at`,
      [ref, slug, body.code],
    );
    return reply.code(201).send(rows[0]);
  });

  // GET /functions/v1/:ref (admin) — list deployed functions
  app.get("/functions/v1/:ref", async (req) => {
    requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      "SELECT slug, updated_at FROM forge.functions WHERE project_ref = $1 ORDER BY slug",
      [ref],
    );
    return rows;
  });

  // POST /functions/v1/:ref/:slug (api key) {…input} -> function result
  app.post("/functions/v1/:ref/:slug", async (req, reply) => {
    const { ref, slug } = req.params as { ref: string; slug: string };
    const { project } = await requireProjectAccess(req, ref);
    const { rows } = await pool.query(
      "SELECT code FROM forge.functions WHERE project_ref = $1 AND slug = $2",
      [ref, slug],
    );
    if (rows.length === 0) throw notFound(`function not found: ${slug}`);
    const input = req.body ?? {};
    try {
      const result = await runFunction(ref, project.apiKey, rows[0].code as string, input);
      return reply.send(result ?? null);
    } catch (err) {
      const msg = (err as Error).message || "function error";
      return reply.code(500).send({ error: `edge function failed: ${msg}` });
    }
  });
}
