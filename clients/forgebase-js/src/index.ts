/**
 * forgebase-js — the JavaScript client for ForgeBase.
 *
 * Dependency-free: uses the global `fetch` and `WebSocket` (Node 20+ and
 * browsers). Every method returns `{ data, error }` in the supabase-js
 * style — `error` is null on success, so callers never need try/catch
 * for ordinary API failures.
 *
 * ```ts
 * import { createClient } from 'forgebase-js';
 * const fb = createClient('http://localhost:3000', 'fbk_...');
 * const { data: user } = await fb.auth.signUp({ email, password });
 * const { data: todos } = await fb.from('todos').select().eq('done', false);
 * ```
 */

export interface FbError {
  message: string;
  status?: number;
}

export type FbResult<T> = { data: T | null; error: FbError | null };

function ok<T>(data: T): FbResult<T> {
  return { data, error: null };
}
function fail<T>(message: string, status?: number): FbResult<T> {
  return { data: null, error: { message, status } };
}

/**
 * Shape the backend's RPC rows (`{ data: [...] }`, one object per row,
 * one key per output column) into what `rpc()` returns: `null` for a
 * `void` function (`{ ok: true }` and no `data`), the single value for
 * a one-row one-column result, an array of plain values when every row
 * has exactly one column (scalar SETOF), and the row objects unchanged
 * otherwise (multi-column SETOF/TABLE).
 */
function unwrapRpcRows(body: { data?: unknown[]; ok?: boolean } | null | undefined): unknown {
  if (!body || body.data === undefined) return null;
  const rows = Array.isArray(body.data) ? body.data : [];
  const singleColumn = rows.every(
    (r) => r !== null && typeof r === "object" && Object.keys(r as Record<string, unknown>).length === 1,
  );
  if (!singleColumn) return rows;
  const values = rows.map((r) => (r as Record<string, unknown>)[Object.keys(r as Record<string, unknown>)[0]]);
  return rows.length === 1 ? values[0] : values;
}

export interface AuthUser {
  id: string;
  email: string;
  created_at?: string;
  banned?: boolean;
  metadata?: Record<string, unknown>;
  last_sign_in_at?: string | null;
}

export interface Session {
  token: string;
  user: AuthUser;
}

interface ClientState {
  baseUrl: string;
  apiKey: string | null;
  consoleToken: string | null;
  userToken: string | null;
  /** Project ref — every project-scoped URL is built from this. */
  ref: string;
  /** Called whenever the user session changes (login/logout/refresh). */
  onAuthStateChange: ((session: Session | null) => void) | null;
}

async function request<T>(
  state: ClientState,
  path: string,
  init: RequestInit & { token?: "user" | "console" | "apikey" | "none" } = {},
): Promise<FbResult<T>> {
  const { token = "apikey", ...fetchInit } = init;
  const headers = new Headers(fetchInit.headers);
  // Do not force a JSON Content-Type on FormData — the runtime must set
  // the multipart boundary itself, or the server cannot parse the upload.
  if (!headers.has("Content-Type") && fetchInit.body && !(fetchInit.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }
  if (token === "user" && state.userToken) {
    headers.set("Authorization", `Bearer ${state.userToken}`);
  } else if (token === "console" && state.consoleToken) {
    headers.set("Authorization", `Bearer ${state.consoleToken}`);
  } else if (token === "apikey" && state.apiKey) {
    headers.set("apikey", state.apiKey);
  }
  let res: Response;
  try {
    res = await fetch(`${state.baseUrl}${path}`, { ...fetchInit, headers });
  } catch (err) {
    return fail(`network error: ${(err as Error).message}`);
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const msg =
      (body as { error?: string } | null)?.error ||
      (typeof body === "string" ? body : "") ||
      `request failed with HTTP ${res.status}`;
    return fail(msg, res.status);
  }
  return ok(body as T);
}

/** PostgREST-style filter operators, mapped to ForgeBase's `col=op.val`. */
const FILTER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "like"] as const;
type FilterOp = (typeof FILTER_OPS)[number];

export interface TableRow {
  [column: string]: unknown;
}

export interface TableList<T = TableRow> {
  data: T[];
  count: number;
}

export class QueryBuilder<T = TableRow> {
  private filters: string[] = [];
  private orders: string[] = [];
  private selectCols: string | null = null;
  private limitN: number | null = null;
  private offsetN: number | null = null;
  /** Set by update()/delete() — filters chained after them apply, then awaiting runs the write (supabase-js style). */
  private pending: { kind: "update"; patch: Partial<T> } | { kind: "delete" } | null = null;

  constructor(
    private state: ClientState,
    private table: string,
  ) {}

  select(columns = "*"): this {
    this.selectCols = columns;
    return this;
  }

  eq(column: string, value: unknown): this {
    return this.filter("eq", column, value);
  }
  neq(column: string, value: unknown): this {
    return this.filter("neq", column, value);
  }
  gt(column: string, value: unknown): this {
    return this.filter("gt", column, value);
  }
  gte(column: string, value: unknown): this {
    return this.filter("gte", column, value);
  }
  lt(column: string, value: unknown): this {
    return this.filter("lt", column, value);
  }
  lte(column: string, value: unknown): this {
    return this.filter("lte", column, value);
  }
  like(column: string, value: string): this {
    return this.filter("like", column, value);
  }
  order(column: string, opts: { ascending?: boolean } = {}): this {
    this.orders.push(`${column}.${opts.ascending === false ? "desc" : "asc"}`);
    return this;
  }
  limit(n: number): this {
    this.limitN = n;
    return this;
  }
  offset(n: number): this {
    this.offsetN = n;
    return this;
  }

  private filter(op: FilterOp, column: string, value: unknown): this {
    this.filters.push(`${column}=${op}.${encodeURIComponent(String(value))}`);
    return this;
  }

  private queryString(): string {
    const q = new URLSearchParams();
    if (this.selectCols && this.selectCols !== "*") q.set("select", this.selectCols);
    if (this.limitN !== null) q.set("limit", String(this.limitN));
    if (this.offsetN !== null) q.set("offset", String(this.offsetN));
    if (this.orders.length > 0) q.set("order", this.orders.join(","));
    const extra = this.filters.join("&");
    const base = q.toString();
    return [base, extra].filter(Boolean).join("&");
  }

  private url(idFilter?: string): string {
    const qs = this.queryString();
    const id = idFilter ? (qs ? `&${idFilter}` : idFilter) : "";
    return `/api/v1/${this.state.ref}/tables/${this.table}${qs || id ? `?${qs}${id}` : ""}`;
  }

  /** Run the built SELECT. */
  async execute(): Promise<FbResult<TableList<T>>> {
    return request<TableList<T>>(this.state, this.url());
  }

  /** Insert one row (or an array of rows). */
  async insert(row: Partial<T> | Array<Partial<T>>): Promise<FbResult<T | T[]>> {
    return request<T | T[]>(this.state, `/api/v1/${this.state.ref}/tables/${this.table}`, {
      method: "POST",
      body: JSON.stringify(row),
    });
  }

  /** Update rows matching the filters chained after this call. Await the builder to run it. */
  update(patch: Partial<T>): this {
    this.pending = { kind: "update", patch };
    return this;
  }

  /** Delete rows matching the filters chained after this call. Await the builder to run it. */
  delete(): this {
    this.pending = { kind: "delete" };
    return this;
  }

  private runUpdate(): Promise<FbResult<T[]>> {
    const patch = (this.pending as { kind: "update"; patch: Partial<T> }).patch;
    return request<T[]>(this.state, `/api/v1/${this.state.ref}/tables/${this.table}?${this.queryString()}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  private runDelete(): Promise<FbResult<{ deleted?: number }>> {
    return request<{ deleted?: number }>(
      this.state,
      `/api/v1/${this.state.ref}/tables/${this.table}?${this.queryString()}`,
      { method: "DELETE" },
    );
  }

  /** Convenience: select a single row by id (first match, or null). */
  async single(): Promise<FbResult<T | null>> {
    const { data, error } = await this.limit(1).execute();
    if (error) return fail<T | null>(error.message, error.status);
    return ok(data && data.data.length > 0 ? data.data[0] : null);
  }

  /**
   * Convenience: await the builder directly. Runs the SELECT, or the
   * pending update/delete when update()/delete() was called first.
   */
  then<TResult1 = FbResult<TableList<T> | T[] | { deleted?: number }>, TResult2 = never>(
    onfulfilled?: (
      value: FbResult<TableList<T> | T[] | { deleted?: number }>,
    ) => TResult1 | PromiseLike<TResult1>,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    const run: Promise<FbResult<TableList<T> | T[] | { deleted?: number }>> = this.pending?.kind === "update"
      ? this.runUpdate()
      : this.pending?.kind === "delete"
        ? this.runDelete()
        : this.execute();
    return run.then(onfulfilled, onrejected);
  }
}

export class StorageBucket {
  constructor(
    private state: ClientState,
    private bucket: string,
  ) {}

  async list(): Promise<FbResult<Array<{ name: string; size?: number; mime?: string }>>> {
    return request(this.state, `/storage/v1/${this.state.ref}/buckets/${this.bucket}/files`);
  }

  /** Upload a file. `content` may be a string, Buffer, Blob, or Uint8Array. */
  async upload(
    path: string,
    content: string | Uint8Array | Blob,
  ): Promise<FbResult<{ name: string }>> {
    const form = new FormData();
    const blob =
      typeof content === "string"
        ? new Blob([content])
        : content instanceof Blob
          ? content
          : new Blob([content as Uint8Array]);
    form.append("file", blob, path.split("/").pop() || "file");
    // multipart upload goes to /upload; the file name comes from the form.
    const res = await request<{ name: string }>(
      this.state,
      `/storage/v1/${this.state.ref}/buckets/${this.bucket}/upload`,
      { method: "POST", body: form },
    );
    return res;
  }

  /** Download a file as text. */
  async download(path: string): Promise<FbResult<string>> {
    return request<string>(this.state, `/storage/v1/${this.state.ref}/buckets/${this.bucket}/${path}`);
  }

  async remove(path: string): Promise<FbResult<unknown>> {
    return request(this.state, `/storage/v1/${this.state.ref}/buckets/${this.bucket}/${path}`, {
      method: "DELETE",
    });
  }
}

export type RealtimeEvent = "INSERT" | "UPDATE" | "DELETE" | "*";
export interface ChangePayload<T = TableRow> {
  event: Exclude<RealtimeEvent, "*">;
  table: string;
  row: T;
  /** Previous row for UPDATE/DELETE (null when the server has none). */
  old_row?: T | null;
  truncated?: boolean;
}

/** A broadcast message delivered to a channel member. */
export interface BroadcastPayload {
  event: string;
  payload: unknown;
  from: string;
  channel: string;
}

/** A presence event. `state` is always the full channel snapshot. */
export interface PresencePayload {
  event: "sync" | "join" | "leave";
  channel: string;
  state: Record<string, Record<string, unknown>>;
  client_id?: string;
}

export type RealtimeStatus = "SUBSCRIBED" | "TIMED_OUT" | "CHANNEL_ERROR" | "CLOSED";

export interface RealtimeChannelOptions {
  /** Stable identity for presence. Defaults to a random id (kept across reconnects). */
  clientId?: string;
  /** Reconnect automatically after an unexpected close (default true). */
  reconnect?: boolean;
  /** First reconnect delay in ms (default 1000); doubles each attempt. */
  reconnectBaseDelayMs?: number;
  /** Cap for the reconnect delay in ms (default 30000). */
  reconnectMaxDelayMs?: number;
  /** Ping interval in ms (default 30000); 0 disables the keepalive. */
  pingIntervalMs?: number;
  /** Fetch missed messages on reconnect (default true). The server
   * replays everything after the highest `seq` seen per scope; the
   * channel drops any message whose `seq` it already saw, so a replay
   * overlapping a live delivery never double-delivers. */
  replay?: boolean;
}

interface QueuedSend {
  raw: string;
  resolve: () => void;
  reject: (err: Error) => void;
}

function randomClientId(): string {
  try {
    const c = globalThis.crypto as Crypto | undefined;
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
  } catch {
    /* fall through */
  }
  return `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Realtime channel: Postgres Changes + Broadcast + Presence over one
 * WebSocket (`/realtime/v1`), mirroring the server protocol in
 * `backend/src/realtime.ts`.
 *
 * ```ts
 * const ch = fb.channel("lobby")
 *   .onBroadcast("message", ({ payload }) => console.log(payload))
 *   .onPresence("sync", ({ state }) => console.log("online:", state))
 *   .subscribe();
 * await ch.send("message", { text: "halo" });
 * await ch.track({ user: "ana" });
 * ```
 *
 * `channel(name)` is one room: when change handlers (`on("INSERT" | …)`)
 * are registered and `name` is a valid table name, `subscribe()` also
 * subscribes to that table's changes (with the caller's token, so RLS
 * applies); otherwise it only joins the broadcast room. Broadcast and
 * presence always use the same socket, so one `subscribe()` covers all
 * three. Messages sent while the socket is down are queued and flushed
 * after reconnect (including the re-`track` of the last presence state).
 * Messages missed while down are fetched back with a `replay` request
 * (everything after the highest `seq` seen); duplicates — a replay
 * overlapping a live delivery — are dropped by that same `seq`.
 */
export class RealtimeChannel {
  private ws: WebSocket | null = null;
  private changeHandlers: Array<{ event: RealtimeEvent; cb: (p: ChangePayload) => void }> = [];
  private broadcastHandlers: Array<{ event: string; cb: (p: BroadcastPayload) => void }> = [];
  private presenceHandlers: Array<{
    event: "sync" | "join" | "leave" | "*";
    cb: (p: PresencePayload) => void;
  }> = [];
  private statusHandlers: Array<(status: RealtimeStatus) => void> = [];
  private errorHandlers: Array<(err: { message: string; status?: number }) => void> = [];
  private queue: QueuedSend[] = [];
  private joined = false;
  private tableSubscribed = false;
  private statusEmitted = false;
  private closed = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private myClientId: string;
  private trackedState: Record<string, unknown> | null = null;
  /** Server-side row filter for the table subscription (set via subscribe()). */
  private tableFilter: unknown = undefined;
  private presenceSnapshot: Record<string, Record<string, unknown>> = {};
  private lastError: { message: string; status?: number } | null = null;
  private lastPongAt: number | null = null;
  /** Highest `seq` seen per scope ("change:<table>" / "broadcast:<channel>").
   * Survives reconnects: on re-subscribe the channel replays everything
   * after this point, and any message at or below it is dropped as a
   * duplicate — including a replay that overlaps a live delivery. */
  private lastSeqByScope = new Map<string, number>();
  /** Scopes already replay-requested on the current connection. */
  private replayRequested = new Set<string>();
  private opts: Required<RealtimeChannelOptions>;

  constructor(
    private state: ClientState,
    private name: string,
    opts: RealtimeChannelOptions = {},
  ) {
    this.myClientId = opts.clientId ?? randomClientId();
    this.opts = {
      clientId: this.myClientId,
      reconnect: opts.reconnect ?? true,
      reconnectBaseDelayMs: opts.reconnectBaseDelayMs ?? 1000,
      reconnectMaxDelayMs: opts.reconnectMaxDelayMs ?? 30000,
      pingIntervalMs: opts.pingIntervalMs ?? 30000,
      replay: opts.replay ?? true,
    };
  }

  /** This channel's stable client id (used as `from` and in presence). */
  get clientId(): string {
    return this.myClientId;
  }

  /** Last known full presence snapshot for this channel. */
  presence(): Record<string, Record<string, unknown>> {
    return { ...this.presenceSnapshot };
  }

  /** Alias of `presence()`. */
  presenceState(): Record<string, Record<string, unknown>> {
    return this.presence();
  }

  /** Last server error received on this channel, if any. */
  get error(): { message: string; status?: number } | null {
    return this.lastError;
  }

  /** Postgres change handler (INSERT / UPDATE / DELETE / "*"). */
  on(event: RealtimeEvent, cb: (payload: ChangePayload) => void): this {
    this.changeHandlers.push({ event, cb });
    return this;
  }

  /** Broadcast handler for one event name, or "*" for every broadcast. */
  onBroadcast(event: string, cb: (payload: BroadcastPayload) => void): this {
    this.broadcastHandlers.push({ event, cb });
    return this;
  }

  /** Presence handler for "sync" | "join" | "leave", or "*" for all. */
  onPresence(
    event: "sync" | "join" | "leave" | "*",
    cb: (payload: PresencePayload) => void,
  ): this {
    this.presenceHandlers.push({ event, cb });
    return this;
  }

  /** Status handler (SUBSCRIBED / CHANNEL_ERROR / CLOSED). */
  onStatus(cb: (status: RealtimeStatus) => void): this {
    this.statusHandlers.push(cb);
    return this;
  }

  /** Server-error handler (e.g. private channel rejected, RLS 403). */
  onError(cb: (err: { message: string; status?: number }) => void): this {
    this.errorHandlers.push(cb);
    return this;
  }

  /**
   * Open the socket (or re-open after `unsubscribe()`), join the room
   * and — when change handlers are registered — subscribe to the table.
   * The current token (end-user JWT, else console JWT, else API key) is
   * sent with both messages, so the socket is never forced to anon.
   * `filter` (optional) is server-side row filtering for the table
   * subscription: one filter or an array (AND), each either an object
   * `{column, op, value}` or a string `"column=op.value"` (e.g.
   * `"status=eq.active"`). Only matching rows are sent.
   */
  subscribe(cb?: (status: RealtimeStatus) => void, filter?: unknown): this {
    if (cb) this.statusHandlers.push(cb);
    if (filter !== undefined) this.tableFilter = filter;
    this.closed = false;
    this.connect();
    return this;
  }

  /**
   * Broadcast an event to every OTHER member of the channel (the server
   * never echoes to the sender). Queued while offline; the promise
   * resolves once the message is actually sent.
   */
  async send(event: string, payload: unknown = null): Promise<void> {
    if (this.closed) throw new Error("channel is closed (unsubscribed)");
    this.ensureConnected();
    const raw = JSON.stringify({
      type: "broadcast",
      project: this.state.ref,
      channel: this.name,
      event,
      payload,
    });
    return this.sendOrQueue(raw);
  }

  /** Alias of `send()` (Supabase-style name). */
  async broadcast(event: string, payload: unknown = null): Promise<void> {
    return this.send(event, payload);
  }

  /**
   * Publish presence state for this channel (e.g. `{ user: "ana" }`).
   * The state is re-published automatically after every reconnect.
   * Pass `null` to stop tracking (see `untrack()`).
   */
  async track(state: Record<string, unknown> | null): Promise<void> {
    if (this.closed) throw new Error("channel is closed (unsubscribed)");
    this.trackedState = state;
    this.ensureConnected();
    const raw = JSON.stringify({
      type: "track",
      project: this.state.ref,
      channel: this.name,
      state,
    });
    return this.sendOrQueue(raw);
  }

  /** Stop tracking presence on this channel. */
  async untrack(): Promise<void> {
    return this.track(null);
  }

  /** Leave the room and the table subscription; stops reconnecting. */
  unsubscribe(): void {
    if (this.closed && !this.ws) return;
    this.closed = true;
    this.clearReconnectTimer();
    this.stopPing();
    for (const item of this.queue) item.reject(new Error("channel closed"));
    this.queue = [];
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "leave", project: this.state.ref, channel: this.name }));
        if (this.needsTableSubscribe()) {
          this.ws.send(
            JSON.stringify({ type: "unsubscribe", project: this.state.ref, table: this.name }),
          );
        }
      }
      this.ws?.close();
    } catch {
      /* already closed */
    }
    this.ws = null;
    this.joined = false;
    this.tableSubscribed = false;
    this.emitStatus("CLOSED");
  }

  // -- internals ---------------------------------------------------------

  /** Token for the WS handshake: user JWT first, then console JWT, then API key. */
  private authToken(): string | undefined {
    return this.state.userToken ?? this.state.consoleToken ?? this.state.apiKey ?? undefined;
  }

  /** True when a table subscription is wanted (change handlers + table-like name). */
  private needsTableSubscribe(): boolean {
    return this.changeHandlers.length > 0 && /^[a-z0-9_]+$/.test(this.name);
  }

  private ensureConnected(): void {
    if (!this.ws && !this.closed) this.connect();
  }

  private connect(): void {
    if (this.closed || this.ws) return;
    const wsUrl = this.state.baseUrl.replace(/^http/, "ws") + "/realtime/v1";
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    this.joined = false;
    this.tableSubscribed = false;
    this.statusEmitted = false;
    // A new connection may replay once per scope (lastSeq survives —
    // it is the whole point of the replay).
    this.replayRequested = new Set<string>();

    ws.onopen = () => {
      this.reconnectAttempts = 0;
      const token = this.authToken();
      if (this.needsTableSubscribe()) {
        ws.send(
          JSON.stringify({
            type: "subscribe",
            project: this.state.ref,
            table: this.name,
            ...(token ? { token } : {}),
            ...(this.tableFilter !== undefined ? { filter: this.tableFilter } : {}),
          }),
        );
      }
      ws.send(
        JSON.stringify({
          type: "join",
          project: this.state.ref,
          channel: this.name,
          client_id: this.myClientId,
          ...(token ? { token } : {}),
        }),
      );
      if (this.trackedState) {
        ws.send(
          JSON.stringify({
            type: "track",
            project: this.state.ref,
            channel: this.name,
            state: this.trackedState,
          }),
        );
      }
      this.startPing();
      // Queued broadcasts/tracks go out after the join (the server
      // processes messages in order, so join is always handled first).
      this.flushQueue();
    };

    ws.onmessage = (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      this.dispatch(msg);
    };

    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.joined = false;
      this.tableSubscribed = false;
      this.stopPing();
      if (!this.closed && this.opts.reconnect) {
        // Let callers know the socket dropped (e.g. so they can queue
        // work until SUBSCRIBED fires again), then reconnect with backoff.
        this.emitStatus("CHANNEL_ERROR");
        this.scheduleReconnect();
      }
    };

    ws.onerror = () => {
      // The `close` event follows and drives the reconnect; nothing to
      // do here besides not crashing on the error event.
    };
  }

  private dispatch(msg: Record<string, unknown>): void {
    const type = String(msg.type ?? "");
    if (type === "replay") {
      // Replay answer: each message is a normal change/broadcast with
      // a seq, dispatched through the same path (so the seq dedup
      // below drops anything already seen live).
      const messages = Array.isArray(msg.messages) ? msg.messages : [];
      for (const m of messages) {
        if (m && typeof m === "object") this.dispatch(m as Record<string, unknown>);
      }
      // Fase 4 item 7: paginated replay — when the server says there
      // is more (`has_more`), ask for the next page from `next_since`
      // (the last seq of this page). Pages never overlap, and the seq
      // dedup in dispatch drops anything already seen live, so the
      // full replay arrives exactly once. No `limit` is sent: the
      // server default (100) applies, and an old server that answers
      // without `has_more` simply stops after one page.
      if (
        msg.has_more === true &&
        typeof msg.next_since === "number" &&
        this.ws &&
        this.ws.readyState === WebSocket.OPEN &&
        !this.closed
      ) {
        const scope =
          typeof msg.table === "string" && msg.table
            ? { table: msg.table }
            : typeof msg.channel === "string" && msg.channel
              ? { channel: msg.channel }
              : null;
        if (scope) {
          try {
            this.ws.send(
              JSON.stringify({
                type: "replay",
                project: this.state.ref,
                ...scope,
                since: msg.next_since,
              }),
            );
          } catch {
            /* socket is going away; the next reconnect retries */
          }
        }
      }
      return;
    }
    if (type === "subscribed") {
      this.tableSubscribed = true;
      this.requestReplay("change");
      this.maybeEmitSubscribed();
      return;
    }
    if (type === "joined") {
      this.joined = true;
      if (typeof msg.client_id === "string" && msg.client_id) this.myClientId = msg.client_id;
      this.flushQueue();
      this.requestReplay("broadcast");
      this.maybeEmitSubscribed();
      return;
    }
    if (type === "pong") {
      this.lastPongAt = Date.now();
      return;
    }
    if (type === "error") {
      const err = {
        message: String(msg.error ?? "realtime error"),
        status: typeof msg.status === "number" ? msg.status : undefined,
      };
      this.lastError = err;
      for (const cb of this.errorHandlers) cb(err);
      this.emitStatus("CHANNEL_ERROR");
      return;
    }
    if (type === "change") {
      const table = String(msg.table ?? "");
      if (table !== this.name && `db:${table}` !== this.name) return;
      const event = String(msg.event ?? "") as Exclude<RealtimeEvent, "*">;
      if (event !== "INSERT" && event !== "UPDATE" && event !== "DELETE") return;
      if (!this.noteSeq(`change:${table}`, msg.seq)) return;
      const payload: ChangePayload = {
        event,
        table,
        row: (msg.row ?? null) as TableRow,
        old_row: (msg.old_row as TableRow | null) ?? null,
        ...(msg.truncated ? { truncated: true } : {}),
      };
      for (const h of this.changeHandlers) {
        if (h.event === "*" || h.event === event) h.cb(payload);
      }
      return;
    }
    if (type === "broadcast") {
      const channel = String(msg.channel ?? "");
      const event = String(msg.event ?? "message");
      if (!this.noteSeq(`broadcast:${channel}`, msg.seq)) return;
      // Database broadcast: a table change relayed on `db:<table>`.
      // Surface it to change handlers too (with old_row intact).
      if (channel.startsWith("db:")) {
        const inner = (msg.payload ?? {}) as Record<string, unknown>;
        const table = String(inner.table ?? channel.slice(3));
        if ((table === this.name || channel === this.name) && inner.row !== undefined) {
          if (event === "INSERT" || event === "UPDATE" || event === "DELETE") {
            const change: ChangePayload = {
              event,
              table,
              row: inner.row as TableRow,
              old_row: (inner.old_row as TableRow | null) ?? null,
            };
            for (const h of this.changeHandlers) {
              if (h.event === "*" || h.event === event) h.cb(change);
            }
          }
        }
      }
      // Broadcasts carry no `table` field — they must NOT be dropped by
      // the change filter above; they are dispatched here, by channel.
      if (channel !== this.name) return;
      const payload: BroadcastPayload = {
        event,
        payload: msg.payload ?? null,
        from: String(msg.from ?? ""),
        channel,
      };
      for (const h of this.broadcastHandlers) {
        if (h.event === "*" || h.event === event) h.cb(payload);
      }
      return;
    }
    if (type === "presence") {
      const channel = String(msg.channel ?? "");
      if (channel !== this.name) return;
      const event = String(msg.event ?? "sync") as "sync" | "join" | "leave";
      if (event !== "sync" && event !== "join" && event !== "leave") return;
      if (event === "sync") {
        this.presenceSnapshot = (msg.state as Record<string, Record<string, unknown>>) ?? {};
      } else if (typeof msg.client_id === "string") {
        if (event === "join") {
          this.presenceSnapshot[msg.client_id] =
            (msg.state as Record<string, unknown>) ?? {};
        } else {
          delete this.presenceSnapshot[msg.client_id];
        }
      }
      const payload: PresencePayload = {
        event,
        channel,
        state: { ...this.presenceSnapshot },
        ...(typeof msg.client_id === "string" ? { client_id: msg.client_id } : {}),
      };
      for (const h of this.presenceHandlers) {
        if (h.event === "*" || h.event === event) h.cb(payload);
      }
      return;
    }
    // Unknown message types are ignored (e.g. future server extensions).
  }

  /**
   * Record a message's `seq` for its scope. Returns false when the
   * message is a duplicate (seq at or below the highest seen) — the
   * caller must drop it. Messages without a seq (old servers, or a
   * history failure server-side) are always delivered.
   */
  private noteSeq(scope: string, seq: unknown): boolean {
    if (typeof seq !== "number" || !Number.isInteger(seq)) return true;
    const last = this.lastSeqByScope.get(scope) ?? 0;
    if (seq <= last) return false;
    this.lastSeqByScope.set(scope, seq);
    return true;
  }

  /**
   * After a (re-)subscribe, ask the server for everything missed
   * since the highest `seq` seen on that scope. Once per connection
   * per scope; a first subscribe (nothing seen yet) asks for nothing.
   * The server answers in pages (default 100); dispatch() follows
   * `has_more` with `since: next_since` until the replay is complete.
   */
  private requestReplay(kind: "change" | "broadcast"): void {
    if (!this.opts.replay || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const scopeKey = kind === "change" ? `change:${this.name}` : `broadcast:${this.name}`;
    if (this.replayRequested.has(scopeKey)) return;
    const since = this.lastSeqByScope.get(scopeKey);
    if (!since || since <= 0) return;
    this.replayRequested.add(scopeKey);
    try {
      this.ws.send(
        JSON.stringify({
          type: "replay",
          project: this.state.ref,
          ...(kind === "change" ? { table: this.name } : { channel: this.name }),
          since,
        }),
      );
    } catch {
      /* socket is going away; the next reconnect retries */
      this.replayRequested.delete(scopeKey);
    }
  }

  private maybeEmitSubscribed(): void {
    if (this.statusEmitted || !this.joined) return;
    if (this.needsTableSubscribe() && !this.tableSubscribed) return;
    this.statusEmitted = true;
    this.emitStatus("SUBSCRIBED");
  }

  private emitStatus(status: RealtimeStatus): void {
    for (const cb of this.statusHandlers) {
      try {
        cb(status);
      } catch {
        /* a status callback must never break the channel */
      }
    }
  }

  private sendOrQueue(raw: string): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.joined) {
      this.ws.send(raw);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ raw, resolve, reject });
      if (this.queue.length > 200) {
        const dropped = this.queue.shift();
        dropped?.reject(new Error("realtime send queue full"));
      }
    });
  }

  private flushQueue(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const pending = this.queue;
    this.queue = [];
    for (const item of pending) {
      try {
        this.ws.send(item.raw);
        item.resolve();
      } catch (err) {
        item.reject(err as Error);
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = Math.min(
      this.opts.reconnectBaseDelayMs * 2 ** this.reconnectAttempts,
      this.opts.reconnectMaxDelayMs,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startPing(): void {
    this.stopPing();
    if (this.opts.pingIntervalMs <= 0) return;
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: "ping" }));
        } catch {
          /* socket is going away; close/reconnect handles it */
        }
      }
    }, this.opts.pingIntervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}

export class ForgeBaseClient {
  private state: ClientState;
  readonly auth: AuthClient;
  readonly storage: StorageClient;
  readonly functions: FunctionsClient;
  readonly realtime: RealtimeClient;
  readonly console: ConsoleClient;

  constructor(baseUrl: string, apiKey: string | null, projectRef: string, consoleToken: string | null = null) {
    this.state = {
      baseUrl: baseUrl.replace(/\/$/, ""),
      apiKey,
      consoleToken,
      userToken: null,
      ref: projectRef,
      onAuthStateChange: null,
    };
    this.auth = new AuthClient(this.state);
    this.storage = new StorageClient(this.state);
    this.functions = new FunctionsClient(this.state);
    this.realtime = new RealtimeClient(this.state);
    this.console = new ConsoleClient(this.state);
  }

  /** The current end-user session (null when signed out). */
  get session(): Session | null {
    return this.auth.session;
  }

  onAuthStateChange(cb: (session: Session | null) => void): void {
    this.state.onAuthStateChange = cb;
  }

  from<T = TableRow>(table: string): QueryBuilder<T> {
    return new QueryBuilder<T>(this.state, table);
  }

  /**
   * Call a Postgres function registered with the backend (`POST
   * /api/v1/:ref/rpc/:name`), in the supabase-js style:
   * `fb.rpc("add_numbers", { a: 2, b: 3 })`.
   *
   * Auth follows the client: the signed-in end-user JWT when there is a
   * session (`authenticated` role), else the console JWT (`service`
   * role), else the project API key (`service` for the service key,
   * `anon` for the anon key). Backend errors (403 not allowed for this
   * role, 404 unknown function, 400 bad/missing argument) come back as
   * `{ data: null, error: { message, status } }`, never as a throw.
   *
   * Return shape: a `void` function returns `data: null`; a scalar
   * function returns the value itself; a single-column SETOF returns an
   * array of values; a multi-column SETOF/TABLE returns an array of row
   * objects (one key per output column, exactly as the backend sends
   * them — e.g. `[{ chapter_title: "Bab 1", total_words: "1700" }]`).
   */
  async rpc<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<FbResult<T>> {
    const token = this.state.userToken ? "user" : this.state.consoleToken ? "console" : "apikey";
    const res = await request<{ data?: unknown[]; ok?: boolean }>(
      this.state,
      `/api/v1/${this.state.ref}/rpc/${encodeURIComponent(name)}`,
      { method: "POST", token, body: JSON.stringify({ args }) },
    );
    if (res.error) return fail<T>(res.error.message, res.error.status);
    return ok(unwrapRpcRows(res.data) as T);
  }

  channel(table: string, opts?: RealtimeChannelOptions): RealtimeChannel {
    return new RealtimeChannel(this.state, table, opts);
  }

  /** Set (or clear) the console JWT used by `client.console.*`. */
  setConsoleToken(token: string | null): void {
    this.state.consoleToken = token;
  }
}

export class AuthClient {
  private current: Session | null = null;

  constructor(private state: ClientState) {}

  get session(): Session | null {
    return this.current;
  }

  private setSession(session: Session | null): void {
    this.current = session;
    this.state.userToken = session ? session.token : null;
    if (this.state.onAuthStateChange) this.state.onAuthStateChange(session);
  }

  /** Sign up an end user. Also signs them in (returns a session). */
  async signUp(credentials: { email: string; password: string }): Promise<FbResult<Session>> {
    const res = await request<{ user: AuthUser; token: string }>(
      this.state,
      `/auth/${this.state.ref}/signup`,
      { method: "POST", token: "none", body: JSON.stringify(credentials) },
    );
    if (res.error) return fail(res.error.message, res.error.status);
    const session = { token: res.data!.token, user: res.data!.user };
    this.setSession(session);
    return ok(session);
  }

  /** Sign in. If the user has MFA enabled, returns `{ mfa_required: true, mfa_token }` in data. */
  async signIn(credentials: { email: string; password: string }): Promise<
    FbResult<Session | { mfa_required: true; mfa_token: string }>
  > {
    const res = await request<{ user: AuthUser; token: string; mfa_required?: boolean; mfa_token?: string }>(
      this.state,
      `/auth/${this.state.ref}/login`,
      { method: "POST", token: "none", body: JSON.stringify(credentials) },
    );
    if (res.error) return fail(res.error.message, res.error.status);
    if (res.data!.mfa_required) {
      return ok({ mfa_required: true as const, mfa_token: res.data!.mfa_token! });
    }
    const session = { token: res.data!.token, user: res.data!.user };
    this.setSession(session);
    return ok(session);
  }

  /** Complete an MFA login challenge. */
  async mfaChallenge(mfaToken: string, code: string): Promise<FbResult<Session>> {
    const res = await request<{ user: AuthUser; token: string }>(
      this.state,
      `/auth/${this.state.ref}/mfa/challenge`,
      { method: "POST", token: "none", body: JSON.stringify({ mfa_token: mfaToken, code }) },
    );
    if (res.error) return fail(res.error.message, res.error.status);
    const session = { token: res.data!.token, user: res.data!.user };
    this.setSession(session);
    return ok(session);
  }

  /** Start MFA enrolment — returns the TOTP secret + otpauth URL for the authenticator app. */
  async mfaEnroll(): Promise<FbResult<{ secret: string; otpauth_url: string }>> {
    return request(this.state, `/auth/${this.state.ref}/mfa/enroll`, {
      method: "POST",
      token: "user",
    });
  }

  /** Confirm MFA enrolment with a code from the authenticator app. */
  async mfaVerify(code: string): Promise<FbResult<{ mfa_enabled: boolean }>> {
    return request(this.state, `/auth/${this.state.ref}/mfa/verify`, {
      method: "POST",
      token: "user",
      body: JSON.stringify({ code }),
    });
  }

  /** Request a password-reset email. Always succeeds (no user enumeration). */
  async resetPasswordForEmail(email: string): Promise<FbResult<{ ok: boolean }>> {
    return request(this.state, `/auth/${this.state.ref}/recover`, {
      method: "POST",
      token: "none",
      body: JSON.stringify({ email }),
    });
  }

  /** Complete a password reset with the token from the email. */
  async resetPassword(token: string, password: string): Promise<FbResult<{ ok: boolean }>> {
    return request(this.state, `/auth/${this.state.ref}/reset-password`, {
      method: "POST",
      token: "none",
      body: JSON.stringify({ token, password }),
    });
  }

  /** Request a magic-link email. Always succeeds (no user enumeration). */
  async signInWithMagicLink(email: string): Promise<FbResult<{ ok: boolean }>> {
    return request(this.state, `/auth/${this.state.ref}/magic-link`, {
      method: "POST",
      token: "none",
      body: JSON.stringify({ email }),
    });
  }

  /** Verify a magic-link token from the email — returns a session. */
  async verifyMagicLink(token: string): Promise<FbResult<Session>> {
    const res = await request<{ user: AuthUser; token: string }>(
      this.state,
      `/auth/${this.state.ref}/magic-link/verify`,
      { method: "POST", token: "none", body: JSON.stringify({ token }) },
    );
    if (res.error) return fail(res.error.message, res.error.status);
    const session = { token: res.data!.token, user: res.data!.user };
    this.setSession(session);
    return ok(session);
  }

  /** Get the current user from the server. */
  async getUser(): Promise<FbResult<AuthUser>> {
    const res = await request<{ user: AuthUser }>(this.state, `/auth/${this.state.ref}/me`, {
      token: "user",
    });
    if (res.error) return fail(res.error.message, res.error.status);
    return ok(res.data!.user);
  }

  /** Sign out locally and revoke the server session. */
  async signOut(): Promise<FbResult<{ ok: boolean }>> {
    // The JWT carries the session id (sid claim) — revoke that session
    // server-side. If the revoke fails (old server, network), the local
    // sign-out still succeeds; the session expires on its own in 7 days.
    if (this.current) {
      const sid = readJwtClaim(this.current.token, "sid");
      if (typeof sid === "string" && sid) {
        await request(this.state, `/auth/${this.state.ref}/sessions/${encodeURIComponent(sid)}`, {
          method: "DELETE",
          token: "user",
        });
      }
    }
    this.setSession(null);
    return ok({ ok: true });
  }
}

/** Read one claim from a JWT payload without verifying (client-side only). Works in Node and browsers. */
function readJwtClaim(token: string, claim: string): unknown {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(payload);
    const json = JSON.parse(
      decodeURIComponent(
        binary
          .split("")
          .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
          .join(""),
      ),
    ) as Record<string, unknown>;
    return json[claim];
  } catch {
    return undefined;
  }
}

export class StorageClient {
  constructor(private state: ClientState) {}

  from(bucket: string): StorageBucket {
    return new StorageBucket(this.state, bucket);
  }

  async createBucket(name: string, isPublic = false): Promise<FbResult<unknown>> {
    return request(this.state, `/storage/v1/${this.state.ref}/buckets`, {
      method: "POST",
      token: "console",
      body: JSON.stringify({ name, public: isPublic }),
    });
  }
}

export class FunctionsClient {
  constructor(private state: ClientState) {}

  async invoke<T = unknown>(slug: string, input: unknown = {}): Promise<FbResult<T>> {
    return request<T>(this.state, `/functions/v1/${this.state.ref}/${slug}`, {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    });
  }
}

export class RealtimeClient {
  constructor(private state: ClientState) {}

  channel(table: string, opts?: RealtimeChannelOptions): RealtimeChannel {
    return new RealtimeChannel(this.state, table, opts);
  }
}

/** Console operations — require a console JWT (see createConsoleClient). */
export class ConsoleClient {
  constructor(private state: ClientState) {}

  async listProjects(): Promise<FbResult<Array<{ ref: string; name: string; created_at: string }>>> {
    return request(this.state, "/projects", { token: "console" });
  }

  async createProject(name: string): Promise<
    FbResult<{ ref: string; name: string; apiKey: string; anonKey: string }>
  > {
    return request(this.state, "/projects", {
      method: "POST",
      token: "console",
      body: JSON.stringify({ name }),
    });
  }

  async deleteProject(ref: string): Promise<FbResult<unknown>> {
    return request(this.state, `/projects/${ref}`, { method: "DELETE", token: "console" });
  }

  /** Run SQL as a console user (read-only unless allowWrite is set). */
  async sql(
    sql: string,
    opts: { allowWrite?: boolean; projectRef?: string } = {},
  ): Promise<FbResult<{ columns: string[]; rows: unknown[]; rowCount: number }>> {
    return request(this.state, "/api/v1/sql", {
      method: "POST",
      token: "console",
      body: JSON.stringify({ sql, ...opts }),
    });
  }

  async listUsers(projectRef: string): Promise<FbResult<{ data: AuthUser[]; count: number }>> {
    return request(this.state, `/auth/${projectRef}/users`, { token: "console" });
  }

  async getAuditLog(projectRef?: string): Promise<FbResult<{ data: unknown[]; count: number }>> {
    const q = projectRef ? `?project_ref=${encodeURIComponent(projectRef)}` : "";
    return request(this.state, `/api/v1/audit${q}`, { token: "console" });
  }
}

/** App client: project API key (or anon key for reads). */
export function createClient(baseUrl: string, projectRef: string, apiKey?: string): ForgeBaseClient {
  return new ForgeBaseClient(baseUrl, apiKey ?? null, projectRef);
}

/** Console client: same API, plus `client.console.*` (needs a console JWT). */
export function createConsoleClient(
  baseUrl: string,
  projectRef: string,
  consoleToken: string,
  apiKey?: string,
): ForgeBaseClient {
  return new ForgeBaseClient(baseUrl, apiKey ?? null, projectRef, consoleToken);
}
