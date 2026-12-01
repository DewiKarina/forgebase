// Audit Logs — global console activity log, filterable by project, paginated.

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, type Project } from '../lib/api';
import { Button, Card, ErrorBox, Select, Spinner, labelCls } from '../components/ui';

interface AuditRow {
  id: string;
  console_email: string;
  action: string;
  project_ref: string | null;
  details: Record<string, unknown> | null;
  created_at: string;
}

const PAGE_SIZE = 50;

export default function AuditLogs() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [count, setCount] = useState(0);
  const [offset, setOffset] = useState(0);
  const [filterRef, setFilterRef] = useState('');
  const [appliedRef, setAppliedRef] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (off: number, ref: string) => {
    setLoading(true);
    setError(null);
    try {
      const q = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(off) });
      if (ref) q.set('project_ref', ref);
      const res = await api<{ data: AuditRow[]; count: number }>(`/api/v1/audit?${q.toString()}`);
      setRows(res.data ?? []);
      setCount(res.count ?? 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load audit logs');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    api<Project[]>('/projects').then(setProjects).catch(() => undefined);
  }, []);

  useEffect(() => {
    load(offset, appliedRef);
  }, [offset, appliedRef, load]);

  function applyFilter(e: FormEvent) {
    e.preventDefault();
    setOffset(0);
    setAppliedRef(filterRef.trim());
  }

  return (
    <div className="space-y-6">
      <Card>
        <form onSubmit={applyFilter} className="flex flex-wrap items-end gap-2">
          <div>
            <label className={labelCls} htmlFor="audit-project">Project</label>
            <Select
              id="audit-project"
              value={filterRef}
              onChange={(e) => setFilterRef(e.target.value)}
            >
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.ref} value={p.ref}>
                  {p.name} ({p.ref})
                </option>
              ))}
            </Select>
          </div>
          <Button type="submit">Filter</Button>
          <Button
            variant="secondary"
            onClick={() => {
              setFilterRef('');
              setAppliedRef('');
              setOffset(0);
            }}
          >
            Clear
          </Button>
          <span className="pb-2 text-xs text-zinc-500">{count} entries total</span>
        </form>
      </Card>

      <ErrorBox error={error} />
      {loading ? (
        <Spinner label="Loading audit logs…" />
      ) : rows.length === 0 ? (
        <Card>
          <p className="text-sm text-zinc-400">
            No audit entries yet. Console writes (table create/drop, policy changes, key rotation,
            secret changes, user deletes, SQL writes) are recorded here.
          </p>
        </Card>
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800 text-xs uppercase text-zinc-500">
                  <th className="px-2 py-2 font-medium">Time</th>
                  <th className="px-2 py-2 font-medium">Action</th>
                  <th className="px-2 py-2 font-medium">Project</th>
                  <th className="px-2 py-2 font-medium">User</th>
                  <th className="px-2 py-2 font-medium">Details</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b border-zinc-800/60 align-top">
                    <td className="whitespace-nowrap px-2 py-2 text-xs text-zinc-400">
                      {new Date(r.created_at).toLocaleString()}
                    </td>
                    <td className="px-2 py-2 font-mono text-xs text-zinc-200">{r.action}</td>
                    <td className="px-2 py-2 font-mono text-xs text-zinc-300">{r.project_ref ?? '—'}</td>
                    <td className="px-2 py-2 text-xs text-zinc-400">{r.console_email}</td>
                    <td className="max-w-xs truncate px-2 py-2 font-mono text-xs text-zinc-500">
                      {r.details ? JSON.stringify(r.details) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-4 flex items-center gap-2">
            <Button variant="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
              Previous
            </Button>
            <span className="text-xs text-zinc-500">
              Showing {offset + 1}–{Math.min(offset + PAGE_SIZE, count)} of {count}
            </span>
            <Button
              variant="secondary"
              disabled={offset + PAGE_SIZE >= count}
              onClick={() => setOffset(offset + PAGE_SIZE)}
            >
              Next
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}
