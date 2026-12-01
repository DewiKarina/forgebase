import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Input, Spinner, labelCls } from '../../components/ui';

interface Webhook {
  id: string;
  table_name: string;
  events: string[];
  url: string;
  active: boolean;
  created_at?: string;
  has_secret?: boolean;
}

interface Delivery {
  id: string;
  event: string;
  http_status: number | null;
  attempts: number;
  error: string | null;
  created_at: string;
}

const ALL_EVENTS = ['insert', 'update', 'delete'];

export default function WebhooksPage({ ref }: { ref: string }) {
  const [webhooks, setWebhooks] = useState<Webhook[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tableName, setTableName] = useState('');
  const [events, setEvents] = useState<string[]>(['insert']);
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [deliveriesError, setDeliveriesError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<unknown>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setWebhooks(await api<Webhook[]>(`/api/v1/${ref}/webhooks`));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load webhooks');
    } finally {
      setLoading(false);
    }
  }, [ref]);

  useEffect(() => {
    load();
  }, [load]);

  const loadDeliveries = useCallback(
    async (id: string) => {
      setDeliveriesError(null);
      try {
        setDeliveries(await api<Delivery[]>(`/api/v1/${ref}/webhooks/${id}/deliveries`));
      } catch (err) {
        setDeliveriesError(err instanceof Error ? err.message : 'Failed to load deliveries');
      }
    },
    [ref],
  );

  useEffect(() => {
    if (selected) loadDeliveries(selected);
  }, [selected, loadDeliveries]);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!tableName.trim() || !url.trim() || events.length === 0) return;
    setCreating(true);
    setCreateError(null);
    try {
      await api(`/api/v1/${ref}/webhooks`, {
        method: 'POST',
        body: { table_name: tableName.trim(), events, url: url.trim(), secret },
      });
      setTableName('');
      setUrl('');
      setSecret('');
      setEvents(['insert']);
      await load();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Failed to create webhook');
    } finally {
      setCreating(false);
    }
  }

  async function remove(id: string) {
    if (!window.confirm('Delete this webhook? Its delivery log is deleted too.')) return;
    try {
      await api(`/api/v1/${ref}/webhooks/${id}`, { method: 'DELETE' });
      if (selected === id) setSelected(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete webhook');
    }
  }

  async function testSend(id: string) {
    setTestingId(id);
    setTestResult(null);
    try {
      const res = await api(`/api/v1/${ref}/webhooks/${id}/test`, { method: 'POST' });
      setTestResult(res);
      if (selected === id) await loadDeliveries(id);
    } catch (err) {
      setTestResult({ error: err instanceof Error ? err.message : 'Test failed' });
    } finally {
      setTestingId(null);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Database webhooks</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          On every INSERT, UPDATE or DELETE in a table, ForgeBase POSTs{' '}
          <code className="font-mono">{'{event, project, table, record, old_record}'}</code> to
          the URL with an <code className="font-mono">X-ForgeBase-Signature</code> header — the
          hex HMAC-SHA256 of the raw body with your secret. Delivery is retried 3 times and
          never fails the original write. The secret is stored server-side and never shown
          again after creation. Webhook URLs are console-configured, so they may point at a
          private target on purpose (e.g. a local receiver during development).
        </p>
        <form onSubmit={create} className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <div>
              <label className={labelCls} htmlFor="wh-table">Table</label>
              <Input id="wh-table" value={tableName} onChange={(e) => setTableName(e.target.value)} placeholder="todos" />
            </div>
            <div>
              <label className={labelCls} htmlFor="wh-url">URL</label>
              <Input id="wh-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/hook" className="w-80" />
            </div>
            <div>
              <label className={labelCls} htmlFor="wh-secret">Secret (min 8 chars)</label>
              <Input id="wh-secret" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="a random secret" />
            </div>
          </div>
          <div className="flex gap-4">
            {ALL_EVENTS.map((ev) => (
              <label key={ev} className="flex items-center gap-2 text-sm text-zinc-300">
                <input
                  type="checkbox"
                  checked={events.includes(ev)}
                  onChange={(e) =>
                    setEvents(e.target.checked ? [...events, ev] : events.filter((x) => x !== ev))
                  }
                />
                {ev}
              </label>
            ))}
          </div>
          <ErrorBox error={createError} />
          <Button type="submit" disabled={creating || !tableName.trim() || !url.trim() || events.length === 0}>
            {creating ? 'Creating…' : 'Create webhook'}
          </Button>
        </form>
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Webhooks</h2>
        <ErrorBox error={error} />
        {loading ? (
          <Spinner label="Loading webhooks…" />
        ) : webhooks.length === 0 ? (
          <p className="text-sm text-zinc-400">No webhooks yet for this project.</p>
        ) : (
          <ul className="space-y-2">
            {webhooks.map((w) => (
              <li key={w.id} className="rounded-md border border-zinc-800 px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs text-zinc-200">
                    {w.table_name} · {w.events.join(', ')} → {w.url}
                  </span>
                  <span className="flex gap-2">
                    <Button variant="secondary" disabled={testingId === w.id} onClick={() => testSend(w.id)}>
                      {testingId === w.id ? 'Testing…' : 'Test send'}
                    </Button>
                    <Button variant="secondary" onClick={() => setSelected(selected === w.id ? null : w.id)}>
                      {selected === w.id ? 'Hide log' : 'Delivery log'}
                    </Button>
                    <Button variant="danger" onClick={() => remove(w.id)}>Delete</Button>
                  </span>
                </div>
                {selected === w.id && (
                  <div className="mt-2">
                    <ErrorBox error={deliveriesError} />
                    {deliveries.length === 0 ? (
                      <p className="text-xs text-zinc-400">No deliveries recorded yet.</p>
                    ) : (
                      <ul className="space-y-1">
                        {deliveries.map((d) => (
                          <li key={d.id} className="font-mono text-xs text-zinc-300">
                            {d.event} · HTTP {d.http_status ?? '—'} · {d.attempts} attempt(s)
                            {d.error ? ` · ${d.error}` : ''} · {new Date(d.created_at).toLocaleString()}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {testResult !== null && (
          <div className="mt-3">
            <p className="mb-1 text-xs text-zinc-500">Last test-send result:</p>
            <CodeBlock code={JSON.stringify(testResult, null, 2)} lang="json" />
          </div>
        )}
      </Card>
    </div>
  );
}
