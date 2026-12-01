// Project overview: keys (copy + rotate), per-table row counts, quick stats.

import { useCallback, useEffect, useState } from 'react';
import { api, saveProjectKeys, type TableDef, type UsageResponse } from '../../lib/api';
import { navigate, projectUrl } from '../../lib/router';
import { Button, Card, CopyButton, ErrorBox, Spinner } from '../../components/ui';
import type { ProjectPageProps } from './ProjectLayout';

interface TableStat {
  name: string;
  columns: number;
  rows: number | null;
}

export default function ProjectOverview({ project, apiKey, anonKey, onKeysSaved }: ProjectPageProps) {
  const [tables, setTables] = useState<TableStat[]>([]);
  const [usersCount, setUsersCount] = useState<number | null>(null);
  const [bucketsCount, setBucketsCount] = useState<number | null>(null);
  const [functionsCount, setFunctionsCount] = useState<number | null>(null);
  const [secretsCount, setSecretsCount] = useState<number | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotateMsg, setRotateMsg] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const defs = await api<TableDef[]>(`/api/v1/${project.ref}/tables`);
      const withRows = await Promise.all(
        defs.map(async (t): Promise<TableStat> => {
          let rows: number | null = null;
          if (apiKey) {
            try {
              const res = await api<{ count: number }>(
                `/api/v1/${project.ref}/tables/${t.name}?limit=0&offset=0`,
                { apiKey, console: false },
              );
              rows = res.count;
            } catch {
              rows = null;
            }
          }
          return { name: t.name, columns: t.columns.length, rows };
        }),
      );
      setTables(withRows);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load tables');
    }
    // Best-effort counters — a missing key leaves them unknown, not broken.
    api<{ count: number }>(`/auth/${project.ref}/users?limit=0&offset=0`)
      .then((r) => setUsersCount(r.count))
      .catch(() => undefined);
    api<{ name: string }[]>(`/storage/v1/${project.ref}/buckets`)
      .then((b) => setBucketsCount(b.length))
      .catch(() => undefined);
    api<{ slug: string }[]>(`/functions/v1/${project.ref}`)
      .then((f) => setFunctionsCount(f.length))
      .catch(() => undefined);
    api<{ key: string }[]>(`/api/v1/${project.ref}/secrets`)
      .then((s) => setSecretsCount(s.length))
      .catch(() => undefined);
    api<UsageResponse>(`/api/v1/${project.ref}/usage?days=30`)
      .then(setUsage)
      .catch(() => undefined);
    setLoading(false);
  }, [project.ref, apiKey]);

  useEffect(() => {
    load();
  }, [load]);

  async function rotateKeys() {
    if (
      !window.confirm(
        'Rotate the project keys? The current API key, anon key and end-user JWTs will stop working immediately. Update any app using the old keys.',
      )
    )
      return;
    setRotating(true);
    setRotateMsg('');
    try {
      const keys = await api<{ apiKey: string; anonKey: string }>(
        `/projects/${project.ref}/keys/rotate`,
        { method: 'POST', body: {} },
      );
      saveProjectKeys(project.ref, keys);
      setRotateMsg('Keys rotated — old keys no longer work.');
      onKeysSaved();
    } catch (err) {
      setRotateMsg(err instanceof Error ? err.message : 'Key rotation failed');
    } finally {
      setRotating(false);
    }
  }

  const stats = [
    { label: 'Tables', value: tables.length, href: projectUrl(project.ref, 'tables') },
    { label: 'End-users', value: usersCount, href: projectUrl(project.ref, 'auth') },
    { label: 'Storage buckets', value: bucketsCount, href: projectUrl(project.ref, 'storage') },
    { label: 'Edge functions', value: functionsCount, href: projectUrl(project.ref, 'functions') },
    { label: 'Secrets', value: secretsCount, href: projectUrl(project.ref, 'secrets') },
  ];

  return (
    <div className="space-y-6">
      <ErrorBox error={error} />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {stats.map((s) => (
          <a key={s.label} href={s.href}>
            <Card className="hover:border-emerald-700">
              <p className="text-xs font-medium uppercase tracking-wide text-zinc-400">{s.label}</p>
              <p className="mt-1 text-3xl font-semibold text-zinc-50">
                {s.value === null ? '—' : s.value}
              </p>
            </Card>
          </a>
        ))}
      </div>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Project keys</h2>
        <div className="space-y-3 text-sm">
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
        {rotateMsg && <p className="mt-3 text-sm text-emerald-300">{rotateMsg}</p>}
        <div className="mt-3 flex gap-2">
          <Button variant="danger" onClick={rotateKeys} disabled={rotating}>
            {rotating ? 'Rotating…' : 'Rotate keys'}
          </Button>
          <Button variant="secondary" onClick={() => navigate(projectUrl(project.ref, 'api'))}>
            API Docs
          </Button>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-zinc-500">
          Rotation regenerates both keys and the per-project JWT secret, so old end-user tokens
          stop working too. Keys are fetched from the server, so they are available even if this
          browser never created the project.
        </p>
      </Card>

      <Card>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-100">Usage (last 30 days)</h2>
          <Button variant="secondary" onClick={() => navigate(projectUrl(project.ref, 'usage'))}>
            Full usage
          </Button>
        </div>
        {usage === null ? (
          <p className="text-sm text-zinc-400">Usage data unavailable.</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4 text-sm">
            <div>
              <p className="text-xs uppercase tracking-wide text-zinc-400">Requests</p>
              <p className="mt-1 text-2xl font-semibold text-zinc-50">{usage.requests.total}</p>
            </div>
            <div>
              <p className="text-xs uppercase tracking-wide text-zinc-400">Total rows</p>
              <p className="mt-1 text-2xl font-semibold text-zinc-50">{usage.total_rows}</p>
            </div>
            <div>
              <p className="text-xs uppercase tracking-wide text-zinc-400">Storage on disk</p>
              <p className="mt-1 text-2xl font-semibold text-zinc-50">
                {(usage.storage.bytes_disk / 1024).toFixed(1)} KB
              </p>
              <p className="text-xs text-zinc-500">{usage.storage.files} file(s)</p>
            </div>
            <div>
              <p className="text-xs uppercase tracking-wide text-zinc-400">Function invocations</p>
              <p className="mt-1 text-2xl font-semibold text-zinc-50">{usage.functions.total_invocations}</p>
              <p className="text-xs text-zinc-500">{usage.end_users} end-user(s)</p>
            </div>
          </div>
        )}
      </Card>

      <Card>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-100">Tables</h2>
          <Button variant="secondary" onClick={load} disabled={loading}>
            Refresh
          </Button>
        </div>
        {loading ? (
          <Spinner label="Loading tables…" />
        ) : tables.length === 0 ? (
          <p className="text-sm text-zinc-400">
            No tables yet. <a href={projectUrl(project.ref, 'tables')} className="text-emerald-300 underline">Create one in the Table Editor</a>.
          </p>
        ) : (
          <ul className="divide-y divide-zinc-800">
            {tables.map((t) => (
              <li key={t.name} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <a
                  href={projectUrl(project.ref, 'tables')}
                  className="font-mono text-sm text-zinc-100 hover:text-emerald-300"
                >
                  {t.name}
                </a>
                <span className="text-xs text-zinc-500">
                  {t.columns} columns · {t.rows === null ? 'row count needs the API key' : `${t.rows} rows`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
