// ForgeBase dashboard API client — implements SPEC.md section 4 exactly.
// Base URL from VITE_API_URL. Default is same-origin (empty string), so
// the dashboard works wherever the backend serves it — localhost:3000 in
// dev, or the live URL in production. Set VITE_API_URL only when the
// API lives on a different origin.

export const API_URL =
  (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') ||
  '';

const CONSOLE_TOKEN_KEY = 'forgebase_console_token';
const CONSOLE_REFRESH_KEY = 'forgebase_console_refresh';
const CONSOLE_EMAIL_KEY = 'forgebase_console_email';
const PROJECT_KEYS_KEY = 'forgebase_project_keys'; // { [ref]: { apiKey, anonKey } }

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function getConsoleToken(): string | null {
  return localStorage.getItem(CONSOLE_TOKEN_KEY);
}
export function getConsoleEmail(): string | null {
  return localStorage.getItem(CONSOLE_EMAIL_KEY);
}
export function setConsoleSession(
  token: string,
  refreshToken: string | undefined,
  email: string,
) {
  localStorage.setItem(CONSOLE_TOKEN_KEY, token);
  if (refreshToken) localStorage.setItem(CONSOLE_REFRESH_KEY, refreshToken);
  localStorage.setItem(CONSOLE_EMAIL_KEY, email);
}
export function clearConsoleSession() {
  localStorage.removeItem(CONSOLE_TOKEN_KEY);
  localStorage.removeItem(CONSOLE_REFRESH_KEY);
  localStorage.removeItem(CONSOLE_EMAIL_KEY);
}

export interface StoredProjectKeys {
  apiKey: string;
  anonKey: string;
}
export function getProjectKeys(ref: string): StoredProjectKeys | null {
  try {
    const all = JSON.parse(localStorage.getItem(PROJECT_KEYS_KEY) || '{}') as Record<
      string,
      StoredProjectKeys
    >;
    return all[ref] ?? null;
  } catch {
    return null;
  }
}
export function saveProjectKeys(ref: string, keys: StoredProjectKeys) {
  let all: Record<string, StoredProjectKeys> = {};
  try {
    all = JSON.parse(localStorage.getItem(PROJECT_KEYS_KEY) || '{}');
  } catch {
    all = {};
  }
  all[ref] = keys;
  localStorage.setItem(PROJECT_KEYS_KEY, JSON.stringify(all));
}
export function forgetProjectKeys(ref: string) {
  try {
    const all = JSON.parse(localStorage.getItem(PROJECT_KEYS_KEY) || '{}') as Record<
      string,
      StoredProjectKeys
    >;
    delete all[ref];
    localStorage.setItem(PROJECT_KEYS_KEY, JSON.stringify(all));
  } catch {
    /* ignore */
  }
}

async function parseError(res: Response): Promise<ApiError> {
  let body: unknown = null;
  let message = `Request failed (${res.status})`;
  try {
    body = await res.json();
    if (body && typeof body === 'object' && 'error' in body && typeof (body as { error: unknown }).error === 'string') {
      message = (body as { error: string }).error;
    }
  } catch {
    try {
      const text = await res.text();
      if (text) message = text;
    } catch {
      /* ignore */
    }
  }
  return new ApiError(res.status, message, body);
}

export interface RequestOptions {
  /** Console JWT (default: stored console token) */
  console?: boolean;
  /** Project API key sent as `apikey` header (SPEC: header OR Bearer) */
  apiKey?: string;
  /** End-user JWT sent as Bearer */
  userToken?: string;
  method?: string;
  body?: unknown;
  /** Extra headers */
  headers?: Record<string, string>;
  /** True when body is FormData (no JSON content-type) */
  form?: boolean;
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  return apiInner<T>(path, opts, false);
}

/**
 * Silent session refresh: the console JWT lasts 15 minutes. On a 401,
 * rotate the stored refresh token (POST /auth/refresh returns a new
 * token AND a new refresh token) and retry the request once. Without
 * this the console logged the user out every 15 minutes even though a
 * valid 7-day refresh token existed.
 */
async function refreshConsoleSession(): Promise<boolean> {
  const refreshToken = localStorage.getItem(CONSOLE_REFRESH_KEY);
  if (!refreshToken) return false;
  try {
    const res = await fetch(`${API_URL}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { token?: string; refreshToken?: string };
    if (!data.token) return false;
    setConsoleSession(data.token, data.refreshToken, getConsoleEmail() ?? '');
    return true;
  } catch {
    return false;
  }
}

async function apiInner<T>(path: string, opts: RequestOptions = {}, retried: boolean): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (!opts.form) headers['Content-Type'] = 'application/json';
  if (opts.console !== false) {
    const token = getConsoleToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
  }
  if (opts.apiKey) headers['apikey'] = opts.apiKey;
  if (opts.userToken) headers['Authorization'] = `Bearer ${opts.userToken}`;

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: opts.form ? (opts.body as FormData) : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    throw new ApiError(0, e instanceof Error ? `Network error: ${e.message} — is the backend running at ${API_URL}?` : 'Network error');
  }
  // Retry once after a silent refresh (never for auth calls themselves).
  if (res.status === 401 && !retried && opts.console !== false && !path.startsWith('/auth/')) {
    if (await refreshConsoleSession()) return apiInner<T>(path, opts, true);
  }
  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

// ---- Types (SPEC section 4) ----

export interface ConsoleAuthResponse {
  token: string;
  refreshToken: string;
  user: { id?: string; email: string };
}

export interface Project {
  id: string;
  ref: string;
  name: string;
  created_at?: string;
}
export interface ProjectCreated extends Project {
  apiKey: string;
  anonKey: string;
}

export interface ForeignKeyRef {
  table: string;
  column: string;
  onDelete: 'cascade' | 'set null' | 'restrict';
}

export interface TableColumn {
  name: string;
  type: 'text' | 'integer' | 'real' | 'boolean' | 'timestamp' | 'jsonb' | 'uuid' | 'vector';
  nullable?: boolean;
  primary?: boolean;
  references?: ForeignKeyRef;
  /** Vector dimensions (only for type 'vector'; 1–2000, default 3). */
  dimensions?: number;
}
export interface TableDef {
  name: string;
  columns: TableColumn[];
}
export interface RowsResponse {
  data: Record<string, unknown>[];
  count: number;
}

export interface Bucket {
  name: string;
  public: boolean;
  created_at?: string;
}
export interface StorageFile {
  id?: string;
  /** File path inside the bucket (the backend returns `path`, not `name`). */
  path: string;
  name?: string;
  size?: number | string;
  mime?: string;
  created_at?: string;
  url?: string;
}

export interface StoragePolicy {
  id: string;
  project_ref?: string;
  bucket: string;
  role: 'anon' | 'authenticated';
  can_read: boolean;
  can_write: boolean;
  created_at?: string;
}
export interface SignedUrl {
  signed_url: string;
  url: string;
  bucket: string;
  path: string;
  expires_in: number;
  expires_at: string;
}
export interface ResumableInit {
  upload_id: string;
  bucket: string;
  path: string;
  total_size: number;
  total_chunks: number;
  chunk_size: number;
  mime: string;
}
export interface EndUser {
  id?: string;
  email: string;
  created_at?: string;
}

export interface UsageResponse {
  project_ref: string;
  days: number;
  generated_at: string;
  tables: { name: string; rows: number | null }[];
  table_count: number;
  total_rows: number;
  storage: { files: number; bytes_db: number; bytes_disk: number };
  functions: { total_invocations: number; by_function: { slug: string; invocations: number }[] };
  end_users: number;
  audit_writes: number;
  requests: {
    total: number;
    by_group: Record<string, number>;
    by_day: { day: string; route_group: string; requests: number }[];
  };
}

export interface AdvisorFinding {
  id: string;
  check: string;
  severity: 'warning' | 'info';
  title: string;
  detail: string;
  object_type: string;
  object_name: string;
}

export interface LogDrain {
  id: string;
  project_ref: string;
  url: string;
  secret_header_name: string | null;
  has_secret_header: boolean;
  active: boolean;
  created_at?: string;
}

export interface LogDrainDelivery {
  id: string;
  event: string;
  http_status: number | null;
  error: string | null;
  created_at: string;
}

export interface ManagementToken {
  id: string;
  name: string;
  token_prefix: string;
  created_at?: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface ManagementTokenCreated extends ManagementToken {
  token: string;
}

export interface ProjectBackup {
  id: string;
  project_ref: string;
  size_bytes: number | string;
  db_bytes: number | string;
  storage_bytes: number | string;
  file_count: number;
  table_count: number;
  created_at?: string;
}

// ---- Platform part B (6.12 organizations, 6.11 teams, 6.3 IP allowlist, 6.2/6.4 instance) ----

export type OrgRole = 'owner' | 'admin' | 'viewer';

export interface Organization {
  id: string;
  name: string;
  slug: string;
  owner_id: string;
  role: OrgRole;
  project_count: number;
  created_at?: string;
}

export interface OrgMember {
  console_user_id: string;
  email: string;
  role: OrgRole;
  created_at?: string;
}

export interface OrgProject {
  id: string;
  ref: string;
  name: string;
  created_at?: string;
}

export interface OrganizationDetail extends Organization {
  members: OrgMember[];
  projects: OrgProject[];
}

export interface IpAllowlistEntry {
  id: string;
  cidr: string;
  created_at?: string;
}

// 8.7 Per-project settings (GET/PUT /api/v1/:ref/settings). Every field
// is enforced server-side; see SPEC.md.
export interface ProjectSettings {
  allow_signup: boolean;
  password_min_length: number;
  max_upload_bytes: number | null;
  default_bucket_public: boolean;
  // Per-project Google sign-in for end users (GET /auth/:ref/google/url
  // + /auth/:ref/google/callback). google_client_secret is write-only:
  // GET returns null for it and reports google_client_secret_set instead;
  // PUT omits it to keep the stored value, "" clears it.
  google_oauth_enabled: boolean;
  google_client_id: string | null;
  google_client_secret: string | null;
  google_client_secret_set?: boolean;
  google_redirect_uri: string | null;
}

export interface InstanceInfo {
  service: string;
  version: string;
  domain: string | null;
  force_https: boolean;
  mcp_endpoint: string;
}

export const COLUMN_TYPES: TableColumn['type'][] = [
  'text',
  'integer',
  'real',
  'boolean',
  'timestamp',
  'jsonb',
  'uuid',
  'vector',
];
