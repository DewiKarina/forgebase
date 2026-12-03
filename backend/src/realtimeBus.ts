import * as crypto from "crypto";
import { Client } from "pg";
import { pool } from "./db";
import { config } from "./env";

/**
 * Realtime bus (Fase 3 item 17): the cross-instance transport for
 * ForgeBase realtime, plus the history store that powers reconnect
 * replay.
 *
 * TRANSPORT — Postgres NOTIFY/LISTEN, channel `forge_realtime_bus`.
 * No Redis, no new paid service: every ForgeBase deploy already has
 * the Postgres this backend runs on (Railway included), and LISTEN /
 * NOTIFY is the mechanism this codebase already uses for Postgres
 * Changes (`forge_changes`, see db.ts). A second channel carries what
 * the first one cannot:
 *   - broadcast room messages: a client on instance A sends to a
 *     room; instance A delivers to its local members, records the
 *     message in history, then pg_notify's every other instance,
 *     which deliver to their local members. Before this, a broadcast
 *     only ever reached members on the sender's instance.
 *   - presence events (track/join/leave) + heartbeats, so presence
 *     state is merged across instances instead of per-process.
 * Table changes need NO bus message: the `forge_changes` trigger
 * already notifies every instance's LISTEN connection, so each
 * instance delivers changes to its own subscribers directly.
 *
 * WHY NOT REDIS: it would be a second stateful service to provision,
 * pay for, and keep in sync on Railway/Render, for a fan-out Postgres
 * already does. If a deploy ever outgrows pg_notify (throughput in
 * the tens of thousands of messages/s, or payloads routinely over
 * 8 KiB), the swap point is exactly this module: `publishBus` /
 * `startBusListener` are the only two functions that touch the
 * transport; history (`forge.realtime_history`) is transport-neutral.
 *
 * HISTORY — table `forge.realtime_history` (migration 023). `id`
 * (BIGSERIAL) is the global message sequence: a client that remembers
 * the highest `seq` it saw asks for `id > seq` and gets exactly what
 * it missed, in order, with no duplicates (see `replay` in
 * realtime.ts and the SDK's lastSeq tracking). Inserts are serialised
 * through one promise chain per process so the sequence order matches
 * the delivery order on that instance.
 *
 * LARGE PAYLOADS — pg_notify caps a payload at 8000 bytes. A bus
 * message whose JSON exceeds ~6.5 KiB is published with its payload
 * stripped (`payload: null, payload_truncated: true`); receivers load
 * the full payload from history by `seq` (the history row is written
 * before the notify is published, so it is always visible by then).
 *
 * This module owns no sockets: realtime.ts registers the delivery
 * callback via `startBusListener` and calls `publishBus` /
 * `record*History` / `fetchHistory`. It never imports realtime.ts
 * (no import cycle).
 */

export const BUS_CHANNEL = "forge_realtime_bus";
/** Publish payloads bigger than this inline as a history lookup. */
export const BUS_MAX_INLINE_BYTES = 6500;
/** A replay answer carries at most this many messages by default. */
export const REPLAY_LIMIT = 100;
/** A replay answer never carries more than this many messages;
 * a client asking for more is clamped to this (never an error). */
export const REPLAY_MAX_LIMIT = 1000;

/**
 * Normalise a client-supplied replay `limit`: non-numeric or
 * non-integer values fall back to the default (100), values below 1
 * become 1, values above REPLAY_MAX_LIMIT are clamped to 1000.
 * The default keeps old clients (which send no `limit`) on exactly
 * the old behaviour.
 */
export function clampReplayLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit) || !Number.isInteger(limit)) {
    return REPLAY_LIMIT;
  }
  if (limit < 1) return 1;
  if (limit > REPLAY_MAX_LIMIT) return REPLAY_MAX_LIMIT;
  return limit;
}
/** History rows older than this are pruned (see pruneHistory). */
export const HISTORY_RETENTION_HOURS = 24;
/** …and at most this many rows are kept per (project, kind, scope). */
export const HISTORY_MAX_PER_SCOPE = 1000;

/** Stable id of this process, so an instance ignores its own notifies
 * (pg_notify delivers to every LISTENer, including the publisher). */
export const INSTANCE_ID: string = crypto.randomUUID();

export interface HistoryRow {
  id: number;
  project: string;
  kind: "change" | "broadcast";
  scope: string;
  event: string;
  /** change: {event,row,old_row,truncated}; broadcast: {event,payload,from}. */
  payload: Record<string, unknown>;
}

export type BusMessage =
  | {
      v: 1;
      from_instance: string;
      kind: "broadcast";
      seq?: number;
      project: string;
      channel: string;
      event: string;
      /** null when payload_truncated (receiver loads it by seq). */
      payload: unknown;
      payload_truncated?: boolean;
      from: string;
    }
  | {
      v: 1;
      from_instance: string;
      kind: "presence";
      project: string;
      channel: string;
      client_id: string;
      event: "join" | "leave" | "sync";
      state: Record<string, unknown> | null;
    }
  | { v: 1; from_instance: string; kind: "heartbeat" };

function needsSsl(url: string): boolean {
  if (process.env.DATABASE_SSL === "true") return true;
  try {
    const u = new URL(url);
    if (u.searchParams.get("sslmode") === "require") return true;
    if (u.hostname.endsWith(".render.com") || u.hostname.endsWith(".onrender.com")) return true;
  } catch {
    /* ignore malformed URL; pool will surface the real error */
  }
  return false;
}

/** Serialise all history inserts in this process (insert order =
 * delivery order, and the ON CONFLICT race between instances stays
 * a plain unique-violation-free no-op). */
let historyChain: Promise<unknown> = Promise.resolve();
function enqueueHistory<T>(fn: () => Promise<T>): Promise<T> {
  const run = historyChain.then(fn, fn);
  historyChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Normalise a dedup key before it touches Postgres: anything longer
 * than a SHA-256 hex digest (64 chars) is hashed down to one. The
 * `dedup_key` unique index is a btree with a 2704-byte tuple limit —
 * a raw content key (the full row JSON, see dedupKey() in realtime.ts
 * before the hash fix) overflows it for big rows and the history
 * insert fails. Hashing here is defence in depth: realtime.ts already
 * hashes, but no future caller can reintroduce the overflow by
 * passing a long key straight to this module.
 */
function normaliseDedupKey(key: string): string {
  if (key.length <= 64) return key;
  return crypto.createHash("sha256").update(key).digest("hex");
}

/**
 * Record a table change; returns its history id (the `seq` clients
 * see on the wire). Every instance records the same change (LISTEN
 * + REST write path), so the insert is ON CONFLICT DO NOTHING on the
 * canonical dedup key and the losers read back the winner's id.
 * The caller must already have applied the live dedup window, so a
 * duplicate call inside one process never reaches this function
 * twice for the same change.
 */
export function recordChangeHistory(
  project: string,
  table: string,
  event: string,
  row: Record<string, unknown> | null,
  oldRow: Record<string, unknown> | null,
  truncated: boolean,
  dedupKey: string,
): Promise<number> {
  return enqueueHistory(async () => {
    const key = normaliseDedupKey(dedupKey);
    const payload = { event, row, old_row: oldRow ?? null, truncated };
    const { rows } = await pool.query(
      `INSERT INTO forge.realtime_history (project, kind, scope, event, payload, dedup_key)
       VALUES ($1, 'change', $2, $3, $4::jsonb, $5)
       ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [project, table, event, JSON.stringify(payload), key],
    );
    // node-postgres returns BIGINT (BIGSERIAL id) as a string — coerce
    // to a JSON number: the wire `seq` MUST be numeric, or the SDK's
    // seq tracking and the `replay ... since` check (both numeric)
    // silently never match. Safe: ids stay far below 2^53.
    if (rows.length > 0) return Number(rows[0].id);
    const existing = await pool.query(
      "SELECT id FROM forge.realtime_history WHERE dedup_key = $1",
      [key],
    );
    if (existing.rows.length > 0) return Number(existing.rows[0].id);
    // The row vanished between the conflict and the select (pruned in
    // the same instant): re-insert under a fresh key so the caller
    // still gets a seq instead of failing the live delivery.
    const retry = await pool.query(
      `INSERT INTO forge.realtime_history (project, kind, scope, event, payload, dedup_key)
       VALUES ($1, 'change', $2, $3, $4::jsonb, $5)
       ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [project, table, event, JSON.stringify(payload), normaliseDedupKey(`${key}#${Date.now()}`)],
    );
    if (retry.rows.length > 0) return Number(retry.rows[0].id);
    throw new Error("realtime history insert failed");
  });
}

/**
 * Record a broadcast room message; returns its history id. Only the
 * instance that received the message from the sending client records
 * it (dedup_key NULL), so there is no cross-instance race here.
 */
export function recordBroadcastHistory(
  project: string,
  channel: string,
  event: string,
  payload: unknown,
  from: string,
): Promise<number> {
  return enqueueHistory(async () => {
    const { rows } = await pool.query(
      `INSERT INTO forge.realtime_history (project, kind, scope, event, payload, dedup_key)
       VALUES ($1, 'broadcast', $2, $3, $4::jsonb, NULL)
       RETURNING id`,
      [project, channel, event, JSON.stringify({ event, payload, from })],
    );
    return Number(rows[0].id);
  });
}

/** Messages for one scope with id > `since`, oldest first. */
export async function fetchHistory(
  project: string,
  kind: "change" | "broadcast",
  scope: string,
  since: number,
  limit: number = REPLAY_LIMIT,
): Promise<HistoryRow[]> {
  const { rows } = await pool.query(
    `SELECT id, project, kind, scope, event, payload
       FROM forge.realtime_history
      WHERE project = $1 AND kind = $2 AND scope = $3 AND id > $4
      ORDER BY id ASC LIMIT $5`,
    [project, kind, scope, since, limit],
  );
  // BIGINT id arrives as a string from node-postgres — see above.
  return (rows as HistoryRow[]).map((r) => ({ ...r, id: Number(r.id) }));
}

/** One history row by id (large-payload bus lookup). */
export async function fetchHistoryById(id: number): Promise<HistoryRow | null> {
  const { rows } = await pool.query(
    "SELECT id, project, kind, scope, event, payload FROM forge.realtime_history WHERE id = $1",
    [id],
  );
  const row = rows[0] as HistoryRow | undefined;
  return row ? { ...row, id: Number(row.id) } : null;
}

/**
 * Retention: drop rows older than HISTORY_RETENTION_HOURS, and anything
 * beyond the newest HISTORY_MAX_PER_SCOPE rows per (project, kind,
 * scope). Runs on a timer from attachRealtime; safe to run on every
 * instance at once (plain DELETEs, no locking beyond the rows).
 */
export async function pruneHistory(): Promise<void> {
  await pool.query(
    "DELETE FROM forge.realtime_history WHERE created_at < now() - ($1 || ' hours')::interval",
    [String(HISTORY_RETENTION_HOURS)],
  );
  await pool.query(
    `DELETE FROM forge.realtime_history WHERE id IN (
       SELECT id FROM (
         SELECT id, row_number() OVER (
           PARTITION BY project, kind, scope ORDER BY id DESC
         ) AS rn FROM forge.realtime_history
       ) s WHERE rn > $1
     )`,
    [HISTORY_MAX_PER_SCOPE],
  );
}

/**
 * Publish one bus message to every instance (including this one —
 * the listener drops our own). Oversize payloads are stripped here
 * (see the module header); receivers load them by `seq`.
 */
export async function publishBus(msg: BusMessage): Promise<void> {
  let wire: BusMessage = msg;
  const text = JSON.stringify(msg);
  if (Buffer.byteLength(text, "utf8") > BUS_MAX_INLINE_BYTES && msg.kind === "broadcast") {
    wire = { ...msg, payload: null, payload_truncated: true };
  }
  await pool.query("SELECT pg_notify($1, $2)", [BUS_CHANNEL, JSON.stringify(wire)]);
}

// --- LISTEN side ---------------------------------------------------------

let busClient: Client | null = null;
let busStarted = false;

export function closeBusListener(): Promise<void> {
  const c = busClient;
  busClient = null;
  return c ? c.end().catch(() => undefined) : Promise.resolve();
}

/**
 * LISTEN on the bus channel and invoke `onBus` for messages from
 * OTHER instances. Reconnects after 5 s on connection loss, like
 * db.ts startListener (writes keep flowing via the REST path while
 * the listener is down; missed bus messages are recovered by the
 * client's replay, not by this listener).
 */
export async function startBusListener(onBus: (msg: BusMessage) => void): Promise<void> {
  if (busStarted) return;
  busStarted = true;
  const sslOptions = needsSsl(config.databaseUrl) ? { ssl: { rejectUnauthorized: false } } : {};
  const client = new Client({ connectionString: config.databaseUrl, ...sslOptions });
  client.on("error", (err) => {
    // eslint-disable-next-line no-console
    console.error("[realtime-bus] LISTEN connection error:", err.message);
    busClient = null;
    busStarted = false;
    setTimeout(() => startBusListener(onBus).catch(() => undefined), 5000);
  });
  await client.connect();
  client.on("notification", (n) => {
    if (n.channel !== BUS_CHANNEL || !n.payload) return;
    try {
      const msg = JSON.parse(n.payload) as BusMessage;
      if (!msg || typeof msg !== "object" || msg.v !== 1) return;
      // Our own notify comes back to us too — drop it; we already
      // delivered locally before publishing.
      if (msg.from_instance === INSTANCE_ID) return;
      onBus(msg);
    } catch {
      // ignore malformed payloads
    }
  });
  await client.query(`LISTEN ${BUS_CHANNEL}`);
  busClient = client;
  // eslint-disable-next-line no-console
  console.log("[realtime-bus] LISTEN forge_realtime_bus active");
}
