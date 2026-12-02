// Project overview: a Supabase-style summary — stats, health, and links to
// each tool. Keys, the full table list and detailed usage live on their own
// pages (API Docs, Table Editor, Usage), so this page only shows counts and
// links. No key value is ever rendered here.

import { useCallback, useEffect, useState } from 'react';
import { api, type TableDef, type UsageResponse } from '../../lib/api';
import { navigate, projectUrl } from '../../lib/router';
import { Button, Card, ErrorBox, Spinner } from '../../components/ui';
import type { ProjectPageProps } from './ProjectLayout';

export default function ProjectOverview({ project, apiKey }: ProjectPageProps) {
  const [tablesCount, setTablesCount] = useState<number | null>(null);
  const [usersCount, setUsersCount] = useState<number | null>(null);
  const [bucketsCount, setBucketsCount] = useState<number | null>(null);
  const [functionsCount, setFunctionsCount] = useState<number | null>(null);
  const [secretsCount, setSecretsCount] = useState<number | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const defs = await api<TableDef[]>(`/api/v1/${project.ref}/tables`);
      setTablesCount(defs.length);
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
  }, [project.ref]);

  useEffect(() => {
    load();
  }, [load]);

  const stats = [
    { label: 'Tables', value: tablesCount, href: projectUrl(project.ref, 'tables') },
    { label: 'End-users', value: usersCount, href: projectUrl(project.ref, 'auth') },
    { label: 'Storage buckets', value: bucketsCount, href: projectUrl(project.ref, 'storage') },
    { label: 'Edge functions', value: functionsCount, href: projectUrl(project.ref, 'functions') },
    { label: 'Secrets', value: secretsCount, href: projectUrl(project.ref, 'secrets') },
  ];

  // One link card per tool: a short number plus a link to the tool's page.
  // The keys themselves live on the dedicated Keys page (#/project/:ref/keys).
  const tools = [
    {
      title: 'Editor Tabel',
      desc: 'Lihat dan kelola tabel serta baris data proyek.',
      stat: tablesCount === null ? '—' : `${tablesCount} tabel`,
      href: projectUrl(project.ref, 'tables'),
    },
    {
      title: 'Editor SQL',
      desc: 'Jalankan query SQL langsung ke database proyek.',
      stat: usage === null ? '—' : `${usage.total_rows} baris total`,
      href: projectUrl(project.ref, 'sql'),
    },
    {
      title: 'Otentikasi',
      desc: 'Kelola end-user dan sesi login proyek.',
      stat: usersCount === null ? '—' : `${usersCount} end-user`,
      href: projectUrl(project.ref, 'auth'),
    },
    {
      title: 'Storage',
      desc: 'Kelola bucket dan file yang diunggah.',
      stat: bucketsCount === null ? '—' : `${bucketsCount} bucket`,
      href: projectUrl(project.ref, 'storage'),
    },
    {
      title: 'Edge Functions',
      desc: 'Deploy dan jalankan fungsi serverless proyek.',
      stat: functionsCount === null ? '—' : `${functionsCount} fungsi`,
      href: projectUrl(project.ref, 'functions'),
    },
    {
      title: 'Kunci API',
      desc: 'Lihat, salin, dan rotasi kunci API proyek.',
      stat: apiKey ? 'Tersimpan di browser ini' : 'Belum tersimpan di browser ini',
      href: projectUrl(project.ref, 'keys'),
    },
    {
      title: 'Penggunaan',
      desc: 'Request, baris, storage, dan invokasi fungsi 30 hari terakhir.',
      stat: usage === null ? '—' : `${usage.requests.total} request / 30 hari`,
      href: projectUrl(project.ref, 'usage'),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-end">
        <Button variant="secondary" onClick={load} disabled={loading}>
          Refresh
        </Button>
      </div>
      <ErrorBox error={error} />

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
        {stats.map((s) => (
          <a key={s.label} href={s.href} className="min-w-0">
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
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-zinc-100">Kesehatan proyek</h2>
          <Button variant="secondary" onClick={() => navigate(projectUrl(project.ref, 'usage'))}>
            Lihat Penggunaan
          </Button>
        </div>
        {loading && usage === null ? (
          <Spinner label="Memuat ringkasan…" />
        ) : (
          <div className="space-y-4 text-sm">
            <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-zinc-300">
              <span className="inline-flex items-center gap-2">
                <span className="inline-block h-2 w-2 rounded-full bg-emerald-400" />
                Aktif
              </span>
              <span className="font-mono text-zinc-400">{project.ref}</span>
              {project.created_at && (
                <span className="text-zinc-500">
                  Dibuat {new Date(project.created_at).toLocaleDateString()}
                </span>
              )}
            </p>
            {usage === null ? (
              <p className="text-zinc-400">Data penggunaan 30 hari terakhir tidak tersedia.</p>
            ) : (
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                <div>
                  <p className="text-xs uppercase tracking-wide text-zinc-400">Request · 30 hari</p>
                  <p className="mt-1 text-2xl font-semibold text-zinc-50">{usage.requests.total}</p>
                </div>
                <div>
                  <p className="text-xs uppercase tracking-wide text-zinc-400">Total baris</p>
                  <p className="mt-1 text-2xl font-semibold text-zinc-50">{usage.total_rows}</p>
                </div>
                <div>
                  <p className="text-xs uppercase tracking-wide text-zinc-400">Storage di disk</p>
                  <p className="mt-1 text-2xl font-semibold text-zinc-50">
                    {(usage.storage.bytes_disk / 1024).toFixed(1)} KB
                  </p>
                  <p className="text-xs text-zinc-500">{usage.storage.files} file</p>
                </div>
                <div>
                  <p className="text-xs uppercase tracking-wide text-zinc-400">Invokasi fungsi</p>
                  <p className="mt-1 text-2xl font-semibold text-zinc-50">{usage.functions.total_invocations}</p>
                  <p className="text-xs text-zinc-500">{usage.end_users} end-user</p>
                </div>
              </div>
            )}
          </div>
        )}
      </Card>

      <div>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Alat proyek</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {tools.map((t) => (
            <a key={t.title} href={t.href} className="min-w-0">
              <Card className="flex h-full flex-col hover:border-emerald-700">
                <p className="text-sm font-semibold text-zinc-100">{t.title}</p>
                <p className="mt-1 flex-1 text-xs leading-relaxed text-zinc-400">{t.desc}</p>
                <p className="mt-3 flex items-center justify-between gap-2 text-sm">
                  <span className="min-w-0 truncate font-medium text-emerald-300">{t.stat}</span>
                  <span className="shrink-0 text-zinc-400">Buka →</span>
                </p>
              </Card>
            </a>
          ))}
        </div>
      </div>
    </div>
  );
}
