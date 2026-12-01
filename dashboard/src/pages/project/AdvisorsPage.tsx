// Advisors — security/performance checks computed live from real data
// by GET /api/v1/:ref/advisors: tables without RLS policies, tables
// with no index besides the primary key, public buckets holding files,
// and API keys not rotated in over 90 days.

import { useCallback, useEffect, useState } from 'react';
import { api, type AdvisorFinding } from '../../lib/api';
import { Button, Card, ErrorBox, Spinner } from '../../components/ui';

export default function AdvisorsPage({ ref }: { ref: string }) {
  const [findings, setFindings] = useState<AdvisorFinding[]>([]);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<{ project_ref: string; checked_at: string; findings: AdvisorFinding[] }>(
        `/api/v1/${ref}/advisors`,
      );
      setFindings(res.findings);
      setCheckedAt(res.checked_at);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load advisors');
    } finally {
      setLoading(false);
    }
  }, [ref]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="space-y-6">
      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Advisors</h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500">
              Security and performance checks run on demand against the live database — tables
              with no row-level security policies, tables with no index besides the primary
              key, public buckets containing files, and API keys not rotated in over 90 days.
            </p>
          </div>
          <Button variant="secondary" onClick={load} disabled={loading}>
            Re-run checks
          </Button>
        </div>
        <ErrorBox error={error} />
        {loading ? (
          <Spinner label="Running checks…" />
        ) : findings.length === 0 ? (
          <p className="text-sm text-emerald-300">No issues found — every table has policies and indexes, no public bucket holds files, and the API key is fresh.</p>
        ) : (
          <ul className="space-y-3">
            {findings.map((f) => (
              <li key={f.id} className="rounded-md border border-zinc-800 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs ${
                      f.severity === 'warning'
                        ? 'bg-amber-950 text-amber-300'
                        : 'bg-zinc-800 text-zinc-300'
                    }`}
                  >
                    {f.severity}
                  </span>
                  <code className="font-mono text-xs text-zinc-500">{f.check}</code>
                  <code className="font-mono text-xs text-zinc-400">
                    {f.object_type}: {f.object_name}
                  </code>
                </div>
                <p className="mt-1 text-sm font-medium text-zinc-100">{f.title}</p>
                <p className="mt-1 text-xs leading-relaxed text-zinc-500">{f.detail}</p>
              </li>
            ))}
          </ul>
        )}
        {checkedAt && (
          <p className="mt-3 text-xs text-zinc-500">
            Checked at {new Date(checkedAt).toLocaleString()}.
          </p>
        )}
      </Card>
    </div>
  );
}
