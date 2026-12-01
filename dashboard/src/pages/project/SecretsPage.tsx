// Secrets — server-side secrets for a project. Values are never returned
// over HTTP: the list shows key names only. Edge functions receive values
// server-side as ctx.secrets.

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { Button, Card, ErrorBox, Input, Spinner, labelCls } from '../../components/ui';
import type { ProjectPageProps } from './ProjectLayout';

interface SecretRow {
  key: string;
  table_name: string | null;
  created_at?: string;
  has_value: boolean;
}

export default function SecretsPage({ project }: ProjectPageProps) {
  const [secrets, setSecrets] = useState<SecretRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [tableName, setTableName] = useState('');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');
  const [deletingKey, setDeletingKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api<SecretRow[]>(`/api/v1/${project.ref}/secrets`);
      setSecrets(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load secrets');
    } finally {
      setLoading(false);
    }
  }, [project.ref]);

  useEffect(() => {
    load();
  }, [load]);

  async function saveSecret(e: FormEvent) {
    e.preventDefault();
    if (!key.trim() || !value) return;
    setSaving(true);
    setError(null);
    setMsg('');
    try {
      await api(`/api/v1/${project.ref}/secrets`, {
        method: 'POST',
        body: { key: key.trim(), value, table_name: tableName.trim() || null },
      });
      setMsg(`Secret "${key.trim()}" saved. Its value is never shown again.`);
      setKey('');
      setValue('');
      setTableName('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save secret');
    } finally {
      setSaving(false);
    }
  }

  async function deleteSecret(secretKey: string) {
    setDeletingKey(secretKey);
    setError(null);
    try {
      await api(`/api/v1/${project.ref}/secrets/${encodeURIComponent(secretKey)}`, {
        method: 'DELETE',
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete secret');
    } finally {
      setDeletingKey(null);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Set secret</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Secrets are stored server-side and never sent back to the browser — the list below
          shows names only. Edge functions read them as <code className="font-mono">ctx.secrets</code>.
          Setting a key that already exists overwrites its value. Optionally scope a secret to
          one table with the table name.
        </p>
        <form onSubmit={saveSecret} className="space-y-3">
          <div>
            <label className={labelCls} htmlFor="secret-key">Key</label>
            <Input
              id="secret-key"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="e.g. SITE_X_URL"
              pattern="[A-Za-z0-9_]+"
              title="Letters, digits and underscores only"
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="secret-value">Value</label>
            <Input
              id="secret-value"
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Secret value — never shown again after saving"
              autoComplete="off"
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="secret-table">Table name (optional)</label>
            <Input
              id="secret-table"
              value={tableName}
              onChange={(e) => setTableName(e.target.value)}
              placeholder="Leave empty for a project-wide secret"
            />
          </div>
          <ErrorBox error={error} />
          {msg && <p className="text-sm text-emerald-300">{msg}</p>}
          <Button type="submit" disabled={saving || !key.trim() || !value}>
            {saving ? 'Saving…' : 'Save secret'}
          </Button>
        </form>
      </Card>

      <Card>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-100">
            Secrets <span className="ml-1 text-xs font-normal text-zinc-500">{secrets.length} total</span>
          </h2>
          <Button variant="secondary" onClick={load} disabled={loading}>
            Refresh
          </Button>
        </div>
        {loading ? (
          <Spinner label="Loading secrets…" />
        ) : secrets.length === 0 ? (
          <p className="text-sm text-zinc-400">No secrets set for this project yet.</p>
        ) : (
          <ul className="divide-y divide-zinc-800">
            {secrets.map((s) => (
              <li key={s.key} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <p className="truncate font-mono text-sm text-zinc-200">{s.key}</p>
                  <p className="text-xs text-zinc-500">
                    {s.has_value ? 'value stored' : 'no value'}
                    {s.table_name ? ` · scoped to ${s.table_name}` : ' · project-wide'}
                    {s.created_at ? ` · ${new Date(s.created_at).toLocaleString()}` : ''}
                  </p>
                </div>
                <Button
                  variant="danger"
                  disabled={deletingKey === s.key}
                  onClick={() => deleteSecret(s.key)}
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
