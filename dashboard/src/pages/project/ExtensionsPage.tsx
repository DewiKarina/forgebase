import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { Button, Card, ErrorBox, Spinner } from '../../components/ui';

interface Extension {
  name: string;
  default_version: string | null;
  comment: string | null;
  installed: boolean;
}

export default function ExtensionsPage() {
  const [extensions, setExtensions] = useState<Extension[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setExtensions(await api<Extension[]>('/api/v1/extensions'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load extensions');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function enable(name: string) {
    setBusy(name);
    setError(null);
    try {
      await api('/api/v1/extensions', { method: 'POST', body: { name } });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to enable ${name}`);
    } finally {
      setBusy(null);
    }
  }

  async function disable(name: string) {
    if (!window.confirm(`Drop extension "${name}"? Objects depending on it will block the drop with a real Postgres error.`)) return;
    setBusy(name);
    setError(null);
    try {
      await api(`/api/v1/extensions/${name}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to drop ${name}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Extensions</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Postgres extensions for the whole database (extensions are database-global, not
          per-project). Only a small allowlist can be enabled from here:{' '}
          <code className="font-mono">pgcrypto</code>,{' '}
          <code className="font-mono">uuid-ossp</code>,{' '}
          <code className="font-mono">pg_trgm</code>, <code className="font-mono">hstore</code>,{' '}
          <code className="font-mono">pg_stat_statements</code>,{' '}
          <code className="font-mono">vector</code> (when installed on the server).{' '}
          <code className="font-mono">pg_stat_statements</code> installs but only collects
          statistics if it is also in <code className="font-mono">shared_preload_libraries</code>{' '}
          (server config + restart). <code className="font-mono">vector</code> is not a
          trusted extension, so enabling it needs a superuser database connection — on a
          typical self-hosted install the app's database user already is one; otherwise
          install it once as the Postgres superuser. Postgres errors (e.g. dropping an
          extension other objects depend on) are reported as-is, never faked.
        </p>
        <ErrorBox error={error} />
        {loading ? (
          <Spinner label="Loading extensions…" />
        ) : (
          <ul className="space-y-1">
            {extensions.map((ext) => (
              <li key={ext.name} className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                <span>
                  <span className="font-mono text-xs text-zinc-200">{ext.name}</span>
                  <span className="ml-2 text-xs text-zinc-500">
                    {ext.installed ? 'installed' : 'not installed'}
                    {ext.default_version ? ` · v${ext.default_version}` : ''}
                    {ext.comment ? ` — ${ext.comment}` : ''}
                  </span>
                </span>
                {ext.installed ? (
                  <Button variant="danger" disabled={busy === ext.name} onClick={() => disable(ext.name)}>
                    Disable
                  </Button>
                ) : (
                  <Button variant="secondary" disabled={busy === ext.name} onClick={() => enable(ext.name)}>
                    Enable
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
