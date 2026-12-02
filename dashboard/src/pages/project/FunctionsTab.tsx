import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, API_URL } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Input, Spinner, Textarea, labelCls } from '../../components/ui';

const HELLO_WORLD = `// Hello-world edge function.
// The code runs as a function body in the vm sandbox (30s timeout).
// Available: \`input\` (the JSON request body) and \`ctx\`
// (\`ctx.project\` = project ref, \`ctx.baseUrl\` = this backend's URL,
// \`ctx.secrets\` = the project's server secrets).
// Return any JSON value. No \`require\`. fetch works two ways:
//  - the project's own DB API via ctx.baseUrl (api key injected);
//  - ANY public http(s) URL — a payment gateway, Google, WhatsApp API,
//    any public API. Private/loopback/link-local targets are blocked
//    (SSRF protection), and redirects to them are blocked too.
// require() works only for the allowlisted packages 'uuid' and
// 'dayjs' — every other module (fs, child_process, http, …) is rejected.
return { message: "Hello, " + (input.name || "world") + "!", at: new Date().toISOString() };
`;

const EXTERNAL_EXAMPLE = `// Call an external API with a server secret.
// Set the secret first on the Secrets page (e.g. key API_TOKEN), then
// this function sends it as an Authorization header. The secret value
// never leaves the server except inside this request — it is never
// returned to the dashboard or logged.
const token = ctx.secrets.API_TOKEN;
const res = await fetch("https://httpbin.org/headers", {
  headers: token ? { Authorization: "Bearer " + token } : {},
});
const data = await res.json();
return {
  status: res.status,
  auth_header_sent: Boolean(data.headers && data.headers.Authorization),
  hint: token ? "secret was sent" : "no API_TOKEN secret set — see the Secrets page",
};
`;

interface DeployedFunction {
  slug: string;
  updated_at?: string;
  version?: number;
  cron?: string | null;
}

interface FunctionLog {
  id: string;
  invocation_id: string;
  trigger: string;
  level: string;
  message: string;
  created_at: string;
}

interface FunctionVersion {
  version: number;
  created_by?: string | null;
  created_at: string;
  code_length?: number;
}

interface FunctionSchedule {
  slug: string;
  cron: string;
  active: boolean;
  last_run_at?: string | null;
  last_status?: string | null;
  last_error?: string | null;
  next_run_at?: string | null;
}

// ---------------------------------------------------------------------------
// Tabs inside the Functions page (route stays #/project/:ref/functions).
// ---------------------------------------------------------------------------

const TABS = [
  { id: 'functions', label: 'Fungsi' },
  { id: 'invoke', label: 'Invoke' },
  { id: 'logs', label: 'Log' },
  { id: 'versions', label: 'Versi & Jadwal' },
  { id: 'api', label: 'API Reference' },
] as const;

type FunctionsTabId = (typeof TABS)[number]['id'];

function isTabId(value: string | null): value is FunctionsTabId {
  return (TABS as readonly { id: string }[]).some((t) => t.id === value);
}

export default function FunctionsTab({ ref, apiKey }: { ref: string; apiKey: string | null }) {
  const [activeTab, setActiveTab] = useState<FunctionsTabId>(() => {
    const saved = localStorage.getItem('forgebase-functions-tab');
    return isTabId(saved) ? saved : 'functions';
  });
  const [slug, setSlug] = useState('hello_world');
  const [code, setCode] = useState(HELLO_WORLD);
  const [deploying, setDeploying] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [deployed, setDeployed] = useState<DeployedFunction[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [invokeSlug, setInvokeSlug] = useState('hello_world');
  const [invokeInput, setInvokeInput] = useState('{"name": "ForgeBase"}');
  const [invoking, setInvoking] = useState(false);
  const [invokeError, setInvokeError] = useState<string | null>(null);
  const [invokeResult, setInvokeResult] = useState<unknown>(null);
  // Log viewer / versions / schedule for the selected function.
  const [selectedSlug, setSelectedSlug] = useState('hello_world');
  const [logs, setLogs] = useState<FunctionLog[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [versions, setVersions] = useState<FunctionVersion[]>([]);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [schedule, setSchedule] = useState<FunctionSchedule | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [cronExpr, setCronExpr] = useState('* * * * *');
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);

  function changeTab(id: FunctionsTabId) {
    setActiveTab(id);
    localStorage.setItem('forgebase-functions-tab', id);
  }

  const loadFunctionDetails = useCallback(async (slug: string) => {
    setLogsLoading(true);
    setLogsError(null);
    setVersionsError(null);
    setScheduleError(null);
    try {
      const res = await api<{ data: FunctionLog[] }>(`/functions/v1/${ref}/${slug}/logs?limit=100`);
      setLogs(res.data);
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : 'Failed to load logs');
      setLogs([]);
    } finally {
      setLogsLoading(false);
    }
    try {
      const vers = await api<FunctionVersion[]>(`/functions/v1/${ref}/${slug}/versions`);
      setVersions(vers);
    } catch (err) {
      setVersionsError(err instanceof Error ? err.message : 'Failed to load versions');
      setVersions([]);
    }
    try {
      const sched = await api<FunctionSchedule>(`/functions/v1/${ref}/${slug}/schedule`);
      setSchedule(sched);
      setCronExpr(sched.cron);
    } catch {
      setSchedule(null);
    }
  }, [ref]);

  useEffect(() => {
    loadFunctionDetails(selectedSlug);
  }, [selectedSlug, loadFunctionDetails]);

  const loadFunctions = useCallback(async () => {
    setListLoading(true);
    setListError(null);
    try {
      const list = await api<DeployedFunction[]>(`/functions/v1/${ref}`);
      setDeployed(list);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Failed to list functions');
    } finally {
      setListLoading(false);
    }
  }, [ref]);

  useEffect(() => {
    loadFunctions();
  }, [loadFunctions]);

  async function deploy(e: FormEvent) {
    e.preventDefault();
    if (!slug.trim() || !code.trim()) return;
    setDeploying(true);
    setDeployError(null);
    try {
      await api(`/functions/v1/${ref}`, { method: 'POST', body: { slug: slug.trim(), code } });
      setInvokeSlug(slug.trim());
      await loadFunctions();
    } catch (err) {
      setDeployError(err instanceof Error ? err.message : 'Deploy failed');
    } finally {
      setDeploying(false);
    }
  }

  async function invoke(e: FormEvent) {
    e.preventDefault();
    if (!invokeSlug.trim()) return;
    if (!apiKey) {
      setInvokeError('A project API key is required to invoke a function (SPEC). Paste it in the API Docs tab.');
      return;
    }
    let input: unknown = {};
    try {
      input = invokeInput.trim() ? JSON.parse(invokeInput) : {};
    } catch {
      setInvokeError('Invoke input is not valid JSON.');
      return;
    }
    setInvoking(true);
    setInvokeError(null);
    setInvokeResult(null);
    try {
      const res = await api<unknown>(`/functions/v1/${ref}/${invokeSlug.trim()}`, {
        method: 'POST',
        apiKey,
        console: false,
        body: input,
      });
      setInvokeResult(res);
    } catch (err) {
      setInvokeError(err instanceof Error ? err.message : 'Invoke failed');
    } finally {
      setInvoking(false);
    }
  }

  async function rollback(version: number) {
    setRollbackError(null);
    try {
      await api(`/functions/v1/${ref}/${selectedSlug}/versions/${version}/rollback`, { method: 'POST' });
      await loadFunctionDetails(selectedSlug);
      await loadFunctions();
    } catch (err) {
      setRollbackError(err instanceof Error ? err.message : 'Rollback failed');
    }
  }

  async function saveSchedule(e: FormEvent) {
    e.preventDefault();
    setSavingSchedule(true);
    setScheduleError(null);
    try {
      const sched = await api<FunctionSchedule>(`/functions/v1/${ref}/${selectedSlug}/schedule`, {
        method: 'POST',
        body: { cron: cronExpr.trim() },
      });
      setSchedule(sched);
      await loadFunctions();
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : 'Failed to save schedule');
    } finally {
      setSavingSchedule(false);
    }
  }

  async function clearSchedule() {
    setScheduleError(null);
    try {
      await api(`/functions/v1/${ref}/${selectedSlug}/schedule`, { method: 'DELETE' });
      setSchedule(null);
      await loadFunctions();
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : 'Failed to clear schedule');
    }
  }

  return (
    <div className="space-y-6">
      <div
        className="flex gap-1 overflow-x-auto border-b border-zinc-800"
        role="tablist"
        aria-label="Edge functions"
      >
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={activeTab === t.id}
            onClick={() => changeTab(t.id)}
            className={`whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium ${
              activeTab === t.id
                ? 'border-emerald-500 text-zinc-50'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {activeTab === 'functions' && (
        <Card>
          <h2 className="mb-1 text-sm font-semibold text-zinc-100">Deploy edge function</h2>
          <p className="mb-4 text-xs leading-relaxed text-zinc-500">
            JavaScript stored in Postgres and run in a Node <code className="font-mono">vm</code> sandbox
            (30s timeout, configurable with <code className="font-mono">EDGE_FUNCTION_TIMEOUT_MS</code>).
            <code className="font-mono">fetch</code> can call the project's own DB API (api key injected)
            and any public http(s) URL — a payment gateway, Google, WhatsApp API, any public API —
            using secrets from <code className="font-mono">ctx.secrets</code> as headers. Private,
            loopback, and link-local targets (including cloud metadata) are blocked, and redirects to
            them are blocked too. Slugs allow only <code className="font-mono">[a-z0-9_]</code> —
            no hyphens. The code is a function body: use <code className="font-mono">input</code> and{' '}
            <code className="font-mono">ctx</code>, and <code className="font-mono">return</code> JSON.
          </p>
          <form onSubmit={deploy} className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="fn-slug">Slug</label>
              <Input id="fn-slug" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="hello_world" pattern="[a-z0-9_]+" title="Lowercase letters, digits and underscores only — hyphens are rejected by the backend" />
            </div>
            <div>
              <label className={labelCls} htmlFor="fn-code">Code</label>
              <Textarea id="fn-code" rows={24} className="resize-y" value={code} onChange={(e) => setCode(e.target.value)} spellCheck={false} />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={deploying || !slug.trim() || !code.trim()}>
                {deploying ? 'Deploying…' : 'Deploy function'}
              </Button>
              <Button variant="secondary" onClick={() => setCode(HELLO_WORLD)}>
                Reset to hello-world
              </Button>
              <Button variant="secondary" onClick={() => { setSlug('call_external_api'); setCode(EXTERNAL_EXAMPLE); }}>
                Load external-API example
              </Button>
            </div>
            <ErrorBox error={deployError} />
          </form>
          <div className="mt-4">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
              Deployed functions
            </h3>
            <ErrorBox error={listError} />
            {listLoading ? (
              <Spinner label="Loading functions…" />
            ) : deployed.length === 0 ? (
              <p className="text-xs text-zinc-500">No functions deployed yet.</p>
            ) : (
              <ul className="space-y-1">
                {deployed.map((f) => (
                  <li key={f.slug} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <button
                      type="button"
                      className="font-mono text-sm text-emerald-300 hover:underline"
                      onClick={() => { setInvokeSlug(f.slug); setSelectedSlug(f.slug); }}
                    >
                      {f.slug}
                    </button>
                    {f.version !== undefined && f.version !== null && (
                      <span className="text-xs text-zinc-500">v{f.version}</span>
                    )}
                    {f.cron && (
                      <span className="text-xs text-zinc-500">cron {f.cron}</span>
                    )}
                    {f.updated_at && (
                      <span className="text-xs text-zinc-500">
                        {new Date(f.updated_at).toLocaleString()}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      )}

      {activeTab === 'invoke' && (
        <Card>
          <h2 className="mb-1 text-sm font-semibold text-zinc-100">Invoke function</h2>
          <p className="mb-4 text-xs text-zinc-500">
            POST /functions/v1/{ref}/&lt;slug&gt; with the project API key.
          </p>
          {!apiKey && (
            <p className="mb-3 text-sm text-amber-300">
              A project API key is required to invoke. Paste it in the API Docs tab.
            </p>
          )}
          <form onSubmit={invoke} className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="invoke-slug">Slug</label>
              <Input id="invoke-slug" value={invokeSlug} onChange={(e) => setInvokeSlug(e.target.value)} placeholder="hello_world" />
            </div>
            <div>
              <label className={labelCls} htmlFor="invoke-input">JSON input</label>
              <Textarea id="invoke-input" rows={4} value={invokeInput} onChange={(e) => setInvokeInput(e.target.value)} spellCheck={false} />
            </div>
            <Button type="submit" disabled={invoking || !apiKey || !invokeSlug.trim()}>
              {invoking ? 'Invoking…' : 'Invoke'}
            </Button>
            <ErrorBox error={invokeError} />
          </form>
          {invokeResult !== null && (
            <div className="mt-4">
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">Result</h3>
              <CodeBlock code={JSON.stringify(invokeResult, null, 2)} lang="json" />
            </div>
          )}
        </Card>
      )}

      {activeTab === 'logs' && (
        <Card>
          <h2 className="mb-1 text-sm font-semibold text-zinc-100">
            Logs — <span className="font-mono">{selectedSlug}</span>
          </h2>
          <p className="mb-3 text-xs text-zinc-500">
            Stored console output for every invocation (manual and cron), newest first.
            Secret values are never stored — a logged secret appears as [redacted].
          </p>
          <ErrorBox error={logsError} />
          <div className="mb-3 flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => loadFunctionDetails(selectedSlug)}>
              Refresh logs
            </Button>
            <select
              className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-200"
              value={selectedSlug}
              onChange={(e) => { setSelectedSlug(e.target.value); setInvokeSlug(e.target.value); }}
            >
              {deployed.map((f) => (
                <option key={f.slug} value={f.slug}>{f.slug}</option>
              ))}
            </select>
          </div>
          {logsLoading ? (
            <Spinner label="Loading logs…" />
          ) : logs.length === 0 ? (
            <p className="text-xs text-zinc-500">No log lines yet — invoke the function first.</p>
          ) : (
            <ul className="max-h-80 space-y-1 overflow-y-auto font-mono text-xs">
              {logs.map((l) => (
                <li key={l.id} className="overflow-x-auto rounded bg-zinc-900 px-2 py-1">
                  <span className="text-zinc-500">{new Date(l.created_at).toLocaleString()}</span>{' '}
                  <span className={l.level === 'error' ? 'text-red-300' : 'text-emerald-300'}>[{l.level}]</span>{' '}
                  <span className="text-zinc-400">({l.trigger})</span>{' '}
                  <span className="break-words text-zinc-200">{l.message}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {activeTab === 'versions' && (
        <div className="space-y-6">
          <Card>
            <h2 className="mb-1 text-sm font-semibold text-zinc-100">
              Versions — <span className="font-mono">{selectedSlug}</span>
            </h2>
            <p className="mb-3 text-xs text-zinc-500">
              Every deploy is kept. Rolling back deploys the old code as a new version —
              history is never changed.
            </p>
            <ErrorBox error={versionsError} />
            <ErrorBox error={rollbackError} />
            {versions.length === 0 ? (
              <p className="text-xs text-zinc-500">No versions yet.</p>
            ) : (
              <ul className="space-y-1 text-xs">
                {versions.map((v, i) => (
                  <li key={v.version} className="flex flex-wrap items-center gap-2 rounded bg-zinc-900 px-2 py-1">
                    <span className="font-mono text-zinc-200">v{v.version}</span>
                    {i === 0 && <span className="text-emerald-300">current</span>}
                    <span className="text-zinc-500">{new Date(v.created_at).toLocaleString()}</span>
                    {v.created_by && <span className="text-zinc-500">{v.created_by}</span>}
                    {i !== 0 && (
                      <Button variant="secondary" onClick={() => rollback(v.version)}>
                        Roll back to v{v.version}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card>
            <h2 className="mb-1 text-sm font-semibold text-zinc-100">
              Schedule (cron) — <span className="font-mono">{selectedSlug}</span>
            </h2>
            <p className="mb-3 text-xs text-zinc-500">
              Standard 5-field cron (minute hour day-of-month month day-of-week, UTC).
              The server ticker checks every 10 seconds and invokes due functions with{' '}
              <code className="font-mono">ctx.trigger === 'cron'</code>. Every run is
              recorded (see Logs) with its status.
            </p>
            <form onSubmit={saveSchedule} className="space-y-3">
              <div>
                <label className={labelCls} htmlFor="cron-expr">Cron expression</label>
                <Input id="cron-expr" value={cronExpr} onChange={(e) => setCronExpr(e.target.value)} placeholder="* * * * *" />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={savingSchedule || !cronExpr.trim()}>
                  {savingSchedule ? 'Saving…' : 'Set schedule'}
                </Button>
                {schedule && (
                  <Button variant="secondary" onClick={clearSchedule}>
                    Clear schedule
                  </Button>
                )}
              </div>
              <ErrorBox error={scheduleError} />
            </form>
            {schedule && (
              <dl className="mt-3 space-y-1 text-xs text-zinc-400">
                <div><dt className="inline text-zinc-500">Expression: </dt><dd className="inline font-mono break-all text-zinc-200">{schedule.cron}</dd></div>
                <div><dt className="inline text-zinc-500">Next run: </dt><dd className="inline">{schedule.next_run_at ? new Date(schedule.next_run_at).toLocaleString() : '—'}</dd></div>
                <div><dt className="inline text-zinc-500">Last run: </dt><dd className="inline">{schedule.last_run_at ? `${new Date(schedule.last_run_at).toLocaleString()} — ${schedule.last_status}` : 'never'}</dd></div>
                {schedule.last_error && (
                  <div><dt className="inline text-zinc-500">Last error: </dt><dd className="inline break-words text-red-300">{schedule.last_error}</dd></div>
                )}
              </dl>
            )}
          </Card>
        </div>
      )}

      {activeTab === 'api' && (
        <Card>
          <h2 className="mb-2 text-sm font-semibold text-zinc-100">API reference</h2>
          <CodeBlock
            lang="bash"
            code={`# Deploy (console JWT)
curl -X POST -H "Authorization: Bearer <CONSOLE_JWT>" \\
  -H "Content-Type: application/json" \\
  -d '{"slug":"hello_world","code":"return {message: \\"Hello, \\" + (input.name || \\"world\\") + \\"!\\"};"}' \\
  ${API_URL}/functions/v1/${ref}

# Invoke (project API key)
curl -X POST -H "apikey: <PROJECT_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"ForgeBase"}' \\
  ${API_URL}/functions/v1/${ref}/hello_world

# Logs / versions / schedule (console JWT)
curl ${API_URL}/functions/v1/${ref}/hello_world/logs
curl ${API_URL}/functions/v1/${ref}/hello_world/versions
curl -X POST ${API_URL}/functions/v1/${ref}/hello_world/versions/1/rollback
curl -X POST -d '{"cron":"* * * * *"}' ${API_URL}/functions/v1/${ref}/hello_world/schedule`}
          />
        </Card>
      )}
    </div>
  );
}
