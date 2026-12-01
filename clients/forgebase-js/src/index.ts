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
  truncated?: boolean;
}

export class RealtimeChannel {
  private ws: WebSocket | null = null;
  private handlers: Array<{ event: RealtimeEvent; cb: (p: ChangePayload) => void }> = [];
  private queue: string[] = [];

  constructor(
    private state: ClientState,
    private table: string,
  ) {}

  on(event: RealtimeEvent, cb: (payload: ChangePayload) => void): this {
    this.handlers.push({ event, cb });
    return this;
  }

  subscribe(): this {
    const wsUrl = this.state.baseUrl.replace(/^http/, "ws") + "/realtime/v1";
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    ws.onopen = () => {
      const msg = JSON.stringify({
        type: "subscribe",
        project: this.state.ref,
        table: this.table,
      });
      ws.send(msg);
      for (const m of this.queue) ws.send(m);
      this.queue = [];
    };
    ws.onmessage = (ev) => {
      let payload: ChangePayload;
      try {
        payload = JSON.parse(String(ev.data)) as ChangePayload;
      } catch {
        return;
      }
      if (payload.table !== this.table) return;
      for (const h of this.handlers) {
        if (h.event === "*" || h.event === payload.event) h.cb(payload);
      }
    };
    return this;
  }

  unsubscribe(): void {
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
    this.ws = null;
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

  channel(table: string): RealtimeChannel {
    return new RealtimeChannel(this.state, table);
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

  channel(table: string): RealtimeChannel {
    return new RealtimeChannel(this.state, table);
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
