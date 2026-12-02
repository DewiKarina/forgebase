import type { FastifyInstance } from "fastify";
import * as vm from "vm";
import * as crypto from "crypto";
import * as uuidLib from "uuid";
import dayjs from "dayjs";
import { pool } from "../db";
import { requireConsoleUser, requireConsoleProject, requireProjectAccess, getProjectByRef } from "../auth";
import type { ProjectRole } from "../auth";
import { ApiError, badRequest, notFound, isValidIdent } from "../util";
import { config } from "../env";
import { getProjectSecrets, getFunctionSecrets, parseFunctionSecretKeys } from "./secrets";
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

// ---------------------------------------------------------------------------
// Per-function auth + methods (migration 014)
// ---------------------------------------------------------------------------

/** Minimum caller role that may invoke a function. Roles rank
 *  anon < authenticated < service: a caller with a higher role may
 *  always invoke a function that allows a lower one. */
export type FunctionAuthRole = "anon" | "authenticated" | "service";

export const FUNCTION_AUTH_ROLES: readonly FunctionAuthRole[] = [
  "anon",
  "authenticated",
  "service",
];

/** HTTP methods a function may be configured to answer. */
export const FUNCTION_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const;
export type FunctionMethod = (typeof FUNCTION_METHODS)[number];

const FUNCTION_ROLE_RANK: Record<ProjectRole, number> = {
  anon: 0,
  authenticated: 1,
  service: 2,
};

/** Enforce a function's auth_role before any code runs. A caller whose
 *  role ranks below the required one gets 403 (never 404: the function
 *  exists, the caller is just not allowed to run it). */
export function requireFunctionRole(required: FunctionAuthRole, caller: ProjectRole): void {
  if (FUNCTION_ROLE_RANK[caller] < FUNCTION_ROLE_RANK[required]) {
    throw new ApiError(
      403,
      `function requires role '${required}' (caller role: '${caller}')`,
    );
  }
}

/** Validate an auth_role from a deploy/config body. `undefined` means
 *  "not supplied" (caller keeps the current value / default). */
export function parseFunctionAuthRole(value: unknown): FunctionAuthRole | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && (FUNCTION_AUTH_ROLES as readonly string[]).includes(value)) {
    return value as FunctionAuthRole;
  }
  throw badRequest(
    `invalid auth_role (expected one of: ${FUNCTION_AUTH_ROLES.join(", ")})`,
  );
}

/** Validate a methods list from a deploy/config body. Values are
 *  normalised to upper case and de-duplicated. `undefined` means
 *  "not supplied" (caller keeps the current value / default). */
export function parseFunctionMethods(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw badRequest("methods must be a non-empty array of HTTP method names");
  }
  const methods: string[] = [];
  for (const m of value) {
    if (typeof m !== "string") {
      throw badRequest("methods must be a non-empty array of HTTP method names");
    }
    const upper = m.toUpperCase();
    if (!(FUNCTION_METHODS as readonly string[]).includes(upper)) {
      throw badRequest(
        `invalid HTTP method '${m}' (allowed: ${FUNCTION_METHODS.join(", ")})`,
      );
    }
    if (!methods.includes(upper)) methods.push(upper);
  }
  return methods;
}

/** What the invoked code sees about the HTTP request that triggered it
 *  (in addition to `input`). `headers` excludes credentials
 *  (authorization, apikey, cookie) — a function never needs the
 *  caller's own key, and must not be able to log or leak it. */
export interface FunctionRequestContext {
  method: string;
  query: Record<string, unknown>;
  headers: Record<string, string>;
}

const SENSITIVE_REQUEST_HEADERS = new Set(["authorization", "apikey", "cookie"]);

export function buildFunctionRequestContext(
  method: string,
  query: unknown,
  headers: Record<string, string | string[] | undefined>,
): FunctionRequestContext {
  const safeHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (SENSITIVE_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    if (typeof value === "string") safeHeaders[name] = value;
  }
  const safeQuery: Record<string, unknown> = {};
  if (query && typeof query === "object") {
    for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
      safeQuery[k] = v;
    }
  }
  return { method: method.toUpperCase(), query: safeQuery, headers: safeHeaders };
}

export interface FunctionHttpResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Map a function's return value to the HTTP response of the invoke
 * route. Two shapes are understood:
 *  - a response envelope `{ status?, headers?, body }` — the `body`
 *    key must be present AND at least one of `status`/`headers`, so a
 *    plain data object that happens to carry a `body` field is sent
 *    as data, not mistaken for an envelope;
 *  - anything else — sent as the response body with status 200.
 * `undefined` becomes a null body. An envelope with an invalid
 * status (not an integer 100-599) or non-string header values throws,
 * answered as 500 by the invoke route.
 */
export function normalizeFunctionResult(result: unknown): FunctionHttpResult {
  if (result === undefined) return { status: 200, headers: {}, body: null };
  if (isRecord(result) && "body" in result && ("status" in result || "headers" in result)) {
    const status = result.status === undefined ? 200 : result.status;
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
      throw new Error(
        `invalid response status: ${String(status)} (expected an integer 100-599)`,
      );
    }
    const headers: Record<string, string> = {};
    if (result.headers !== undefined) {
      if (!isRecord(result.headers)) {
        throw new Error("invalid response headers: expected an object of string values");
      }
      for (const [name, value] of Object.entries(result.headers)) {
        if (typeof value !== "string") {
          throw new Error(`invalid response header '${name}': value must be a string`);
        }
        headers[name] = value;
      }
    }
    return { status, headers, body: result.body ?? null };
  }
  return { status: 200, headers: {}, body: result };
}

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
 * No other `require`, no other network. ctx.secrets holds ONLY the
 * secrets assigned to THIS function (migration 018, `secret_keys` —
 * Fase 2 item 16); a function with no assigned keys gets an empty
 * object, never another function's secrets. The values are read
 * server-side from forge.project_secrets so edge functions can use
 * per-site credentials without the values ever travelling over HTTP. `ctx.trigger` is 'manual', 'cron' or 'hook'.
 * `ctx.method` / `ctx.query` / `ctx.headers` describe the HTTP request
 * that invoked the function (method defaults to 'POST' for cron and
 * hook invocations, which have no HTTP request; headers never carry
 * credentials). The function may return a response envelope
 * `{ status?, headers?, body }` to control the invoke route's HTTP
 * status and headers (see normalizeFunctionResult); any other return
 * value is sent as the body with status 200.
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
  reqCtx?: FunctionRequestContext,
  slug?: string,
): Promise<{ result: unknown; logs: CapturedLog[]; invocationId: string }> {
  const baseUrl = `http://127.0.0.1:${config.port}`;
  const allowedPrefix = `${baseUrl}/api/v1/${ref}/`;
  const abort = new AbortController();
  const invocationId = crypto.randomUUID();
  // Fase 2 item 16: per-function secrets — only the keys assigned to
  // this function (empty when none assigned). The slug-less fallback
  // (all project secrets) only exists for direct internal callers
  // that pass no slug; every invoke path passes one.
  const secrets = slug
    ? await getFunctionSecrets(ref, slug)
    : await getProjectSecrets(ref);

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

  const ctx = {
    project: ref,
    baseUrl,
    secrets,
    trigger,
    method: reqCtx?.method ?? "POST",
    query: reqCtx?.query ?? {},
    headers: reqCtx?.headers ?? {},
  };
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
  reqCtx?: FunctionRequestContext,
): Promise<unknown> {
  const startedAt = new Date();
  try {
    const { result, logs, invocationId } = await runFunction(
      ref,
      apiKey,
      code,
      input,
      trigger,
      reqCtx,
      slug,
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

interface FunctionInvokeRow {
  code: string;
  auth_role: FunctionAuthRole;
  methods: string[];
}

/**
 * Load a function's code plus its invoke config (migration 014). If
 * the 014 columns do not exist yet (migration not applied), fall back
 * to the pre-014 behaviour — any role may invoke, POST only — so
 * already-deployed functions keep working through the upgrade.
 */
async function loadFunctionForInvoke(
  ref: string,
  slug: string,
): Promise<FunctionInvokeRow | null> {
  try {
    const { rows } = await pool.query(
      "SELECT code, auth_role, methods FROM forge.functions WHERE project_ref = $1 AND slug = $2",
      [ref, slug],
    );
    if (rows.length === 0) return null;
    return {
      code: rows[0].code as string,
      auth_role: (rows[0].auth_role as FunctionAuthRole) ?? "anon",
      methods: (rows[0].methods as string[]) ?? ["POST"],
    };
  } catch {
    const { rows } = await pool.query(
      "SELECT code FROM forge.functions WHERE project_ref = $1 AND slug = $2",
      [ref, slug],
    );
    if (rows.length === 0) return null;
    return { code: rows[0].code as string, auth_role: "anon", methods: ["POST"] };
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
  // POST /functions/v1/:ref (console) {slug, code, auth_role?, methods?, secret_keys?} — deploy (upsert).
  // Every deploy appends a version row (5.7); the version number is
  // returned so the dashboard can show the history.
  // auth_role (default 'anon') is the minimum caller role that may
  // invoke the function; methods (default ['POST']) are the HTTP
  // methods the function answers. secret_keys (default []) lists the
  // project secret keys this function may see in ctx.secrets
  // (Fase 2 item 16, migration 018) — any other project secret stays
  // invisible to it. All three are stored per function (migrations
  // 014/018) and enforced in the invoke route below.
  app.post("/functions/v1/:ref", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isValidIdent(body.slug)) throw badRequest("invalid slug (only [a-z0-9_])");
    if (typeof body.code !== "string" || !body.code.trim())
      throw badRequest("code required");
    const slug = body.slug as string;
    const code = body.code as string;
    const authRole = parseFunctionAuthRole(body.auth_role) ?? "anon";
    const methods = parseFunctionMethods(body.methods) ?? ["POST"];
    const secretKeys = (await parseFunctionSecretKeys(ref, body.secret_keys)) ?? [];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO forge.functions (project_ref, slug, code, auth_role, methods, secret_keys)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (project_ref, slug) DO UPDATE
           SET code = EXCLUDED.code, auth_role = EXCLUDED.auth_role,
               methods = EXCLUDED.methods, secret_keys = EXCLUDED.secret_keys,
               updated_at = now()
         RETURNING slug, auth_role, methods, secret_keys, updated_at`,
        [ref, slug, code, authRole, methods, secretKeys],
      );
      const ver = await client.query(
        "SELECT COALESCE(MAX(version), 0) AS max_v FROM forge.function_versions WHERE project_ref = $1 AND slug = $2",
        [ref, slug],
      );
      const version = Number(ver.rows[0].max_v) + 1;
      await client.query(
        `INSERT INTO forge.function_versions (project_ref, slug, version, code, created_by)
         VALUES ($1,$2,$3,$4,$5)`,
        [ref, slug, version, code, user.email || null],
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

  // GET /functions/v1/:ref (console) — list deployed functions
  app.get("/functions/v1/:ref", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT f.slug, f.auth_role, f.methods, f.secret_keys, f.updated_at,
              (SELECT MAX(version) FROM forge.function_versions v
                WHERE v.project_ref = f.project_ref AND v.slug = f.slug) AS version,
              (SELECT cron FROM forge.function_schedules s
                WHERE s.project_ref = f.project_ref AND s.slug = f.slug AND s.active = true) AS cron
         FROM forge.functions f WHERE f.project_ref = $1 ORDER BY f.slug`,
      [ref],
    );
    return rows;
  });

  // POST /functions/v1/:ref/:slug/config (console) {auth_role?, methods?, secret_keys?} —
  // change a function's invoke config without redeploying its code.
  // At least one of auth_role / methods / secret_keys must be supplied.
  // The code and version history are untouched. secret_keys replaces
  // the whole list (empty array = the function sees no secrets).
  app.post("/functions/v1/:ref/:slug/config", async (req, reply) => {
    const { ref, slug } = req.params as { ref: string; slug: string };
    await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const authRole = parseFunctionAuthRole(body.auth_role);
    const methods = parseFunctionMethods(body.methods);
    const secretKeys = await parseFunctionSecretKeys(ref, body.secret_keys);
    if (authRole === undefined && methods === undefined && secretKeys === undefined) {
      throw badRequest("nothing to update: supply auth_role, methods and/or secret_keys");
    }
    const sets: string[] = ["updated_at = now()"];
    const args: unknown[] = [ref, slug];
    if (authRole !== undefined) {
      args.push(authRole);
      sets.push(`auth_role = $${args.length}`);
    }
    if (methods !== undefined) {
      args.push(methods);
      sets.push(`methods = $${args.length}`);
    }
    if (secretKeys !== undefined) {
      args.push(secretKeys);
      sets.push(`secret_keys = $${args.length}`);
    }
    const { rows } = await pool.query(
      `UPDATE forge.functions SET ${sets.join(", ")}
        WHERE project_ref = $1 AND slug = $2
       RETURNING slug, auth_role, methods, secret_keys, updated_at`,
      args,
    );
    if (rows.length === 0) throw notFound(`function not found: ${slug}`);
    return reply.send(rows[0]);
  });

  // GET /functions/v1/:ref/schedules (console) — list all schedules + last/next run
  app.get("/functions/v1/:ref/schedules", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT slug, cron, active, last_run_at, last_status, last_error, next_run_at, updated_at
         FROM forge.function_schedules WHERE project_ref = $1 ORDER BY slug`,
      [ref],
    );
    return rows;
  });

  // GET /functions/v1/:ref/:slug/versions (console) — version history, newest first
  app.get("/functions/v1/:ref/:slug/versions", async (req) => {
    const { ref, slug } = req.params as { ref: string; slug: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT version, created_by, created_at, length(code) AS code_length
         FROM forge.function_versions
        WHERE project_ref = $1 AND slug = $2 ORDER BY version DESC`,
      [ref, slug],
    );
    return rows;
  });

  // GET /functions/v1/:ref/:slug/versions/:version (console) — one version's code
  app.get("/functions/v1/:ref/:slug/versions/:version", async (req) => {
    const { ref, slug, version } = req.params as {
      ref: string;
      slug: string;
      version: string;
    };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT version, code, created_by, created_at FROM forge.function_versions
        WHERE project_ref = $1 AND slug = $2 AND version = $3`,
      [ref, slug, Number(version)],
    );
    if (rows.length === 0) throw notFound(`version not found: ${version}`);
    return rows[0];
  });

  // POST /functions/v1/:ref/:slug/versions/:version/rollback (console) —
  // deploy the old code as a NEW version; history is never mutated.
  app.post("/functions/v1/:ref/:slug/versions/:version/rollback", async (req, reply) => {
    const { ref, slug, version } = req.params as {
      ref: string;
      slug: string;
      version: string;
    };
    const { user } = await requireConsoleProject(req, ref);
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
        [ref, slug, newVersion, code, user.email || null],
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

  // GET /functions/v1/:ref/:slug/logs (console) — stored console output, newest first
  app.get("/functions/v1/:ref/:slug/logs", async (req) => {
    const { ref, slug } = req.params as { ref: string; slug: string };
    await requireConsoleProject(req, ref);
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

  // GET /functions/v1/:ref/:slug/runs (console) — invocation records, newest first
  app.get("/functions/v1/:ref/:slug/runs", async (req) => {
    const { ref, slug } = req.params as { ref: string; slug: string };
    await requireConsoleProject(req, ref);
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

  // GET /functions/v1/:ref/:slug/schedule (console) — one function's schedule
  app.get("/functions/v1/:ref/:slug/schedule", async (req) => {
    const { ref, slug } = req.params as { ref: string; slug: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT slug, cron, active, last_run_at, last_status, last_error, next_run_at, updated_at
         FROM forge.function_schedules WHERE project_ref = $1 AND slug = $2`,
      [ref, slug],
    );
    if (rows.length === 0) throw notFound(`no schedule for function: ${slug}`);
    return rows[0];
  });

  // POST /functions/v1/:ref/:slug/schedule (console) {cron, active?} — set/replace schedule
  app.post("/functions/v1/:ref/:slug/schedule", async (req, reply) => {
    const { ref, slug } = req.params as { ref: string; slug: string };
    await requireConsoleProject(req, ref);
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

  // DELETE /functions/v1/:ref/:slug/schedule (console) — clear the schedule
  app.delete("/functions/v1/:ref/:slug/schedule", async (req, reply) => {
    const { ref, slug } = req.params as { ref: string; slug: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "DELETE FROM forge.function_schedules WHERE project_ref = $1 AND slug = $2 RETURNING slug",
      [ref, slug],
    );
    if (rows.length === 0) throw notFound(`no schedule for function: ${slug}`);
    return reply.code(204).send();
  });

  // /functions/v1/:ref/:slug (api key) — invoke. Accepts every method
  // the function is configured for (default POST only):
  //  - auth is enforced BEFORE the vm runs: requireProjectAccess
  //    (401 without a valid key/token), then the function's auth_role
  //    (403 when the caller role is too low), then the method list
  //    (405 with an Allow header);
  //  - input is the JSON body for POST/PUT/PATCH and the query string
  //    for GET/DELETE/HEAD/OPTIONS; ctx.method / ctx.query /
  //    ctx.headers carry the request details inside the function;
  //  - the function may return a response envelope
  //    { status?, headers?, body } to set the HTTP status and headers;
  //    any other return value is sent with status 200.
  // Server-side callers (cron ticker, auth hooks, MCP invoke) use the
  // service key and POST, so per-function auth never blocks them —
  // except a function whose methods list excludes POST, which a
  // hook/cron cannot call by design. Note: an OPTIONS request may be
  // answered by the CORS preflight handler before it reaches this
  // route, so configuring OPTIONS rarely has a visible effect.
  app.route({
    method: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    url: "/functions/v1/:ref/:slug",
    handler: async (req, reply) => {
      const { ref, slug } = req.params as { ref: string; slug: string };
      const { project, role } = await requireProjectAccess(req, ref);
      const fn = await loadFunctionForInvoke(ref, slug);
      if (!fn) throw notFound(`function not found: ${slug}`);
      requireFunctionRole(fn.auth_role, role);
      const method = (req.method || "GET").toUpperCase();
      if (!fn.methods.includes(method)) {
        return reply
          .code(405)
          .header("Allow", fn.methods.join(", "))
          .send({ error: `method ${method} not allowed for function '${slug}'` });
      }
      const isBodyMethod = method === "POST" || method === "PUT" || method === "PATCH";
      const input = isBodyMethod ? (req.body ?? {}) : (req.query ?? {});
      try {
        // Invocations through this route are 'manual' unless the caller
        // is the auth-hook dispatcher (it sets x-forgebase-trigger: hook).
        const trigger: FunctionTrigger =
          req.headers["x-forgebase-trigger"] === "hook" ? "hook" : "manual";
        const reqCtx = buildFunctionRequestContext(method, req.query, req.headers);
        const result = await invokeAndRecord(
          ref,
          slug,
          project.apiKey,
          fn.code,
          input,
          trigger,
          reqCtx,
        );
        const { status, headers, body } = normalizeFunctionResult(result);
        if (method === "HEAD") {
          return reply.code(status).headers(headers).send();
        }
        return reply.code(status).headers(headers).send(body ?? null);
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
    },
  });
}
