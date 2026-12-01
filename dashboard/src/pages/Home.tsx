// Home / Overview — console-wide stats and recent activity.

import { useCallback, useEffect, useState } from 'react';
import { api, type Project } from '../lib/api';
import { navigate } from '../lib/router';
import { Button, Card, ErrorBox, Spinner } from '../components/ui';

interface AuditRow {
  id: string;
  console_email: string;
  action: string;
  project_ref: string | null;
  created_at: string;
}

interface ProjectStats {
  ref: string;
  name: string;
  tables: number;
  users: number;
  buckets: number;
  functions: number;
}

export default function Home() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [stats, setStats] = useState<ProjectStats[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [auditError, setAuditError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api<Project[]>('/projects');
      setProjects(list);
      const perProject = await Promise.all(
        list.map(async (p): Promise<ProjectStats> => {
          const [tables, users, buckets, functions] = await Promise.allSettled([
            api<{ name: string }[]>(`/api/v1/${p.ref}/tables`),
            api<{ count: number }>(`/auth/${p.ref}/users?limit=0&offset=0`),
            api<{ name: string }[]>(`/storage/v1/${p.ref}/buckets`),
            api<{ slug: string }[]>(`/functions/v1/${p.ref}`),
          ]);
          return {
            ref: p.ref,
            name: p.name,
            tables: tables.status === 'fulfilled' ? tables.value.length : 0,
            users: users.status === 'fulfilled' ? users.value.count : 0,
            buckets: buckets.status === 'fulfilled' ? buckets.value.length : 0,
            functions: functions.status === 'fulfilled' ? functions.value.length : 0,
          };
        }),
      );
      setStats(perProject);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load overview');
    } finally {
      setLoading(false);
    }
    try {
      const res = await api<{ data: AuditRow[] }>('/api/v1/audit?limit=10&offset=0');
      setAudit(res.data ?? []);
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Failed to load recent activity');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const totals = stats.reduce(
    (acc, s) => ({
      tables: acc.tables + s.tables,
      users: acc.users + s.users,
      buckets: acc.buckets + s.buckets,
      functions: acc.functions + s.functions,
    }),
    { tables: 0, users: 0, buckets: 0, functions: 0 },
  );

  const cards = [
    { label: 'Projects', value: projects.length, href: '#/projects' },
    { label: 'Tables', value: totals.tables, href: '#/projects' },
    { label: 'End-users', value: totals.users, href: '#/projects' },
    { label: 'Storage buckets', value: totals.buckets, href: '#/projects' },
    { label: 'Edge functions', value: totals.functions, href: '#/projects' },
  ];

  return (
    <div className="space-y-6">
      <ErrorBox error={error} />
      {loading ? (
        <Spinner label="Loading overview…" />
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {cards.map((c) => (
              <a key={c.label} href={c.href}>
                <Card className="hover:border-emerald-700">
                  <p className="text-xs font-medium uppercase tracking-wide text-zinc-400">{c.label}</p>
                  <p className="mt-1 text-3xl font-semibold text-zinc-50">{c.value}</p>
                </Card>
              </a>
            ))}
          </div>

          <Card>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-100">Projects</h2>
              <Button variant="secondary" onClick={() => navigate('#/projects')}>
                All projects
              </Button>
            </div>
            {stats.length === 0 ? (
              <p className="text-sm text-zinc-400">
                No projects yet. <a href="#/projects" className="text-emerald-300 underline">Create your first project</a> to get a Postgres schema, API keys and an auto REST API.
              </p>
            ) : (
              <ul className="divide-y divide-zinc-800">
                {stats.map((s) => (
                  <li key={s.ref} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <a href={`#/project/${encodeURIComponent(s.ref)}`} className="font-medium text-zinc-100 hover:text-emerald-300">
                      {s.name} <span className="ml-1 font-mono text-xs text-zinc-500">{s.ref}</span>
                    </a>
                    <span className="text-xs text-zinc-500">
                      {s.tables} tables · {s.users} users · {s.buckets} buckets · {s.functions} functions
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}

      <Card>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-100">Recent activity</h2>
          <Button variant="secondary" onClick={() => navigate('#/audit')}>
            All audit logs
          </Button>
        </div>
        <ErrorBox error={auditError} />
        {audit.length === 0 ? (
          <p className="text-sm text-zinc-400">No console activity recorded yet.</p>
        ) : (
          <ul className="divide-y divide-zinc-800">
            {audit.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="font-mono text-xs text-zinc-200">
                  {a.action}
                  {a.project_ref ? ` · ${a.project_ref}` : ''}
                </span>
                <span className="text-xs text-zinc-500">
                  {a.console_email} · {new Date(a.created_at).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
