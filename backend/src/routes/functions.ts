import type { FastifyInstance } from "fastify";
import * as vm from "vm";
import * as crypto from "crypto";
import * as uuidLib from "uuid";
import dayjs from "dayjs";
import { pool } from "../db";
import { requireAdmin, requireProjectAccess, getProjectByRef } from "../auth";
import { badRequest, notFound, isValidIdent } from "../util";
import { config } from "../env";
import { getProjectSecrets } from "./secrets";
import { assertPublicUrl, BlockedFetchError } from "../ssrf";

const FN_TIMEOUT_MS = config.edgeFunctionTimeoutMs;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CRON_TICK_MS = 10_000;
const MAX_LOG_LINES = 200;
const MAX_LOG_CHARS = 4000;

/**
 * NPM packages an edge function may `require()`. Small, pure-JS only.
 * Anything else — in particular Node internals (`fs`, `child_process`,
 * `http`, `net`, `path`, …) — is rejected with a clear error. To add a
 * package: `npm install <name>` in backend/, then add one line here.
 */
export const ALLOWED_REQUIRE_MODULES = ["uuid", "dayjs"] as const;

function sandboxRequire(name: unknown): unknown {
  if (name === "uuid") return uuidLib;
  if (name === "dayjs") return dayjs;
  throw new Error(
    `require('${String(name)}') is not allowed in edge functions: ` +
      `only ${ALLOWED_REQUIRE_MODULES.map((m) => `'${m}'`).join(" and ")} are available`,
  );
}

export type FunctionTrigger = "manual" | "cron" | "hook";

export interface CapturedLog {
  level: "log" | "error" | "warn" | "info" | "debug";
  message: string;
}

function formatLogArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  // Errors created inside the vm sandbox come from another realm, so
  // `instanceof Error` is false for them (and JSON.stringify gives
  // "{}"). Detect them by their shape instead.
  if (arg && typeof arg === "object" && "message" in arg) {
    const rec = arg as Record<string, unknown>;
    if (typeof rec.message === "string") {
      const name = typeof rec.name === "string" ? rec.name : "Error";
      return `${name}: ${rec.message}`;
    }
  }
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}

/** Replace every project secret value in a log line with [redacted]. */
function scrubSecrets(message: string, secrets: Record<string, string>): string {
  let out = message;
  for (const value of Object.values(secrets)) {
    if (typeof value === "string" && value.length >= 4 && out.includes(value)) {
      out = out.split(value).join("[redacted]");
    }
  }
  return out;
}

/**
 * Run user-supplied JS in a Node `vm` sandbox.
 * The code is the body of `async (input, ctx) => { ... }` — it may use
 * `return` to produce the result, `console` for logs, `require()` of an
 * allowlisted npm package only, and `fetch`:
 *  - the project's own DB API (via ctx.baseUrl): the project api key is
 *    injected automatically, exactly as before;
 *  - ANY public http(s) URL (payment gateway, Google, WhatsApp API, any
 *    public API): the caller's headers pass through unchanged, so a
 *    secret from ctx.secrets can be sent as an Authorization header.
 *    Every external target is SSRF-checked first (see ssrf.ts): the
 *    hostname must resolve to public IPs only, and every redirect hop
 *    is re-checked — a redirect to a private IP is blocked. A blocked
 *    fetch throws "fetch blocked: <reason>" (answered as HTTP 400).
 * No other `require`, no other network. ctx.secrets holds the project's
 * server secrets (read server-side from forge.project_secrets) so edge
 * functions can use per-site credentials without the values ever
 * travelling over HTTP. `ctx.trigger` is 'manual', 'cron' or 'hook'.
 * Execution is bounded by EDGE_FUNCTION_TIMEOUT_MS
 * (default 30 s): a hung function is aborted, never left running.
 * Console output is captured per invocation (never printed to the
 * server log) and returned so the caller can store it in
 * forge.function_logs. Secret values are scrubbed from captured lines
 * before they are returned — a function that logs a secret does not
 * get it stored.
 */
async function runFunction(
  ref: string,
  apiKey: string,
  code: string,
  input: unknown,
  trigger: FunctionTrigger = "manual",
): Promise<{ result: unknown; logs: CapturedLog[]; invocationId: string }> {
  const baseUrl = `http://127.0.0.1:${config.port}`;
  const allowedPrefix = `${baseUrl}/api/v1/${ref}/`;
  const abort = new AbortController();
  const invocationId = crypto.randomUUID();
  const secrets = await getProjectSecrets(ref);

  const signalFor = (init?: RequestInit): AbortSignal | undefined => {
    if (!init?.signal) return abort.signal;
    // Node 20.3+: combine the function's timeout signal with the
    // caller's own signal, so either one can cancel the fetch.
    if (typeof AbortSignal.any === "function") {
      return AbortSignal.any([abort.signal, init.signal]);
    }
    return abort.signal;
  };

  const sandboxFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const target = String(url);
    // Own DB API — unchanged behaviour: inject the project api key.
    if (target.startsWith(allowedPrefix) || target === `${baseUrl}/api/v1/${ref}`) {
      const headers = new Headers(init?.headers);
      headers.set("apikey", apiKey);
      return fetch(target, { ...init, headers, signal: signalFor(init) });
    }
    // External URL — SSRF-check the target, then follow redirects
    // manually so every hop is re-checked before it is fetched.
    let current = await assertPublicUrl(target);
    let method = (init?.method || "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    let body = init?.body;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(current.toString(), {
        ...init,
        method,
        headers,
        body,
        redirect: "manual",
        signal: signalFor(init),
      });
      if (!REDIRECT_STATUSES.has(res.status)) return res;
      const location = res.headers.get("location");
      if (!location) return res;
      if (hop === MAX_REDIRECTS) {
        throw new BlockedFetchError(
          `too many redirects (max ${MAX_REDIRECTS}) fetching ${target}`,
        );
      }
      // 303 turns the request into a GET (and drops the body).
      if (res.status === 303 && method !== "GET" && method !== "HEAD") {
        method = "GET";
        body = undefined;
        headers.delete("content-length");
        headers.delete("content-type");
      }
      current = await assertPublicUrl(new URL(location, current.toString()).toString());
    }
    throw new BlockedFetchError(
      `too many redirects (max ${MAX_REDIRECTS}) fetching ${target}`,
    );
  };

  // Capturing console: every line is kept in memory for this invocation
  // only, scrubbed of secret values, capped in count and length.
  const captured: CapturedLog[] = [];
  const pushLog = (level: CapturedLog["level"], args: unknown[]): void => {
    if (captured.length >= MAX_LOG_LINES) return;
    const line = args.map(formatLogArg).join(" ");
    captured.push({
      level,
      message: scrubSecrets(line.slice(0, MAX_LOG_CHARS), secrets),
    });
  };
  const sandboxConsole = {
    log: (...args: unknown[]) => pushLog("log", args),
    error: (...args: unknown[]) => pushLog("error", args),
    warn: (...args: unknown[]) => pushLog("warn", args),
    info: (...args: unknown[]) => pushLog("info", args),
    debug: (...args: unknown[]) => pushLog("debug", args),
  };

  const ctx = { project: ref, baseUrl, secrets, trigger };
  const sandbox: Record<string, unknown> = {
    console: sandboxConsole,
    fetch: sandboxFetch,
    require: sandboxRequire,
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
  // Synchronous compile+start; the vm timeout bounds sync execution.
  let promise: Promise<unknown>;
  try {
    script.runInContext(sandbox, { timeout: FN_TIMEOUT_MS });
    promise = sandbox.__result as Promise<unknown>;
  } catch (err) {
    // Compile / synchronous throw: record it as an error log line.
    pushLog("error", [err]);
    attachLogs(err as Error, captured, invocationId);
    throw err;
  }
  if (!promise || typeof promise.then !== "function") {
    return { result: promise, logs: captured, invocationId };
  }
  // Bound async completion too — vm timeout does not stop an awaiting fn.
  // The timeout also aborts any in-flight fetch, so a hung function
  // cannot keep a connection open after it has been killed.
  let timeoutId: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      abort.abort();
      reject(new Error(`function timed out after ${FN_TIMEOUT_MS}ms`));
    }, FN_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([promise, timeout]);
    return { result, logs: captured, invocationId };
  } catch (err) {
    pushLog("error", [err]);
    attachLogs(err as Error, captured, invocationId);
    throw err;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/** Carry the captured console lines on a thrown error so the caller
 *  can still store them (a function that logs then throws must keep
 *  its earlier lines, not just the error line). */
function attachLogs(err: Error, logs: CapturedLog[], invocationId: string): void {
  (err as Error & { capturedLogs?: CapturedLog[]; invocationId?: string }).capturedLogs = logs;
  (err as Error & { capturedLogs?: CapturedLog[]; invocationId?: string }).invocationId = invocationId;
}

/** Persist captured log lines + one run record for an invocation. */
async function recordInvocation(
  ref: string,
  slug: string,
  invocationId: string,
  trigger: FunctionTrigger,
  logs: CapturedLog[],
  status: "success" | "error",
  error: string | null,
  startedAt: Date,
): Promise<void> {
  const finishedAt = new Date();
  try {
    if (logs.length > 0) {
      const values: unknown[] = [];
      const placeholders: string[] = [];
      logs.forEach((line, i) => {
        const o = i * 6;
        placeholders.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6})`);
        values.push(ref, slug, invocationId, trigger, line.level, line.message);
      });
      await pool.query(
        `INSERT INTO forge.function_logs
           (project_ref, slug, invocation_id, trigger, level, message)
         VALUES ${placeholders.join(", ")}`,
        values,
      );
    }
    await pool.query(
      `INSERT INTO forge.function_runs
         (project_ref, slug, invocation_id, trigger, status, error, started_at, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ref, slug, invocationId, trigger, status, error, startedAt, finishedAt],
    );
  } catch (err) {
    // Logging must never fail the invocation itself.
    // eslint-disable-next-line no-console
    console.error("[functions] failed to record invocation logs:", err);
  }
}

/**
 * Run a function by code, record its logs + run row, and return the
 * result. On error the error is recorded too, then re-thrown so the
 * caller can answer with the right HTTP status.
 */
async function invokeAndRecord(
  ref: string,
  slug: string,
  apiKey: string,
  code: string,
  input: unknown,
  trigger: FunctionTrigger,
): Promise<unknown> {
  const startedAt = new Date();
  try {
    const { result, logs, invocationId } = await runFunction(
      ref,
      apiKey,
      code,
      input,
      trigger,
    );
    await recordInvocation(ref, slug, invocationId, trigger, logs, "success", null, startedAt);
    return result;
  } catch (err) {
    const msg = (err as Error).message || "function error";
    // Keep the console lines captured before the throw (attached by
    // runFunction); fall back to a single error line when there are none.
    const attached = err as Error & { capturedLogs?: CapturedLog[]; invocationId?: string };
    const logs: CapturedLog[] =
      attached.capturedLogs && attached.capturedLogs.length > 0
        ? attached.capturedLogs
        : [{ level: "error", message: msg.slice(0, MAX_LOG_CHARS) }];
    const invocationId = attached.invocationId || crypto.randomUUID();
    await recordInvocation(
      ref,
      slug,
      invocationId,
      trigger,
      logs,
      "error",
      msg.slice(0, MAX_LOG_CHARS),
      startedAt,
    );
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Cron expressions (5 fields, evaluated in UTC)
// ---------------------------------------------------------------------------

const CRON_RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];

function parseCronField(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  const addRange = (from: number, to: number, step: number): void => {
    if (from < min || to > max || from > to || step < 1) {
      throw badRequest(`invalid cron field '${field}' (out of range ${min}-${max})`);
    }
    for (let v = from; v <= to; v += step) out.add(v);
  };
  for (const part of field.split(",")) {
    const [range, stepStr] = part.split("/");
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) {
      throw badRequest(`invalid cron step in '${field}'`);
    }
    if (range === "*") {
      addRange(min, max, step);
    } else if (range.includes("-")) {
      const [a, b] = range.split("-").map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) {
        throw badRequest(`invalid cron range '${field}'`);
      }
      addRange(a, b, step);
    } else {
      const v = Number(range);
      if (!Number.isInteger(v)) throw badRequest(`invalid cron field '${field}'`);
      addRange(v, v, step);
    }
  }
  if (out.size === 0) throw badRequest(`invalid cron field '${field}'`);
  return out;
}

export interface ParsedCron {
  fields: Set<number>[];
  raw: string;
}

export function parseCron(expr: string): ParsedCron {
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) {
    throw badRequest(
      "invalid cron expression: expected 5 fields (minute hour day-of-month month day-of-week), e.g. '* * * * *'",
    );
  }
  const fields = parts.map((part, i) => {
    // Day-of-week 7 is Sunday in cron; normalise it to 0.
    const normalised = i === 4 ? part.replace(/\b7\b/g, "0") : part;
    return parseCronField(normalised, CRON_RANGES[i][0], CRON_RANGES[i][1]);
  });
  return { fields, raw: parts.join(" ") };
}

function cronMatches(parsed: ParsedCron, date: Date): boolean {
  const values = [
    date.getUTCMinutes(),
    date.getUTCHours(),
    date.getUTCDate(),
    date.getUTCMonth() + 1,
    date.getUTCDay(),
  ];
  return values.every((v, i) => parsed.fields[i].has(v));
}

/** Next minute strictly after `from` that matches the expression (UTC). */
export function nextCronRun(parsed: ParsedCron, from: Date): Date | null {
  const candidate = new Date(from.getTime());
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
  // Scan at most one year ahead; a 5-field cron always repeats within it.
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(parsed, candidate)) return new Date(candidate.getTime());
    candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cron ticker
// ---------------------------------------------------------------------------

const cronRunning = new Set<string>();

async function tickCronOnce(): Promise<void> {
  let rows: { project_ref: string; slug: string; cron: string; next_run_at: string | null }[];
  try {
    const res = await pool.query(
      `SELECT project_ref, slug, cron, next_run_at FROM forge.function_schedules
        WHERE active = true AND (next_run_at IS NULL OR next_run_at <= now())
        ORDER BY next_run_at ASC NULLS FIRST`,
    );
    rows = res.rows;
  } catch (err) {
    // Table may not exist yet if migration 008 was never run.
    // eslint-disable-next-line no-console
    console.error("[functions] cron tick could not read schedules:", err);
    return;
  }
  const now = new Date();
  for (const row of rows) {
    const key = `${row.project_ref}/${row.slug}`;
    if (cronRunning.has(key)) continue;
    let parsed: ParsedCron;
    try {
      parsed = parseCron(row.cron);
    } catch {
      continue;
    }
    // No next run computed yet (e.g. schedule created before the
    // ticker first ran): compute it and wait for the next tick.
    if (!row.next_run_at) {
      const next = nextCronRun(parsed, now);
      await pool
        .query(
          "UPDATE forge.function_schedules SET next_run_at = $3, updated_at = now() WHERE project_ref = $1 AND slug = $2",
          [row.project_ref, row.slug, next],
        )
        .catch(() => undefined);
      continue;
    }
    cronRunning.add(key);
    try {
      const proj = await getProjectByRef(row.project_ref);
      const fn = await pool.query(
        "SELECT code FROM forge.functions WHERE project_ref = $1 AND slug = $2",
        [row.project_ref, row.slug],
      );
      if (fn.rows.length === 0) {
        // Function was deleted; leave the schedule inert.
        await pool.query(
          "UPDATE forge.function_schedules SET last_status = 'error', last_error = 'function not found', updated_at = now() WHERE project_ref = $1 AND slug = $2",
          [row.project_ref, row.slug],
        );
        continue;
      }
      const startedAt = new Date();
      try {
        await invokeAndRecord(
          row.project_ref,
          row.slug,
          proj.apiKey,
          fn.rows[0].code as string,
          { trigger: "cron", scheduled_at: startedAt.toISOString() },
          "cron",
        );
        const next = nextCronRun(parsed, new Date());
        await pool.query(
          `UPDATE forge.function_schedules
              SET last_run_at = $3, last_status = 'success', last_error = NULL,
                  next_run_at = $4, updated_at = now()
            WHERE project_ref = $1 AND slug = $2`,
          [row.project_ref, row.slug, startedAt, next],
        );
      } catch (err) {
        const msg = (err as Error).message || "function error";
        const next = nextCronRun(parsed, new Date());
        await pool.query(
          `UPDATE forge.function_schedules
              SET last_run_at = $3, last_status = 'error', last_error = $4,
                  next_run_at = $5, updated_at = now()
            WHERE project_ref = $1 AND slug = $2`,
          [row.project_ref, row.slug, startedAt, msg.slice(0, 1000), next],
        );
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[functions] cron run failed for ${key}:`, err);
    } finally {
      cronRunning.delete(key);
    }
  }
}

/** Start the server-side cron ticker (every 10 s, plus one tick on boot). */
export function startFunctionCronTicker(): void {
  void tickCronOnce();
  const timer = setInterval(() => {
    void tickCronOnce();
  }, CRON_TICK_MS);
  // The ticker must not keep a test process alive on its own.
  if (typeof timer.unref === "function") timer.unref();
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function parsePagination(req: { query?: unknown }): {
  limit: number;
  offset: number;
} {
  const q = (req.query || {}) as Record<string, unknown>;
  const limitRaw = Number(q.limit ?? 100);
  const offsetRaw = Number(q.offset ?? 0);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 500) : 100;
  const offset = Number.isFinite(offsetRaw) ? Math.max(offsetRaw, 0) : 0;
  return { limit, offset };
}

export function registerFunctionRoutes(app: FastifyInstance): void {
  // POST /functions/v1/:ref (admin) {slug, code} — deploy (upsert).
  // Every deploy appends a version row (5.7); the version number is
  // returned so the dashboard can show the history.
  app.post("/functions/v1/:ref", async (req, reply) => {
    const admin = requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isValidIdent(body.slug)) throw badRequest("invalid slug (only [a-z0-9_])");
    if (typeof body.code !== "string" || !body.code.trim())
      throw badRequest("code required");
    const slug = body.slug as string;
    const code = body.code as string;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO forge.functions (project_ref, slug, code)
         VALUES ($1,$2,$3)
         ON CONFLICT (project_ref, slug) DO UPDATE SET code = EXCLUDED.code, updated_at = now()
         RETURNING slug, updated_at`,
        [ref, slug, code],
      );
      const ver = await client.query(
        "SELECT COALESCE(MAX(version), 0) AS max_v FROM forge.function_versions WHERE project_ref = $1 AND slug = $2",
        [ref, slug],
      );
      const version = Number(ver.rows[0].max_v) + 1;
      await client.query(
        `INSERT INTO forge.function_versions (project_ref, slug, version, code, created_by)
         VALUES ($1,$2,$3,$4,$5)`,
        [ref, slug, version, code, admin.email || null],
      );
      await client.query("COMMIT");
      return reply.code(201).send({ ...rows[0], version });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  // GET /functions/v1/:ref (admin) — list deployed functions
  app.get("/functions/v1/:ref", async (req) => {
    requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      `SELECT f.slug, f.updated_at,
              (SELECT MAX(version) FROM forge.function_versions v
                WHERE v.project_ref = f.project_ref AND v.slug = f.slug) AS version,
              (SELECT cron FROM forge.function_schedules s
                WHERE s.project_ref = f.project_ref AND s.slug = f.slug AND s.active = true) AS cron
         FROM forge.functions f WHERE f.project_ref = $1 ORDER BY f.slug`,
      [ref],
    );
    return rows;
  });

  // GET /functions/v1/:ref/schedules (admin) — list all schedules + last/next run
  app.get("/functions/v1/:ref/schedules", async (req) => {
    requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      `SELECT slug, cron, active, last_run_at, last_status, last_error, next_run_at, updated_at
         FROM forge.function_schedules WHERE project_ref = $1 ORDER BY slug`,
      [ref],
    );
    return rows;
  });

  // GET /functions/v1/:ref/:slug/versions (admin) — version history, newest first
  app.get("/functions/v1/:ref/:slug/versions", async (req) => {
    requireAdmin(req);
    const { ref, slug } = req.params as { ref: string; slug: string };
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      `SELECT version, created_by, created_at, length(code) AS code_length
         FROM forge.function_versions
        WHERE project_ref = $1 AND slug = $2 ORDER BY version DESC`,
      [ref, slug],
    );
    return rows;
  });

  // GET /functions/v1/:ref/:slug/versions/:version (admin) — one version's code
  app.get("/functions/v1/:ref/:slug/versions/:version", async (req) => {
    requireAdmin(req);
    const { ref, slug, version } = req.params as {
      ref: string;
      slug: string;
      version: string;
    };
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      `SELECT version, code, created_by, created_at FROM forge.function_versions
        WHERE project_ref = $1 AND slug = $2 AND version = $3`,
      [ref, slug, Number(version)],
    );
    if (rows.length === 0) throw notFound(`version not found: ${version}`);
    return rows[0];
  });

  // POST /functions/v1/:ref/:slug/versions/:version/rollback (admin) —
  // deploy the old code as a NEW version; history is never mutated.
  app.post("/functions/v1/:ref/:slug/versions/:version/rollback", async (req, reply) => {
    const admin = requireAdmin(req);
    const { ref, slug, version } = req.params as {
      ref: string;
      slug: string;
      version: string;
    };
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      "SELECT code FROM forge.function_versions WHERE project_ref = $1 AND slug = $2 AND version = $3",
      [ref, slug, Number(version)],
    );
    if (rows.length === 0) throw notFound(`version not found: ${version}`);
    const code = rows[0].code as string;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        `UPDATE forge.functions SET code = $3, updated_at = now()
          WHERE project_ref = $1 AND slug = $2 RETURNING slug, updated_at`,
        [ref, slug, code],
      );
      if (updated.rows.length === 0) throw notFound(`function not found: ${slug}`);
      const ver = await client.query(
        "SELECT COALESCE(MAX(version), 0) AS max_v FROM forge.function_versions WHERE project_ref = $1 AND slug = $2",
        [ref, slug],
      );
      const newVersion = Number(ver.rows[0].max_v) + 1;
      await client.query(
        `INSERT INTO forge.function_versions (project_ref, slug, version, code, created_by)
         VALUES ($1,$2,$3,$4,$5)`,
        [ref, slug, newVersion, code, admin.email || null],
      );
      await client.query("COMMIT");
      return reply.send({ ...updated.rows[0], version: newVersion, rolled_back_from: Number(version) });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  // GET /functions/v1/:ref/:slug/logs (admin) — stored console output, newest first
  app.get("/functions/v1/:ref/:slug/logs", async (req) => {
    requireAdmin(req);
    const { ref, slug } = req.params as { ref: string; slug: string };
    await getProjectByRef(ref);
    const { limit, offset } = parsePagination(req);
    const q = (req.query || {}) as Record<string, unknown>;
    const level = typeof q.level === "string" ? q.level : null;
    const args: unknown[] = [ref, slug];
    let where = "project_ref = $1 AND slug = $2";
    if (level) {
      args.push(level);
      where += ` AND level = $${args.length}`;
    }
    const total = await pool.query(
      `SELECT COUNT(*)::int AS count FROM forge.function_logs WHERE ${where}`,
      args,
    );
    const { rows } = await pool.query(
      `SELECT id, invocation_id, trigger, level, message, created_at
         FROM forge.function_logs WHERE ${where}
        ORDER BY seq DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
      [...args, limit, offset],
    );
    return { data: rows, count: total.rows[0].count, limit, offset };
  });

  // GET /functions/v1/:ref/:slug/runs (admin) — invocation records, newest first
  app.get("/functions/v1/:ref/:slug/runs", async (req) => {
    requireAdmin(req);
    const { ref, slug } = req.params as { ref: string; slug: string };
    await getProjectByRef(ref);
    const { limit, offset } = parsePagination(req);
    const total = await pool.query(
      "SELECT COUNT(*)::int AS count FROM forge.function_runs WHERE project_ref = $1 AND slug = $2",
      [ref, slug],
    );
    const { rows } = await pool.query(
      `SELECT id, invocation_id, trigger, status, error, started_at, finished_at
         FROM forge.function_runs WHERE project_ref = $1 AND slug = $2
        ORDER BY started_at DESC, id DESC LIMIT $3 OFFSET $4`,
      [ref, slug, limit, offset],
    );
    return { data: rows, count: total.rows[0].count, limit, offset };
  });

  // GET /functions/v1/:ref/:slug/schedule (admin) — one function's schedule
  app.get("/functions/v1/:ref/:slug/schedule", async (req) => {
    requireAdmin(req);
    const { ref, slug } = req.params as { ref: string; slug: string };
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      `SELECT slug, cron, active, last_run_at, last_status, last_error, next_run_at, updated_at
         FROM forge.function_schedules WHERE project_ref = $1 AND slug = $2`,
      [ref, slug],
    );
    if (rows.length === 0) throw notFound(`no schedule for function: ${slug}`);
    return rows[0];
  });

  // POST /functions/v1/:ref/:slug/schedule (admin) {cron, active?} — set/replace schedule
  app.post("/functions/v1/:ref/:slug/schedule", async (req, reply) => {
    requireAdmin(req);
    const { ref, slug } = req.params as { ref: string; slug: string };
    await getProjectByRef(ref);
    const fn = await pool.query(
      "SELECT 1 FROM forge.functions WHERE project_ref = $1 AND slug = $2",
      [ref, slug],
    );
    if (fn.rows.length === 0) throw notFound(`function not found: ${slug}`);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.cron !== "string" || !body.cron.trim())
      throw badRequest("cron expression required (5 fields, e.g. '* * * * *')");
    const parsed = parseCron(body.cron);
    const active = body.active === undefined ? true : body.active === true;
    const next = nextCronRun(parsed, new Date());
    const { rows } = await pool.query(
      `INSERT INTO forge.function_schedules (project_ref, slug, cron, active, next_run_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (project_ref, slug) DO UPDATE
         SET cron = EXCLUDED.cron, active = EXCLUDED.active,
             next_run_at = EXCLUDED.next_run_at, updated_at = now()
       RETURNING slug, cron, active, last_run_at, last_status, last_error, next_run_at, updated_at`,
      [ref, slug, parsed.raw, active, next],
    );
    return reply.code(201).send(rows[0]);
  });

  // DELETE /functions/v1/:ref/:slug/schedule (admin) — clear the schedule
  app.delete("/functions/v1/:ref/:slug/schedule", async (req, reply) => {
    requireAdmin(req);
    const { ref, slug } = req.params as { ref: string; slug: string };
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      "DELETE FROM forge.function_schedules WHERE project_ref = $1 AND slug = $2 RETURNING slug",
      [ref, slug],
    );
    if (rows.length === 0) throw notFound(`no schedule for function: ${slug}`);
    return reply.code(204).send();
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
      // Invocations through this route are 'manual' unless the caller
      // is the auth-hook dispatcher (it sets x-forgebase-trigger: hook).
      const trigger: FunctionTrigger =
        req.headers["x-forgebase-trigger"] === "hook" ? "hook" : "manual";
      const result = await invokeAndRecord(
        ref,
        slug,
        project.apiKey,
        rows[0].code as string,
        input,
        trigger,
      );
      return reply.send(result ?? null);
    } catch (err) {
      const msg = (err as Error).message || "function error";
      // A refused fetch (SSRF block, unresolvable host) is the caller's
      // mistake, not a server error: answer 400 with the reason named.
      const status =
        msg.startsWith("fetch blocked:") || msg.startsWith("fetch failed:")
          ? 400
          : 500;
      return reply.code(status).send({ error: `edge function failed: ${msg}` });
    }
  });
}
