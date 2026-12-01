// Usage — real counts from GET /api/v1/:ref/usage: table row counts
// (real SELECT count(*)), storage bytes on disk, function invocations
// from forge.function_runs, end-user counts, audit writes, and daily
// request counts per route group from forge.usage_daily.

import { useCallback, useEffect, useState } from 'react';
import { api, type UsageResponse } from '../../lib/api';
import { Button, Card, ErrorBox, Spinner } from '../../components/ui';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export default function UsagePage({ ref }: { ref: string }) {
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState(30);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setUsage(await api<UsageResponse>(`/api/v1/${ref}/usage?days=${days}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load usage');
    } finally {
      setLoading(false);
    }
  }, [ref, days]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="space-y-6">
      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Usage</h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500">
              Real counts from live data — no estimates. Table rows are counted with{' '}
              <code className="font-mono">SELECT count(*)</code>, storage is measured on disk,
              function invocations come from the run records, and requests are counted per
              day per route group.
            </p>
          </div>
          <span className="flex items-center gap-2">
            <select
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-sm text-zinc-100"
            >
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
            </select>
            <Button variant="secondary" onClick={load} disabled={loading}>
              Refresh
            </Button>
          </span>
        </div>
        <ErrorBox error={error} />
        {loading ? (
          <Spinner label="Loading usage…" />
        ) : !usage ? (
          <p className="text-sm text-zinc-400">No usage data.</p>
        ) : (
          <div className="space-y-6">
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-md border border-zinc-800 px-3 py-2">
                <p className="text-xs uppercase tracking-wide text-zinc-400">Requests ({usage.days}d)</p>
                <p className="mt-1 text-2xl font-semibold text-zinc-50">{usage.requests.total}</p>
              </div>
              <div className="rounded-md border border-zinc-800 px-3 py-2">
                <p className="text-xs uppercase tracking-wide text-zinc-400">Total rows</p>
                <p className="mt-1 text-2xl font-semibold text-zinc-50">{usage.total_rows}</p>
              </div>
              <div className="rounded-md border border-zinc-800 px-3 py-2">
                <p className="text-xs uppercase tracking-wide text-zinc-400">Storage on disk</p>
                <p className="mt-1 text-2xl font-semibold text-zinc-50">{formatBytes(usage.storage.bytes_disk)}</p>
                <p className="text-xs text-zinc-500">
                  {usage.storage.files} file(s) · {formatBytes(usage.storage.bytes_db)} in metadata
                </p>
              </div>
              <div className="rounded-md border border-zinc-800 px-3 py-2">
                <p className="text-xs uppercase tracking-wide text-zinc-400">Function invocations</p>
                <p className="mt-1 text-2xl font-semibold text-zinc-50">{usage.functions.total_invocations}</p>
                <p className="text-xs text-zinc-500">
                  {usage.end_users} end-user(s) · {usage.audit_writes} audit writes ({usage.days}d)
                </p>
              </div>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-semibold text-zinc-100">Requests by route group</h3>
              {Object.keys(usage.requests.by_group).length === 0 ? (
                <p className="text-sm text-zinc-400">No requests recorded in this window yet.</p>
              ) : (
                <ul className="divide-y divide-zinc-800">
                  {Object.entries(usage.requests.by_group).map(([group, n]) => (
                    <li key={group} className="flex items-center justify-between py-2 text-sm">
                      <code className="font-mono text-zinc-100">{group}</code>
                      <span className="text-zinc-300">{n}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="mb-2 text-sm font-semibold text-zinc-100">Requests by day</h3>
              {usage.requests.by_day.length === 0 ? (
                <p className="text-sm text-zinc-400">No requests recorded in this window yet.</p>
              ) : (
                <ul className="divide-y divide-zinc-800">
                  {usage.requests.by_day.map((d) => (
                    <li key={`${d.day}-${d.route_group}`} className="flex items-center justify-between py-2 text-sm">
                      <span className="text-zinc-300">
                        {d.day} · <code className="font-mono">{d.route_group}</code>
                      </span>
                      <span className="text-zinc-100">{d.requests}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="mb-2 text-sm font-semibold text-zinc-100">Tables</h3>
              {usage.tables.length === 0 ? (
                <p className="text-sm text-zinc-400">No tables yet.</p>
              ) : (
                <ul className="divide-y divide-zinc-800">
                  {usage.tables.map((t) => (
                    <li key={t.name} className="flex items-center justify-between py-2 text-sm">
                      <code className="font-mono text-zinc-100">{t.name}</code>
                      <span className="text-zinc-300">{t.rows === null ? '—' : `${t.rows} rows`}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {usage.functions.by_function.length > 0 && (
              <div>
                <h3 className="mb-2 text-sm font-semibold text-zinc-100">Function invocations</h3>
                <ul className="divide-y divide-zinc-800">
                  {usage.functions.by_function.map((f) => (
                    <li key={f.slug} className="flex items-center justify-between py-2 text-sm">
                      <code className="font-mono text-zinc-100">{f.slug}</code>
                      <span className="text-zinc-300">{f.invocations}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <p className="text-xs text-zinc-500">
              Generated at {new Date(usage.generated_at).toLocaleString()}.
            </p>
          </div>
        )}
      </Card>
    </div>
  );
}
