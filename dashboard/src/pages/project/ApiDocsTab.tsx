import { useCallback, useEffect, useState } from 'react';
import { API_URL, api, getConsoleToken, saveProjectKeys, type Project } from '../../lib/api';
import { Button, Card, CodeBlock, CopyButton, ErrorBox, Input, Select, Spinner, Textarea, labelCls } from '../../components/ui';

// 8.4 Try-it-out: a small catalog of the documented endpoints. Every
// "Send" below issues a REAL request to the live backend with the real
// project API key (or console JWT where the endpoint needs it) and shows
// the real HTTP status + response body — nothing is faked.
type TryAuth = 'apikey' | 'console' | 'none';
interface TryEndpoint {
  id: string;
  label: string;
  method: 'GET' | 'POST';
  path: string; // {table} / {slug} placeholders, filled from the form
  auth: TryAuth;
  bodyLabel?: string;
  bodyPlaceholder?: string;
  needsTable?: boolean;
  needsSlug?: boolean;
}
const TRY_ENDPOINTS: TryEndpoint[] = [
  { id: 'list-tables', label: 'List tables', method: 'GET', path: '/api/v1/{ref}/tables', auth: 'console' },
  { id: 'list-rows', label: 'List rows', method: 'GET', path: '/api/v1/{ref}/tables/{table}?limit=20', auth: 'apikey', needsTable: true },
  { id: 'insert-row', label: 'Insert a row', method: 'POST', path: '/api/v1/{ref}/tables/{table}', auth: 'apikey', needsTable: true, bodyLabel: 'Row (JSON)', bodyPlaceholder: '{"title":"Hello"}' },
  { id: 'signup', label: 'Sign up an end-user', method: 'POST', path: '/auth/{ref}/signup', auth: 'none', bodyLabel: 'Credentials (JSON)', bodyPlaceholder: '{"email":"user@example.com","password":"secret123"}' },
  { id: 'list-users', label: 'List end-users', method: 'GET', path: '/auth/{ref}/users?limit=20', auth: 'console' },
  { id: 'invoke-function', label: 'Invoke an edge function', method: 'POST', path: '/functions/v1/{ref}/{slug}', auth: 'apikey', needsSlug: true, bodyLabel: 'Input (JSON)', bodyPlaceholder: '{}' },
  { id: 'list-buckets', label: 'List storage buckets', method: 'GET', path: '/storage/v1/{ref}/buckets', auth: 'console' },
];

export default function ApiDocsTab({
  project,
  apiKey,
  anonKey,
  onKeysSaved,
}: {
  project: Project;
  apiKey: string | null;
  anonKey: string | null;
  onKeysSaved: () => void;
}) {
  const [pasteKey, setPasteKey] = useState('');
  const [pasteAnon, setPasteAnon] = useState('');
  const [savedMsg, setSavedMsg] = useState('');
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);

  // 8.4 Try-it-out state.
  const [tryId, setTryId] = useState(TRY_ENDPOINTS[1].id);
  const [tryTable, setTryTable] = useState('posts');
  const [trySlug, setTrySlug] = useState('hello');
  const [tryBody, setTryBody] = useState('{"title":"Hello"}');
  const [tryResult, setTryResult] = useState<{ status: number; body: string } | null>(null);
  const [tryError, setTryError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const tryEndpoint = TRY_ENDPOINTS.find((e) => e.id === tryId) ?? TRY_ENDPOINTS[0];

  async function sendTryIt() {
    setSending(true);
    setTryError(null);
    setTryResult(null);
    try {
      let body: unknown;
      if (tryEndpoint.method === 'POST') {
        try {
          body = tryBody.trim() ? JSON.parse(tryBody) : {};
        } catch {
          throw new Error('Request body must be valid JSON');
        }
      }
      const path = tryEndpoint.path
        .replace('{ref}', project.ref)
        .replace('{table}', encodeURIComponent(tryTable.trim()))
        .replace('{slug}', encodeURIComponent(trySlug.trim()));
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (tryEndpoint.auth === 'apikey') {
        if (!apiKey) throw new Error('This endpoint needs the project API key — fetch or paste it above first.');
        headers['apikey'] = apiKey;
      } else if (tryEndpoint.auth === 'console') {
        const token = getConsoleToken();
        if (!token) throw new Error('This endpoint needs your console session — log in again.');
        headers['Authorization'] = `Bearer ${token}`;
      }
      const res = await fetch(`${API_URL}${path}`, {
        method: tryEndpoint.method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let pretty = text;
      try {
        pretty = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* keep raw text */
      }
      setTryResult({ status: res.status, body: pretty });
    } catch (err) {
      setTryError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setSending(false);
    }
  }

  // Keys are retrievable from the server (GET /projects/:ref/keys), so a
  // project created elsewhere still shows its keys here.
  const fetchKeys = useCallback(async () => {
    if (apiKey) return; // already known in this browser
    setKeysLoading(true);
    setKeysError(null);
    try {
      const keys = await api<{ apiKey: string; anonKey: string }>(`/projects/${project.ref}/keys`);
      saveProjectKeys(project.ref, keys);
      onKeysSaved();
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : 'Failed to load keys');
    } finally {
      setKeysLoading(false);
    }
  }, [apiKey, project.ref, onKeysSaved]);

  useEffect(() => {
    fetchKeys();
  }, [fetchKeys]);

  async function rotateKeys() {
    if (!window.confirm(
      'Rotate the project keys? The current API key, anon key and end-user JWTs will stop working immediately. Update any app using the old keys.',
    )) return;
    setRotating(true);
    setKeysError(null);
    try {
      const keys = await api<{ apiKey: string; anonKey: string }>(
        `/projects/${project.ref}/keys/rotate`,
        { method: 'POST', body: {} },
      );
      saveProjectKeys(project.ref, keys);
      setSavedMsg('Keys rotated — old keys no longer work.');
      onKeysSaved();
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : 'Key rotation failed');
    } finally {
      setRotating(false);
    }
  }

  const exampleTable = 'posts';

  const curlExamples = `# Project ref: ${project.ref}
# Base URL: ${API_URL}

# --- Tables (auto REST) ---
# List rows (project API key)
curl -H "apikey: <PROJECT_API_KEY>" \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}?limit=20&offset=0"

# Filter + order: title equals "Hello", newest first
curl -H "apikey: <PROJECT_API_KEY>" \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}?title=eq.Hello&order=created_at.desc"

# Insert a row
curl -X POST -H "apikey: <PROJECT_API_KEY>" -H "Content-Type: application/json" \\
  -d '{"title":"Hello","body":"First post"}' \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}"

# Update rows (filter in query)
curl -X PATCH -H "apikey: <PROJECT_API_KEY>" -H "Content-Type: application/json" \\
  -d '{"title":"Updated"}' \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}?id=eq.<id>"

# Delete a row
curl -X DELETE -H "apikey: <PROJECT_API_KEY>" \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}?id=eq.<id>"

# --- End-user auth ---
curl -X POST -H "Content-Type: application/json" \\
  -d '{"email":"user@example.com","password":"secret"}' \\
  "${API_URL}/auth/${project.ref}/signup"

# --- Realtime (WebSocket) ---
# Connect to ${API_URL.replace(/^http/, 'ws')}/realtime/v1 and send:
#   {"type":"subscribe","project":"${project.ref}","table":"${exampleTable}"}
# You will receive {"type":"change","event":"INSERT","table":"...","row":{...}}`;

  function savePasted() {
    if (!pasteKey.trim()) return;
    saveProjectKeys(project.ref, { apiKey: pasteKey.trim(), anonKey: pasteAnon.trim() });
    setSavedMsg('Keys saved in this browser (localStorage).');
    setPasteKey('');
    setPasteAnon('');
    onKeysSaved();
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Project keys</h2>
        <div className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Project ref</span>
            <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">{project.ref}</code>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">API key</span>
            {apiKey ? (
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">{apiKey}</code>
                <CopyButton text={apiKey} />
              </span>
            ) : (
              <span className="text-amber-300">Not saved in this browser</span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Anon key</span>
            {anonKey ? (
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">{anonKey}</code>
                <CopyButton text={anonKey} />
              </span>
            ) : (
              <span className="text-amber-300">Not saved in this browser</span>
            )}
          </div>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-zinc-500">
          Keys are fetched from the server (GET /projects/{project.ref}/keys), so they are
          available even if this browser never created the project. Rotate them below if they
          leak — rotation also regenerates the per-project JWT secret, so old end-user tokens
          stop working too.
        </p>
        <ErrorBox error={keysError} />
        {keysLoading && <div className="mt-3"><Spinner label="Loading keys…" /></div>}
        {savedMsg && <p className="mt-3 text-sm text-emerald-300">{savedMsg}</p>}
        <div className="mt-3">
          <Button
            variant="danger"
            onClick={rotateKeys}
            disabled={rotating}
          >
            {rotating ? 'Rotating…' : 'Rotate keys'}
          </Button>
        </div>
      </Card>

      {!apiKey && (
        <Card>
          <h2 className="mb-1 text-sm font-semibold text-zinc-100">Paste keys for this project</h2>
          <p className="mb-3 text-xs text-zinc-500">
            Created this project elsewhere, or cleared browser storage? Paste the keys here to
            enable the Tables, Storage and Functions tabs.
          </p>
          <div className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="paste-apikey">API key</label>
              <Input id="paste-apikey" value={pasteKey} onChange={(e) => setPasteKey(e.target.value)} placeholder="fbk_…" />
            </div>
            <div>
              <label className={labelCls} htmlFor="paste-anonkey">Anon key (optional)</label>
              <Input id="paste-anonkey" value={pasteAnon} onChange={(e) => setPasteAnon(e.target.value)} placeholder="anon key" />
            </div>
            <Button variant="secondary" onClick={savePasted} disabled={!pasteKey.trim()}>
              Save keys in this browser
            </Button>
            {savedMsg && <p className="text-sm text-emerald-300">{savedMsg}</p>}
          </div>
        </Card>
      )}

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Try it out</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Send a real request to the live backend with this project's key and see the
          real status + response. API-key endpoints use the key above; console endpoints
          use your console session.
        </p>
        <div className="space-y-3">
          <div>
            <label className={labelCls} htmlFor="try-endpoint">Endpoint</label>
            <Select
              id="try-endpoint"
              value={tryId}
              onChange={(e) => {
                const next = TRY_ENDPOINTS.find((x) => x.id === e.target.value) ?? TRY_ENDPOINTS[0];
                setTryId(next.id);
                if (next.bodyPlaceholder) setTryBody(next.bodyPlaceholder);
                setTryResult(null);
                setTryError(null);
              }}
            >
              {TRY_ENDPOINTS.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.method} — {e.label}
                </option>
              ))}
            </Select>
          </div>
          <p className="font-mono text-xs text-zinc-400">
            {tryEndpoint.method}{' '}
            {tryEndpoint.path.replace('{ref}', project.ref)}
            <span className="ml-2 text-zinc-500">
              · auth: {tryEndpoint.auth === 'apikey' ? 'project API key' : tryEndpoint.auth === 'console' ? 'console JWT' : 'none'}
            </span>
          </p>
          {tryEndpoint.needsTable && (
            <div>
              <label className={labelCls} htmlFor="try-table">Table</label>
              <Input id="try-table" value={tryTable} onChange={(e) => setTryTable(e.target.value)} placeholder="posts" />
            </div>
          )}
          {tryEndpoint.needsSlug && (
            <div>
              <label className={labelCls} htmlFor="try-slug">Function slug</label>
              <Input id="try-slug" value={trySlug} onChange={(e) => setTrySlug(e.target.value)} placeholder="hello" />
            </div>
          )}
          {tryEndpoint.method === 'POST' && (
            <div>
              <label className={labelCls} htmlFor="try-body">{tryEndpoint.bodyLabel ?? 'Body (JSON)'}</label>
              <Textarea id="try-body" rows={4} value={tryBody} onChange={(e) => setTryBody(e.target.value)} />
            </div>
          )}
          <ErrorBox error={tryError} />
          <Button onClick={sendTryIt} disabled={sending}>
            {sending ? 'Sending…' : `Send ${tryEndpoint.method} request`}
          </Button>
          {tryResult && (
            <div>
              <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
                Response — HTTP {tryResult.status}
                {tryResult.status >= 200 && tryResult.status < 300 ? (
                  <span className="ml-2 text-emerald-300">success</span>
                ) : (
                  <span className="ml-2 text-red-300">error</span>
                )}
              </p>
              <CodeBlock code={tryResult.body} lang="json" />
            </div>
          )}
        </div>
      </Card>

      <Card>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-100">API examples</h2>
          <CopyButton text={curlExamples} label="Copy all" />
        </div>
        <CodeBlock code={curlExamples} lang="bash" />
        <p className="mt-3 text-xs text-zinc-500">
          The table examples use <code className="font-mono">posts</code> as a placeholder — replace
          it with one of your project's real tables. Auth header: the project API key can be sent
          as the <code className="font-mono">apikey</code> header or as{' '}
          <code className="font-mono">Authorization: Bearer &lt;api key&gt;</code> (SPEC section 4).
        </p>
      </Card>
    </div>
  );
}
