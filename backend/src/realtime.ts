import * as crypto from "crypto";
import * as jwt from "jsonwebtoken";
import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "http";
import { startListener, pool } from "./db";
import {
  INSTANCE_ID,
  clampReplayLimit,
  fetchHistory,
  fetchHistoryById,
  pruneHistory,
  publishBus,
  recordBroadcastHistory,
  recordChangeHistory,
  startBusListener,
  type BusMessage,
} from "./realtimeBus";
import { config } from "./env";
import { assertSessionLive, getProjectByRef, getProjectByApiKey, getConsoleProjectAccess, type ProjectRole } from "./auth";
import { checkPolicy } from "./routes/policies";
import {
  ApiError,
  badRequest,
  parseFilter,
  validateFilterValue,
  splitInValues,
  qi,
  type ColumnDef,
} from "./util";

/**
 * Realtime: Postgres Changes + Broadcast + Presence, over one WebSocket.
 *
 * Protocol (all messages are JSON):
 *
 * Postgres Changes (the original feature, unchanged):
 *   -> {"type":"subscribe","project","table","token?","filter?"} — token
 *      is optional; without one the socket is role "anon". A deny RLS
 *      policy for that role+table blocks the subscription with a
 *      403-style error. `filter` is server-side row filtering: one
 *      filter or an array of filters (AND), each either an object
 *      {"column","op","value"} (op: eq/ne/gt/gte/lt/lte/like/ilike/in/is)
 *      or a string "column=op.value" (e.g. "status=eq.active",
 *      "score=in.(1,2,3)"). Only rows matching every filter are sent.
 *   <- {"type":"subscribed","project","table","filter":[...]}
 *   <- {"type":"change","event":"INSERT|UPDATE|DELETE","project","table","row","old_row","truncated"}
 *      `truncated` is true only when the row could not be delivered in
 *      full (a DELETE whose old row no longer exists): the row then
 *      carries just its id, and the client refetches nothing — for
 *      INSERT/UPDATE the server refetches the full row itself, so the
 *      event still carries complete data.
 *   -> {"type":"unsubscribe","project","table"}
 *
 * Deduplication: a REST write emits a change twice — once from the
 * write path (fallback emit) and once from the Postgres trigger via
 * LISTEN/NOTIFY. broadcast() collapses both into one delivery using a
 * canonical hash of the change (project, table, event, row content,
 * with timestamps normalised) kept for 1.5 s: the client sees each
 * change exactly once. Two genuinely identical updates to the same row
 * inside that window are also collapsed — the client already holds
 * that exact row state, so nothing is lost.
 *
 * Broadcast (low-latency room messages, Supabase-style):
 *   -> {"type":"join","project","channel","token?","client_id?"} — joins a
 *      room. Channels named "private:*" require a non-anon token (end-user
 *      JWT, project API key, or console JWT); anyone with a token valid for
 *      the project may join any other channel.
 *   <- {"type":"joined","project","channel","client_id"}
 *   -> {"type":"broadcast","project","channel","event","payload"} — relayed
 *      to every OTHER member of the channel as
 *      {"type":"broadcast","channel","event","payload","from":"<client_id>"}.
 *   -> {"type":"leave","project","channel"}
 *
 * Presence (who is online in a room, and their state):
 *   -> {"type":"track","project","channel","state":{...}} — publish your
 *      state (e.g. {"user":"ana","typing":true}); untrack with state null.
 *   <- {"type":"presence","channel","event":"sync","state":{"<client_id>":{...}}}
 *      sent to every member whenever presence changes, plus discrete
 *      {"type":"presence","channel","event":"join"|"leave","client_id","state"}
 *      events.
 *
 * Broadcast from database (4.5): every table change is also delivered as
 * a broadcast message to channel "db:<table>" in the same project:
 *   {"type":"broadcast","channel":"db:<table>","event":"INSERT","payload":{"table","row","old_row"}}
 *
 * Multi-instance (Fase 3 item 17): Postgres Changes already fan out —
 * every instance LISTENs `forge_changes`, so a table change reaches
 * the subscribers of every instance. Broadcast room messages and
 * presence did NOT: they lived in this process's `members` array.
 * They now travel over the realtime bus (see realtimeBus.ts): the
 * instance that receives a broadcast records it in history, delivers
 * locally, then pg_notify's `forge_realtime_bus`; every other
 * instance delivers it to its own local members. Presence
 * track/join/leave events travel the same way, and each instance
 * merges remote presence into the sync it sends its own members
 * (stale remote presence — an instance that died without saying
 * goodbye — expires when its heartbeat stops, ~60 s).
 *
 * History + replay: every delivered change and broadcast is recorded
 * in forge.realtime_history (migration 023) and carries a global
 * sequence number, `seq`, on the wire. A client that reconnects
 * remembers the highest `seq` it saw per scope and asks for the rest:
 *   -> {"type":"replay","project","table"|"channel","since":<seq>,
 *       "limit":<n, optional>}
 *   <- {"type":"replay","project","table"|"channel","since":<seq>,
 *       "messages":[{...original change/broadcast with seq...}],
 *       "has_more":<bool>,"next_since":<seq|null>,"limit":<n>}
 * `since` is exclusive, messages are oldest-first. The page size
 * defaults to 100 (old clients, which send no `limit`, see exactly
 * the old behaviour) and is clamped to at most 1000 — a larger ask
 * never errors, it just comes back as 1000. When `has_more` is true
 * the client asks again with `since: next_since` (the last seq of
 * this page) until `has_more` is false; pages never overlap and never
 * skip a row, because the cursor is the raw history id, taken BEFORE
 * the subscribe filters thin the page out. Replay requires the socket
 * to already hold that subscription (table) or membership (channel),
 * and table replays honour the socket's subscribe filters — a replay
 * never leaks rows the live subscription would have filtered out.
 * Live messages that arrive twice (e.g. a replay overlapping a live
 * delivery) carry the same `seq`, so the SDK drops the second copy.
 *
 * Limits (documented, enforced): 1 MiB max message, 60 broadcast
 * messages per socket per minute, channel names [A-Za-z0-9_:.-]{1,64}.
 * Table subscriptions stay open by default (no policy = open), exactly
 * like the REST API; a deny policy is what closes them.
 */

interface SubFilter {
  column: string;
  op: string;
  /** For `in`, always an array; for `is`, one of null/not_null/true/false. */
  value: unknown;
  /** Set by the `not.` prefix in the string form (`col=not.eq.1`). */
  negated?: boolean;
}

interface Sub {
  ws: WebSocket;
  project: string;
  table: string;
  role: ProjectRole;
  /** Server-side row filters (AND). Empty = every row. */
  filters: SubFilter[];
}

interface ChannelMember {
  ws: WebSocket;
  project: string;
  channel: string;
  role: ProjectRole;
  clientId: string;
  presence: Record<string, unknown> | null;
}

const subs: Sub[] = [];
const members: ChannelMember[] = [];
let listenStarted = false;

/**
 * Presence published by OTHER instances via the bus, keyed
 * "<project>\0<channel>\0<clientId>". Merged into presenceState()
 * below, so a sync shows everyone in the room, not just the members
 * of this process. Entries are dropped when their instance's
 * heartbeat stops (see pruneStaleRemotePresence in attachRealtime).
 */
const remotePresence = new Map<
  string,
  { state: Record<string, unknown>; instanceId: string }
>();
/** Last bus message (any kind) seen from each remote instance. */
const busInstanceSeen = new Map<string, number>();

function remotePresenceKey(project: string, channel: string, clientId: string): string {
  return `${project}\0${channel}\0${clientId}`;
}

// Per-socket broadcast rate limit: 60 messages / 60 s window.
const broadcastBudget = new Map<WebSocket, { count: number; windowStart: number }>();

export interface ChangeEvent {
  project: string;
  table: string;
  event: string;
  row: Record<string, unknown> | null;
  old_row?: Record<string, unknown> | null;
  /** True when the payload was truncated by pg_notify's 8 KiB cap and
   * the row could not be refetched (DELETE: the old row is gone). The
   * row then carries only its id. */
  truncated?: boolean;
}

/**
 * Canonical form of a value for the dedup hash: Dates and ISO
 * timestamp strings both become the same ISO string, object keys are
 * sorted, and numeric strings become the same JSON number as the
 * trigger's numbers, so the REST write path (pg values) and the LISTEN
 * path (JSON from the trigger) hash to the same key for the same
 * logical row. Without this, `created_at` alone would defeat dedup
 * (`Date` -> "....000Z" vs trigger -> "...+00:00") — and, since Fase 3
 * item 18, numeric/bigint columns would too: node-postgres returns
 * them as strings ("1.11", "42") while to_jsonb(NEW) emits JSON
 * numbers (1.11, 42), so the same change was delivered twice, live
 * and in history, with two different seqs (bug live 2026-12-02).
 * This normalisation applies ONLY to the dedup key: the payload sent
 * to clients keeps its original representation.
 */
function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime()) && /\d{4}-\d{2}-\d{2}T\d{2}:/.test(value)) {
      return d.toISOString();
    }
    // Numeric string ("1.11", "42", "42.00") and the JSON number
    // 1.11 / 42 must hash identically. Empty strings are NOT numbers
    // ("" parses as 0) and non-finite values (NaN, Infinity) are left
    // as-is. Two genuinely different values can only collide here if
    // they are the same double — e.g. bigints beyond 2^53, where the
    // JSON side has already lost the same precision on parse.
    if (value.trim() !== "") {
      const n = Number(value);
      if (Number.isFinite(n)) return n;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonical((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** Recently delivered changes (canonical hash -> delivery time). The
 * REST write path and the LISTEN trigger deliver the same change
 * twice; the second copy inside DEDUP_WINDOW_MS is dropped. */
const recentBroadcasts = new Map<string, number>();
const DEDUP_WINDOW_MS = 1500;

function dedupKey(change: ChangeEvent): string {
  // The key is the SHA-256 hex of the canonical JSON, NEVER the raw
  // JSON itself. The raw form is the full row content: for a big row
  // (e.g. a chapter with several KB of text) it is 4-8 KB long, and
  // Postgres refuses to index it — `index row size N exceeds btree
  // version 4 maximum 2704 for index "realtime_history_dedup_key_uidx"`
  // (13.375 occurrences in app.log; every such change was delivered
  // live but never got a history row / seq, so reconnect replay lost
  // it). A 64-char hex hash keeps the exact same dedup semantics
  // (same logical change -> same key on the REST path and the LISTEN
  // path) with a fixed tiny index entry. Collision risk is negligible
  // (SHA-256); two genuinely different changes colliding would only
  // collapse one replay entry, never a live delivery.
  // DELETE is keyed on the row id only: the REST write path emits the
  // full old row while the trigger emits just {id} for a big row, so a
  // content-based key would never match. One row cannot be deleted
  // twice, so the id alone is a safe key.
  // UPDATE is keyed on the new row only: the REST path may not know
  // the old row (upsert-update), while the trigger always sends it —
  // a content-based key on old_row would never match. Two different
  // updates to the same row still differ in the new row, so both are
  // delivered; only byte-identical updates collapse (accepted: the
  // client already holds that exact state).
  const canonicalJson = JSON.stringify(
    change.event === "DELETE"
      ? {
          project: change.project,
          table: change.table,
          event: change.event,
          id: change.old_row?.id ?? change.row?.id ?? null,
        }
      : change.event === "UPDATE"
        ? {
            project: change.project,
            table: change.table,
            event: change.event,
            row: canonical(change.row),
          }
        : {
            project: change.project,
            table: change.table,
            event: change.event,
            row: canonical(change.row),
            old_row: canonical(change.old_row ?? null),
          },
  );
  return crypto.createHash("sha256").update(canonicalJson).digest("hex");
}

/** SQL LIKE pattern (%, _ wildcards) -> RegExp. */
function likeToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  let src = "^";
  for (const ch of pattern) {
    if (ch === "%") src += ".*";
    else if (ch === "_") src += ".";
    else src += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  src += "$";
  return new RegExp(src, caseInsensitive ? "i" : "");
}

/** One subscribe-filter comparison against a row value. A filter
 * parsed from the `not.` string form is negated as a whole. */
function matchesOneFilter(rowVal: unknown, f: SubFilter): boolean {
  const ok = matchesOneFilterInner(rowVal, f);
  return f.negated ? !ok : ok;
}

function matchesOneFilterInner(rowVal: unknown, f: SubFilter): boolean {
  const v = rowVal instanceof Date ? rowVal.toISOString() : rowVal;
  if (f.op === "is") {
    if (f.value === "null") return v === null || v === undefined;
    if (f.value === "not_null") return v !== null && v !== undefined;
    if (f.value === "true") return v === true;
    if (f.value === "false") return v === false;
    return false;
  }
  if (f.op === "in") {
    return (f.value as unknown[]).some((el) => valuesEqual(v, el));
  }
  if (f.op === "like" || f.op === "ilike") {
    if (typeof v !== "string" || typeof f.value !== "string") return false;
    return likeToRegExp(f.value, f.op === "ilike").test(v);
  }
  if (v === null || v === undefined || f.value === null || f.value === undefined) {
    return f.op === "eq" ? v === f.value : f.op === "ne" ? v !== f.value : false;
  }
  if (f.op === "eq") return valuesEqual(v, f.value);
  if (f.op === "ne") return !valuesEqual(v, f.value);
  const cmp = compareValues(v, f.value);
  if (cmp === null) return false;
  if (f.op === "gt") return cmp > 0;
  if (f.op === "gte") return cmp >= 0;
  if (f.op === "lt") return cmp < 0;
  if (f.op === "lte") return cmp <= 0;
  return false;
}

/** Loose equality: numbers compare numerically even when the filter
 * arrived as a string ("5" matches integer 5); otherwise strict. */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "string" && b.trim() !== "" && !Number.isNaN(Number(b))) {
    return a === Number(b);
  }
  if (typeof b === "number" && typeof a === "string" && a.trim() !== "" && !Number.isNaN(Number(a))) {
    return Number(a) === b;
  }
  if (typeof a === "boolean" && typeof b === "string") {
    return (b === "true") === a;
  }
  if (typeof b === "boolean" && typeof a === "string") {
    return (a === "true") === b;
  }
  return a === b;
}

/** -1/0/1, or null when the values are not comparable. */
function compareValues(a: unknown, b: unknown): number | null {
  const an = typeof a === "number" ? a : typeof a === "string" && a.trim() !== "" && !Number.isNaN(Number(a)) ? Number(a) : null;
  const bn = typeof b === "number" ? b : typeof b === "string" && b.trim() !== "" && !Number.isNaN(Number(b)) ? Number(b) : null;
  if (an !== null && bn !== null) return an < bn ? -1 : an > bn ? 1 : 0;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return null;
}

/**
 * Slice one replay page out of the rows just fetched. The caller
 * fetches `limit + 1` rows, so `rows.length > limit` means there is
 * another page. The cursor is the id of the last row ON THE PAGE —
 * the raw history id, taken BEFORE any subscribe filter thins the
 * page out — so a filtered page still advances the cursor past every
 * row it looked at, and the next page can neither repeat nor skip
 * a row.
 */
function pageHistory<T extends { id: number }>(
  rows: T[],
  limit: number,
): { page: T[]; hasMore: boolean; nextSince: number | null } {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    page,
    hasMore,
    nextSince: page.length > 0 ? page[page.length - 1].id : null,
  };
}

/** True when the change's row passes every subscribe filter (AND).
 * INSERT/UPDATE test `row`, DELETE tests `old_row`. */
function matchesSubFilters(filters: SubFilter[], change: ChangeEvent): boolean {
  if (filters.length === 0) return true;
  const row = change.event === "DELETE" ? change.old_row : change.row;
  if (!row) return false;
  return filters.every((f) => matchesOneFilter(row[f.column], f));
}

/** Column defs for one table (registry + implicit id/created_at),
 * for validating subscribe filters. */
async function getFilterDefs(ref: string, table: string): Promise<Map<string, ColumnDef>> {
  const { rows } = await pool.query(
    "SELECT columns FROM forge.project_tables WHERE project_ref = $1 AND table_name = $2",
    [ref, table],
  );
  if (rows.length === 0) throw new ApiError(404, `table not found: ${table}`);
  const cols = rows[0].columns as ColumnDef[];
  const defs = new Map<string, ColumnDef>(cols.map((c) => [c.name, c]));
  defs.set("id", { name: "id", type: "uuid", nullable: false });
  defs.set("created_at", { name: "created_at", type: "timestamp", nullable: false });
  return defs;
}

/**
 * Parse the `filter` field of a subscribe message into validated
 * SubFilters. Accepts one filter or an array of filters (AND), each
 * either an object {"column","op","value"} or a string
 * "column=op.value" (the `not.` prefix is accepted too:
 * "column=not.op.value" negates the comparison, like REST).
 * Columns are checked against the table registry and values against
 * the column type, exactly like REST filters.
 */
async function parseSubscribeFilters(
  ref: string,
  table: string,
  raw: unknown,
): Promise<SubFilter[]> {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  if (items.length === 0) return [];
  if (items.length > 10) throw badRequest("at most 10 subscribe filters");
  const defs = await getFilterDefs(ref, table);
  const out: SubFilter[] = [];
  for (const item of items) {
    let column: unknown;
    let op: unknown;
    let value: unknown;
    let negated = false;
    if (typeof item === "string") {
      const eq = item.indexOf("=");
      if (eq === -1) throw badRequest(`invalid subscribe filter: ${item}`);
      column = item.slice(0, eq);
      const parsed = parseFilter(item.slice(eq + 1));
      op = parsed.op;
      value = parsed.value;
      // The `not.` prefix (same as REST `?col=not.<op>.<val>`) negates
      // the whole comparison; carried on the filter, applied in
      // matchesOneFilter.
      negated = parsed.negated;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      column = obj.column;
      op = obj.op;
      value = obj.value;
    } else {
      throw badRequest("subscribe filter must be an object {column, op, value} or a string \"column=op.value\"");
    }
    if (typeof column !== "string" || !defs.has(column))
      throw badRequest(`unknown filter column: ${String(column)}`);
    if (typeof op !== "string" || !["eq", "ne", "gt", "gte", "lt", "lte", "like", "ilike", "in", "is"].includes(op))
      throw badRequest(`invalid filter op: ${String(op)}`);
    const col = defs.get(column)!;
    if (op === "in") {
      const arr = Array.isArray(value)
        ? value
        : typeof value === "string"
          ? splitInValues(value)
          : null;
      if (!arr) throw badRequest("in filter value must be an array or a comma-separated string");
      for (const el of arr) validateFilterValue(col, "eq", String(el));
      out.push({ column, op, value: arr, ...(negated ? { negated: true } : {}) });
    } else if (op === "is") {
      if (typeof value !== "string") throw badRequest("is filter value must be a string");
      validateFilterValue(col, "is", value);
      out.push({ column, op, value, ...(negated ? { negated: true } : {}) });
    } else if (value === null) {
      if (op !== "eq" && op !== "ne")
        throw badRequest("null filter value is only valid with eq/ne");
      out.push({ column, op, value: null, ...(negated ? { negated: true } : {}) });
    } else {
      validateFilterValue(col, op, String(value));
      out.push({ column, op, value, ...(negated ? { negated: true } : {}) });
    }
  }
  return out;
}

function send(ws: WebSocket, obj: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function isValidChannel(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length >= 1 &&
    name.length <= 64 &&
    /^[A-Za-z0-9_:.-]+$/.test(name)
  );
}

function isValidTable(name: unknown): name is string {
  return typeof name === "string" && /^[a-z0-9_]+$/.test(name);
}

/**
 * Resolve a WebSocket token to a project role, mirroring
 * requireProjectAccess in auth.ts (api key, anon key, console JWT,
 * end-user JWT). Returns "anon" when no token is given. Throws ApiError
 * (401) for an invalid token or a token for another project.
 */
async function verifyProjectToken(
  ref: string,
  token: unknown,
): Promise<{ role: ProjectRole; userId?: string }> {
  const project = await getProjectByRef(ref);
  if (token === undefined || token === null || token === "") return { role: "anon" };
  if (typeof token !== "string") throw new ApiError(401, "invalid token");
  if (token === project.apiKey) return { role: "service" };
  const byKey = await getProjectByApiKey(token);
  if (byKey && byKey.ref === ref) {
    return { role: byKey.apiKey === token ? "service" : "anon" };
  }
  try {
    const consolePayload = jwt.verify(token, config.forgeJwtSecret) as jwt.JwtPayload;
    if (consolePayload.sub) {
      const access = await getConsoleProjectAccess(String(consolePayload.sub), ref);
      if (access) {
        // Ban-check (Base Server item 1, celah A): WS melewati hook
        // Fastify, jadi cek banned harus di sini — pola
        // requireConsoleUserLive, tapi token datang dari pesan JSON,
        // bukan header Authorization.
        const { rows } = await pool.query(
          "SELECT banned FROM forge.console_users WHERE id = $1",
          [String(consolePayload.sub)],
        );
        if (rows.length === 0 || rows[0].banned)
          throw new ApiError(401, "account is disabled");
        return { role: "service" };
      }
    }
  } catch (err) {
    // ApiError dari cek banned di atas HARUS lolos — bukan kegagalan
    // verifikasi JWT yang boleh jatuh ke cabang end-user.
    if (err instanceof ApiError) throw err;
    // fall through to end-user JWT
  }
  try {
    const payload = jwt.verify(token, project.jwtSecret) as jwt.JwtPayload;
    if (payload.sub && payload.project === ref) {
      // Ban-check end-user (Base Server item 1, celah B): sesi yang
      // dicabut / pengguna yang di-ban harus ditolak meski JWT 7 hari
      // masih hidup — sama seperti requireEndUser di REST.
      await assertSessionLive(ref, String(payload.sid || ""));
      return { role: "authenticated", userId: String(payload.sub) };
    }
  } catch (err) {
    // ApiError dari assertSessionLive HARUS lolos — bukan kegagalan
    // verifikasi JWT yang boleh jatuh ke 401 generik.
    if (err instanceof ApiError) throw err;
    // fall through to 401
  }
  throw new ApiError(401, "invalid token for this project");
}

/** pg_notify's payload cap (see forge.notify_change()): changes whose
 * JSON exceeds this are truncated to the row id. */
const NOTIFY_TRUNCATE_BYTES = 7000;

/**
 * Mirror of forge.notify_change()'s truncation, applied to DELETE
 * changes: when the old row is too big for pg_notify, keep only its
 * id and mark truncated. The REST write path and the trigger then emit
 * the identical event, so dedup collapses them into one deterministic
 * delivery (instead of a race between a full and a truncated copy).
 */
function truncateDeleteForNotify(change: ChangeEvent): ChangeEvent {
  const wire = JSON.stringify({
    project: change.project,
    table: change.table,
    event: change.event,
    row: change.row,
    old_row: change.old_row ?? null,
  });
  if (Buffer.byteLength(wire, "utf8") <= NOTIFY_TRUNCATE_BYTES) return change;
  return {
    ...change,
    row: null,
    old_row: change.old_row?.id !== undefined ? { id: change.old_row.id } : null,
    truncated: true,
  };
}

/** Broadcast a change to every socket subscribed to that project+table.
 * The same change arrives twice in the normal flow (REST write-path
 * emit + Postgres trigger via LISTEN); the second copy inside the
 * dedup window is dropped, so each client sees it exactly once.
 * Subscriptions with filters only receive matching rows.
 *
 * Fase 3 item 17: delivery is recorded in history first, so the wire
 * message carries a global `seq` clients can replay from. Deliveries
 * are serialised through `changeChain` so the seq order matches the
 * broadcast order on this instance. The call stays synchronous (void)
 * for its callers in tables.ts/batch.ts — the work runs as a chained
 * promise — and a history failure never blocks the live delivery:
 * the change still goes out, just without a `seq`. */
let changeChain: Promise<unknown> = Promise.resolve();

export function broadcast(change: ChangeEvent): void {
  if (change.event === "DELETE") change = truncateDeleteForNotify(change);
  const key = dedupKey(change);
  const now = Date.now();
  const seenAt = recentBroadcasts.get(key);
  if (seenAt !== undefined && now - seenAt < DEDUP_WINDOW_MS) return;
  recentBroadcasts.set(key, now);
  if (recentBroadcasts.size > 1000) {
    for (const [k, t] of recentBroadcasts) {
      if (now - t >= DEDUP_WINDOW_MS) recentBroadcasts.delete(k);
    }
  }
  const task = changeChain.then(() =>
    deliverChange(change, key).catch((err) => {
      // A send to a dying socket must never break the chain (and
      // therefore every later delivery on this instance).
      // eslint-disable-next-line no-console
      console.error("[realtime] change delivery failed:", (err as Error).message);
    }),
  );
  changeChain = task.then(
    () => undefined,
    () => undefined,
  );
}

/** History insert + local delivery for one already-deduped change. */
async function deliverChange(change: ChangeEvent, dedupKeyValue: string): Promise<void> {
  let seq: number | undefined;
  try {
    seq = await recordChangeHistory(
      change.project,
      change.table,
      change.event,
      change.row,
      change.old_row ?? null,
      change.truncated === true,
      dedupKeyValue,
    );
  } catch (err) {
    // History must never break live realtime (e.g. migration 023 not
    // applied yet on an old DB): deliver without a seq; replay for
    // this message is simply unavailable.
    // eslint-disable-next-line no-console
    console.error("[realtime] history record failed, delivering without seq:", (err as Error).message);
  }
  const msg = JSON.stringify({
    type: "change",
    event: change.event,
    project: change.project,
    table: change.table,
    row: change.row,
    old_row: change.old_row ?? null,
    truncated: change.truncated === true,
    ...(seq !== undefined ? { seq } : {}),
  });
  for (const s of subs) {
    if (s.project === change.project && s.table === change.table && s.ws.readyState === WebSocket.OPEN) {
      if (!matchesSubFilters(s.filters, change)) continue;
      s.ws.send(msg);
    }
  }
  // Broadcast-from-database: the same change also goes to channel
  // "db:<table>" as a broadcast message (4.5) — with the same seq,
  // so a client on that channel replays from the same point.
  const dbChannel = `db:${change.table}`;
  const bc = JSON.stringify({
    type: "broadcast",
    channel: dbChannel,
    event: change.event,
    payload: { table: change.table, row: change.row, old_row: change.old_row ?? null, truncated: change.truncated === true },
    from: "database",
    ...(seq !== undefined ? { seq } : {}),
  });
  for (const m of members) {
    if (m.project === change.project && m.channel === dbChannel && m.ws.readyState === WebSocket.OPEN) {
      m.ws.send(bc);
    }
  }
}

/**
 * Handle a change that arrived via LISTEN/NOTIFY. When the trigger had
 * to truncate the payload (row > 7 KiB, over pg_notify's 8 KiB cap),
 * the row is refetched from the database so the client still receives
 * the full row instead of silently losing data. A DELETE cannot be
 * refetched — the old row is gone — so its truncated event (id only)
 * is delivered as-is; the id is all a DELETE subscriber needs.
 */
async function handleListenChange(change: ChangeEvent): Promise<void> {
  if (change.truncated === true && change.event !== "DELETE" && change.row?.id) {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM ${qi(`p_${change.project}`)}.${qi(change.table)} WHERE id = $1`,
        [change.row.id],
      );
      if (rows.length > 0) {
        change.row = rows[0] as Record<string, unknown>;
        change.truncated = false;
      }
    } catch {
      // Refetch failed (row already gone): deliver the truncated
      // event as-is — the client still learns the id and can retry.
    }
  }
  broadcast(change);
}

/** Full presence state of a channel: {clientId: state} for tracked members.
 * Local members plus remote members published by other instances via
 * the bus (Fase 3 item 17) — a sync shows everyone in the room. */
function presenceState(project: string, channel: string): Record<string, Record<string, unknown>> {
  const state: Record<string, Record<string, unknown>> = {};
  for (const [key, entry] of remotePresence) {
    const [p, c, clientId] = key.split("\0");
    if (p === project && c === channel) state[clientId] = entry.state;
  }
  for (const m of members) {
    if (m.project === project && m.channel === channel && m.presence) {
      state[m.clientId] = m.presence;
    }
  }
  return state;
}

/**
 * Deliver one broadcast room message to this instance's local members
 * of the channel (excluding `exceptWs`, the sender's socket when the
 * sender is local). Used both for a message received from a local
 * client and for one that arrived over the bus from another instance
 * (then exceptWs is null — the sender is not connected here).
 */
function deliverBroadcastLocal(
  project: string,
  channel: string,
  event: string,
  payload: unknown,
  from: string,
  seq: number | undefined,
  exceptWs: WebSocket | null,
): void {
  const out = JSON.stringify({
    type: "broadcast",
    channel,
    event,
    payload,
    from,
    ...(seq !== undefined ? { seq } : {}),
  });
  for (const m of members) {
    if (
      m.project === project &&
      m.channel === channel &&
      m.ws !== exceptWs &&
      m.ws.readyState === WebSocket.OPEN
    ) {
      m.ws.send(out);
    }
  }
}

/** Publish one presence event to the other instances via the bus. */
function publishPresence(
  project: string,
  channel: string,
  clientId: string,
  event: "join" | "leave" | "sync",
  state: Record<string, unknown> | null,
): void {
  void publishBus({
    v: 1,
    from_instance: INSTANCE_ID,
    kind: "presence",
    project,
    channel,
    client_id: clientId,
    event,
    state,
  }).catch((err) => {
    // eslint-disable-next-line no-console
    console.error("[realtime] presence bus publish failed:", (err as Error).message);
  });
}

/** Handle one bus message from another instance. */
async function handleBusMessage(msg: BusMessage): Promise<void> {
  busInstanceSeen.set(msg.from_instance, Date.now());
  if (msg.kind === "heartbeat") return;
  if (msg.kind === "broadcast") {
    let payload: unknown = msg.payload;
    if (msg.payload_truncated) {
      // Oversize payload: load the full message from history by seq.
      if (msg.seq === undefined) return;
      const row = await fetchHistoryById(msg.seq).catch(() => null);
      const stored = row?.payload as { payload?: unknown } | undefined;
      if (stored === undefined || stored.payload === undefined) return;
      payload = stored.payload;
    }
    deliverBroadcastLocal(msg.project, msg.channel, msg.event, payload, msg.from, msg.seq, null);
    return;
  }
  // Presence: merge into the remote map, then tell local members.
  const key = remotePresenceKey(msg.project, msg.channel, msg.client_id);
  if (msg.event === "leave" || msg.state === null) {
    remotePresence.delete(key);
  } else {
    remotePresence.set(key, { state: msg.state, instanceId: msg.from_instance });
  }
  if (msg.event === "sync") {
    broadcastPresence(msg.project, msg.channel, "sync");
  } else {
    broadcastPresence(msg.project, msg.channel, msg.event, msg.client_id, msg.state);
  }
}

/**
 * Drop remote presence whose instance has not been heard from (any bus
 * message, or its heartbeat) for over 60 s — that instance died
 * without publishing its leaves. Affected local channels get a fresh
 * sync so their members stop seeing ghosts.
 */
function pruneStaleRemotePresence(): void {
  const now = Date.now();
  const dead = new Set<string>();
  for (const [instanceId, seenAt] of busInstanceSeen) {
    if (now - seenAt > 60_000) dead.add(instanceId);
  }
  if (dead.size === 0) return;
  const affected = new Set<string>();
  for (const [key, entry] of remotePresence) {
    if (dead.has(entry.instanceId)) {
      remotePresence.delete(key);
      const [p, c] = key.split("\0");
      affected.add(`${p}\0${c}`);
    }
  }
  for (const instanceId of dead) busInstanceSeen.delete(instanceId);
  for (const scope of affected) {
    const [p, c] = scope.split("\0");
    broadcastPresence(p, c, "sync");
  }
}

function broadcastPresence(
  project: string,
  channel: string,
  event: "sync" | "join" | "leave",
  clientId?: string,
  state?: Record<string, unknown> | null,
): void {
  const sync = { type: "presence", channel, event: "sync", state: presenceState(project, channel) };
  for (const m of members) {
    if (m.project !== project || m.channel !== channel) continue;
    if (event === "sync") {
      send(m.ws, sync);
    } else {
      send(m.ws, { type: "presence", channel, event, client_id: clientId, state: state ?? null });
      send(m.ws, sync);
    }
  }
}

function removeMember(ws: WebSocket, project: string, channel: string): void {
  for (let i = members.length - 1; i >= 0; i--) {
    const m = members[i];
    if (m.ws === ws && m.project === project && m.channel === channel) {
      members.splice(i, 1);
      if (m.presence) {
        broadcastPresence(project, channel, "leave", m.clientId, m.presence);
        publishPresence(project, channel, m.clientId, "leave", null);
      } else broadcastPresence(project, channel, "sync");
    }
  }
}

function checkBroadcastBudget(ws: WebSocket): boolean {
  const now = Date.now();
  const entry = broadcastBudget.get(ws);
  if (!entry || now - entry.windowStart >= 60_000) {
    broadcastBudget.set(ws, { count: 1, windowStart: now });
    return true;
  }
  entry.count += 1;
  return entry.count <= 60;
}

export function attachRealtime(server: Server): void {
  const wss = new WebSocketServer({ server, path: "/realtime/v1", maxPayload: 1024 * 1024 });

  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      void (async () => {
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          send(ws, { type: "error", error: "invalid JSON" });
          return;
        }
        try {
          if (data.type === "ping") {
            send(ws, { type: "pong" });
            return;
          }

          if (data.type === "subscribe") {
            const project = String(data.project || "");
            const table = String(data.table || "");
            if (!project || !isValidTable(table)) {
              send(ws, { type: "error", error: "subscribe requires project and a valid table name" });
              return;
            }
            const { role } = await verifyProjectToken(project, data.token);
            // RLS authorization: a deny policy for this role blocks the
            // subscription, exactly like a denied REST read.
            await checkPolicy(project, table, role, "select");
            // Server-side row filters (validated against the table
            // registry; unknown table -> 404, bad filter -> 400).
            const filters = await parseSubscribeFilters(project, table, data.filter);
            subs.push({ ws, project, table, role, filters });
            send(ws, { type: "subscribed", project, table, filter: filters });
            return;
          }

          if (data.type === "unsubscribe") {
            const project = String(data.project || "");
            const table = String(data.table || "");
            for (let i = subs.length - 1; i >= 0; i--) {
              if (subs[i].ws === ws && subs[i].project === project && subs[i].table === table) {
                subs.splice(i, 1);
              }
            }
            return;
          }

          if (data.type === "join") {
            const project = String(data.project || "");
            const channel = data.channel;
            if (!project || !isValidChannel(channel)) {
              send(ws, { type: "error", error: "join requires project and a valid channel name" });
              return;
            }
            const { role } = await verifyProjectToken(project, data.token);
            if ((channel as string).startsWith("private:") && role === "anon") {
              send(ws, {
                type: "error",
                error: "channel is private: join requires an authenticated token (end-user JWT, project API key, or console JWT)",
              });
              return;
            }
            const clientId =
              typeof data.client_id === "string" && data.client_id
                ? String(data.client_id).slice(0, 64)
                : crypto.randomBytes(8).toString("hex");
            // Re-joining the same channel replaces the old membership.
            removeMember(ws, project, channel as string);
            members.push({ ws, project, channel: channel as string, role, clientId, presence: null });
            send(ws, { type: "joined", project, channel, client_id: clientId });
            send(ws, {
              type: "presence",
              channel,
              event: "sync",
              state: presenceState(project, channel as string),
            });
            return;
          }

          if (data.type === "leave") {
            const project = String(data.project || "");
            const channel = String(data.channel || "");
            if (project && channel) removeMember(ws, project, channel);
            return;
          }

          if (data.type === "broadcast") {
            const project = String(data.project || "");
            const channel = String(data.channel || "");
            const member = members.find(
              (m) => m.ws === ws && m.project === project && m.channel === channel,
            );
            if (!member) {
              send(ws, { type: "error", error: "broadcast requires joining the channel first" });
              return;
            }
            if (!checkBroadcastBudget(ws)) {
              send(ws, { type: "error", error: "broadcast rate limit exceeded (60/minute)" });
              return;
            }
            const event = typeof data.event === "string" ? data.event.slice(0, 64) : "message";
            const payload = data.payload ?? null;
            // Fase 3 item 17: record first (the seq), deliver to local
            // members, then fan out to the other instances over the
            // bus. A history failure never blocks the live delivery.
            let seq: number | undefined;
            try {
              seq = await recordBroadcastHistory(project, channel, event, payload, member.clientId);
            } catch (err) {
              // eslint-disable-next-line no-console
              console.error("[realtime] broadcast history failed, delivering without seq:", (err as Error).message);
            }
            deliverBroadcastLocal(project, channel, event, payload, member.clientId, seq, ws);
            void publishBus({
              v: 1,
              from_instance: INSTANCE_ID,
              kind: "broadcast",
              ...(seq !== undefined ? { seq } : {}),
              project,
              channel,
              event,
              payload,
              from: member.clientId,
            }).catch((err) => {
              // eslint-disable-next-line no-console
              console.error("[realtime] broadcast bus publish failed:", (err as Error).message);
            });
            return;
          }

          if (data.type === "track") {
            const project = String(data.project || "");
            const channel = String(data.channel || "");
            const member = members.find(
              (m) => m.ws === ws && m.project === project && m.channel === channel,
            );
            if (!member) {
              send(ws, { type: "error", error: "track requires joining the channel first" });
              return;
            }
            const state =
              data.state && typeof data.state === "object" && !Array.isArray(data.state)
                ? (data.state as Record<string, unknown>)
                : null;
            const wasTracked = member.presence !== null;
            const isNew = !wasTracked && state !== null;
            member.presence = state;
            broadcastPresence(project, channel, isNew ? "join" : "sync", member.clientId, state);
            // Fase 3 item 17: presence travels to the other instances
            // too, so the room sees everyone, not just local members.
            if (isNew) publishPresence(project, channel, member.clientId, "join", state);
            else if (state === null && wasTracked)
              publishPresence(project, channel, member.clientId, "leave", null);
            else publishPresence(project, channel, member.clientId, "sync", state);
            return;
          }

          if (data.type === "replay") {
            // Fase 3 item 17: "what did I miss since <seq>?" — for a
            // table the socket must already be subscribed to (with its
            // filters applied), for a channel it must already be a
            // member. `since` is exclusive, oldest first, paginated
            // (Fase 4 item 7): `limit` defaults to 100 and clamps to
            // 1000; the answer carries `has_more` + `next_since` so
            // the client can walk the next page with
            // `since: next_since`.
            const project = String(data.project || "");
            const since = data.since;
            if (!project || typeof since !== "number" || !Number.isInteger(since) || since < 0) {
              send(ws, { type: "error", error: "replay requires project and a non-negative integer since" });
              return;
            }
            const limit = clampReplayLimit(data.limit);
            const { role } = await verifyProjectToken(project, data.token);
            void role;
            if (typeof data.table === "string" && data.table) {
              const table = data.table;
              if (!isValidTable(table)) {
                send(ws, { type: "error", error: "replay requires a valid table name" });
                return;
              }
              const sub = subs.find(
                (s) => s.ws === ws && s.project === project && s.table === table,
              );
              if (!sub) {
                send(ws, { type: "error", error: "replay requires subscribing to the table first" });
                return;
              }
              // Fetch one row past the page: that extra row is the
              // has_more signal, it is never sent itself.
              const rows = await fetchHistory(project, "change", table, since, limit + 1);
              const { page, hasMore, nextSince } = pageHistory(rows, limit);
              const messages = page
                .map((r) => {
                  const p = r.payload as {
                    event?: string;
                    row?: Record<string, unknown> | null;
                    old_row?: Record<string, unknown> | null;
                    truncated?: boolean;
                  };
                  return {
                    type: "change",
                    event: p.event ?? r.event,
                    project,
                    table,
                    row: p.row ?? null,
                    old_row: p.old_row ?? null,
                    truncated: p.truncated === true,
                    seq: r.id,
                  };
                })
                // The live subscription's filters apply to replays too.
                .filter((m) =>
                  matchesSubFilters(sub.filters, {
                    project,
                    table,
                    event: m.event,
                    row: m.row,
                    old_row: m.old_row,
                  }),
                );
              send(ws, { type: "replay", project, table, since, messages, has_more: hasMore, next_since: nextSince, limit });
              return;
            }
            if (typeof data.channel === "string" && data.channel) {
              const channel = data.channel;
              if (!isValidChannel(channel)) {
                send(ws, { type: "error", error: "replay requires a valid channel name" });
                return;
              }
              const member = members.find(
                (m) => m.ws === ws && m.project === project && m.channel === channel,
              );
              if (!member) {
                send(ws, { type: "error", error: "replay requires joining the channel first" });
                return;
              }
              const rows = await fetchHistory(project, "broadcast", channel, since, limit + 1);
              const { page, hasMore, nextSince } = pageHistory(rows, limit);
              const messages = page.map((r) => {
                const p = r.payload as { event?: string; payload?: unknown; from?: string };
                return {
                  type: "broadcast",
                  channel,
                  event: p.event ?? r.event,
                  payload: p.payload ?? null,
                  from: p.from ?? "",
                  seq: r.id,
                };
              });
              send(ws, { type: "replay", project, channel, since, messages, has_more: hasMore, next_since: nextSince, limit });
              return;
            }
            send(ws, { type: "error", error: "replay requires table or channel" });
            return;
          }

          send(ws, { type: "error", error: "unknown message type" });
        } catch (err) {
          // RLS denials (403) and bad tokens (401) arrive here as
          // ApiError — surface the real reason, not a bare 500.
          if (err instanceof ApiError) {
            send(ws, { type: "error", error: err.message, status: err.status });
            return;
          }
          send(ws, { type: "error", error: (err as Error).message || "internal error" });
        }
      })();
    });

    ws.on("close", () => {
      broadcastBudget.delete(ws);
      for (let i = subs.length - 1; i >= 0; i--) {
        if (subs[i].ws === ws) subs.splice(i, 1);
      }
      // Leaving a channel with tracked presence notifies the rest —
      // locally and, via the bus, on the other instances too.
      const left: Array<{ project: string; channel: string; clientId: string; presence: Record<string, unknown> | null }> = [];
      for (let i = members.length - 1; i >= 0; i--) {
        const m = members[i];
        if (m.ws === ws) {
          left.push({ project: m.project, channel: m.channel, clientId: m.clientId, presence: m.presence });
          members.splice(i, 1);
        }
      }
      for (const { project, channel, clientId, presence } of left) {
        broadcastPresence(project, channel, "sync");
        if (presence) publishPresence(project, channel, clientId, "leave", null);
      }
    });
  });

  // Postgres LISTEN/NOTIFY feed. If it fails, writes still broadcast
  // directly from the write path (fallback), so events still arrive —
  // and broadcast()'s dedup keeps the two paths from double-delivering
  // when both are live.
  if (!listenStarted) {
    listenStarted = true;
    startListener((change) => {
      void handleListenChange(change);
    }).catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[realtime] LISTEN failed, using write-path fallback only:", err.message);
    });
    // Fase 3 item 17 — cross-instance bus (broadcast + presence).
    // One listener per process; startBusListener itself guards
    // double-start, and reconnects on its own after a drop.
    startBusListener((msg) => {
      void handleBusMessage(msg).catch((err) => {
        // eslint-disable-next-line no-console
        console.error("[realtime] bus message handling failed:", (err as Error).message);
      });
    }).catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[realtime] bus LISTEN failed, cross-instance broadcast/presence off:", err.message);
    });
    // Heartbeat so other instances can tell a dead instance's remote
    // presence from a live one (pruned after 60 s of silence).
    const heartbeat = setInterval(() => {
      void publishBus({ v: 1, from_instance: INSTANCE_ID, kind: "heartbeat" }).catch(() => undefined);
    }, 20_000);
    heartbeat.unref?.();
    const pruneTimer = setInterval(() => {
      pruneStaleRemotePresence();
      void pruneHistory().catch((err) => {
        // eslint-disable-next-line no-console
        console.error("[realtime] history prune failed:", (err as Error).message);
      });
    }, 10 * 60_000);
    pruneTimer.unref?.();
    // Prune stale remote presence more often than the 60 s expiry so
    // ghosts disappear promptly after an instance dies.
    const presencePruneTimer = setInterval(pruneStaleRemotePresence, 30_000);
    presencePruneTimer.unref?.();
  }
}
