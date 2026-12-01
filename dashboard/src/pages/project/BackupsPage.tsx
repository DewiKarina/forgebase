// Backups — per-project backup + restore. A backup is a pg_dump of the
// project's Postgres schema plus the forge registry rows for the project
// plus a tar of its storage files, stored under backups/<ref>/<id>/.
// Restore drops the project schema and recreates it from the backup.

import { useCallback, useEffect, useState } from 'react';
import { api, getConsoleToken, API_URL, type ProjectBackup } from '../../lib/api';
import { Button, Card, ErrorBox, Spinner } from '../../components/ui';

function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function downloadBackup(ref: string, id: string, file: 'db' | 'storage') {
  const token = getConsoleToken();
  const res = await fetch(`${API_URL}/api/v1/${ref}/backups/${id}/download?file=${file}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    let msg = `Download failed (${res.status})`;
    try {
      const body = await res.json();
      if (body && typeof body.error === 'string') msg = body.error;
    } catch {
      /* keep default */
    }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${ref}-${id}.${file === 'storage' ? 'tar.gz' : 'sql'}`;
  a.click();
  URL.revokeObjectURL(url);
}

export default function BackupsPage({ ref }: { ref: string }) {
  const [backups, setBackups] = useState<ProjectBackup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setBackups(await api<ProjectBackup[]>(`/api/v1/${ref}/backups`));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load backups');
    } finally {
      setLoading(false);
    }
  }, [ref]);

  useEffect(() => {
    load();
  }, [load]);

  async function create() {
    setBusy('create');
    setError(null);
    setMsg('');
    try {
      await api(`/api/v1/${ref}/backups`, { method: 'POST', body: {} });
      setMsg('Backup created.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup failed');
    } finally {
      setBusy(null);
    }
  }

  async function restore(id: string) {
    if (
      !window.confirm(
        'Restore this backup? The project schema will be dropped and recreated from the backup, and storage files replaced. Rows and tables created after the backup will be lost.',
      )
    )
      return;
    setBusy(`restore:${id}`);
    setError(null);
    setMsg('');
    try {
      await api(`/api/v1/${ref}/backups/${id}/restore`, { method: 'POST', body: {} });
      setMsg('Backup restored — tables, rows and files are back to the backup snapshot.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Restore failed');
    } finally {
      setBusy(null);
    }
  }

  async function remove(id: string) {
    if (!window.confirm('Delete this backup? The backup files are removed from disk.')) return;
    setBusy(`delete:${id}`);
    setError(null);
    try {
      await api(`/api/v1/${ref}/backups/${id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setBusy(null);
    }
  }

  async function download(id: string, file: 'db' | 'storage') {
    setError(null);
    try {
      await downloadBackup(ref, id, file);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed');
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Backups</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Each backup dumps only this project&apos;s Postgres schema (
          <code className="font-mono">pg_dump -n p_{ref}</code>) plus the registry rows for
          the project (tables, policies, secrets, buckets, functions, webhooks) and a tar of
          its storage files, stored under{' '}
          <code className="font-mono">backups/{ref}/&lt;id&gt;/</code>. Restore drops the
          project schema and recreates it from the backup. The full-instance backup script (
          <code className="font-mono">scripts/backup.sh</code>) is still the disaster-recovery
          path. Point-in-time recovery is not included: real PITR needs WAL archiving, which
          is a manual server setup — these are snapshot backups, not PITR.
        </p>
        <ErrorBox error={error} />
        {msg && <p className="mb-3 text-sm text-emerald-300">{msg}</p>}
        <Button onClick={create} disabled={busy === 'create'}>
          {busy === 'create' ? 'Creating backup…' : 'Create backup now'}
        </Button>
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Backup history</h2>
        {loading ? (
          <Spinner label="Loading backups…" />
        ) : backups.length === 0 ? (
          <p className="text-sm text-zinc-400">No backups yet for this project.</p>
        ) : (
          <ul className="space-y-2">
            {backups.map((b) => (
              <li key={b.id} className="rounded-md border border-zinc-800 px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm">
                    <code className="font-mono text-xs text-zinc-200">{b.id}</code>
                    <p className="text-xs text-zinc-500">
                      {b.created_at ? new Date(b.created_at).toLocaleString() : ''} ·{' '}
                      {formatBytes(Number(b.size_bytes))} total · {b.table_count} table(s) ·{' '}
                      {b.file_count} file(s)
                    </p>
                  </div>
                  <span className="flex flex-wrap gap-2">
                    <Button variant="secondary" onClick={() => download(b.id, 'db')}>
                      Download SQL
                    </Button>
                    <Button variant="secondary" onClick={() => download(b.id, 'storage')}>
                      Download files
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={busy === `restore:${b.id}`}
                      onClick={() => restore(b.id)}
                    >
                      {busy === `restore:${b.id}` ? 'Restoring…' : 'Restore'}
                    </Button>
                    <Button variant="danger" disabled={busy === `delete:${b.id}`} onClick={() => remove(b.id)}>
                      Delete
                    </Button>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
