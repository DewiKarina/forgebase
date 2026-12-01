// Realtime — live WebSocket viewer. Connects to /realtime/v1, subscribes
// to one table, and shows INSERT/UPDATE/DELETE change events as they arrive.

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, API_URL, type TableDef } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Select, labelCls } from '../../components/ui';
import type { ProjectPageProps } from './ProjectLayout';

interface ChangeEvent {
  type: string;
  event: string;
  project: string;
  table: string;
  row: Record<string, unknown> | null;
  old_row?: Record<string, unknown> | null;
  truncated?: boolean;
  receivedAt: string;
}

function wsUrl(): string {
  const base = API_URL || window.location.origin;
  return `${base.replace(/^http/, 'ws')}/realtime/v1`;
}

export default function RealtimePage({ project, apiKey }: ProjectPageProps) {
  const [tables, setTables] = useState<TableDef[]>([]);
  const [table, setTable] = useState('');
  const [status, setStatus] = useState<'disconnected' | 'connecting' | 'connected' | 'subscribed'>(
    'disconnected',
  );
  const [events, setEvents] = useState<ChangeEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    api<TableDef[]>(`/api/v1/${project.ref}/tables`)
      .then((list) => {
        setTables(list);
        if (list.length > 0) setTable(list[0].name);
      })
      .catch(() => undefined);
    return () => {
      wsRef.current?.close();
      wsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.ref]);

  const disconnect = useCallback(() => {
    wsRef.current?.close();
    wsRef.current = null;
    setStatus('disconnected');
  }, []);

  function connect() {
    if (!table) return;
    setError(null);
    setStatus('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open WebSocket');
      setStatus('disconnected');
      return;
    }
    wsRef.current = ws;
    ws.onopen = () => {
      setStatus('connected');
      ws.send(JSON.stringify({ type: 'subscribe', project: project.ref, table }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string) as ChangeEvent & { type: string };
        if (msg.type === 'subscribed') {
          setStatus('subscribed');
          return;
        }
        if (msg.type === 'change') {
          setEvents((prev) =>
            [{ ...msg, receivedAt: new Date().toLocaleTimeString() }, ...prev].slice(0, 100),
          );
          return;
        }
        if (msg.type === 'error') {
          setError(`Server: ${(msg as unknown as { error?: string }).error ?? 'unknown error'}`);
        }
      } catch {
        setError('Received a message that was not valid JSON.');
      }
    };
    ws.onerror = () => {
      setError('WebSocket error — is the backend reachable at the API base URL?');
      setStatus('disconnected');
    };
    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
        setStatus('disconnected');
      }
    };
  }

  const statusLabel = {
    disconnected: 'Disconnected',
    connecting: 'Connecting…',
    connected: 'Connected — waiting for subscription confirmation…',
    subscribed: `Subscribed to ${table}`,
  }[status];

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Live change feed</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Connects to <code className="font-mono">{wsUrl()}</code> and subscribes to one table.
          Every INSERT, UPDATE and DELETE on that table appears below as it happens. Tip: open
          the Table Editor in another tab, insert a row, and watch the event arrive here.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className={labelCls} htmlFor="rt-table">Table</label>
            <Select
              id="rt-table"
              value={table}
              onChange={(e) => setTable(e.target.value)}
              disabled={status !== 'disconnected'}
            >
              {tables.length === 0 && <option value="">No tables yet</option>}
              {tables.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.name}
                </option>
              ))}
            </Select>
          </div>
          {status === 'disconnected' ? (
            <Button onClick={connect} disabled={!table}>
              Connect &amp; subscribe
            </Button>
          ) : (
            <Button variant="secondary" onClick={disconnect}>
              Disconnect
            </Button>
          )}
          <Button variant="ghost" onClick={() => setEvents([])} disabled={events.length === 0}>
            Clear feed
          </Button>
          <span
            className={`pb-2 text-xs ${
              status === 'subscribed' ? 'text-emerald-300' : 'text-zinc-400'
            }`}
          >
            {statusLabel}
          </span>
        </div>
        <ErrorBox error={error} />
        {!apiKey && (
          <p className="mt-3 text-xs text-amber-300">
            Note: the WebSocket itself needs no key, but inserting a test row from the Table
            Editor needs the project API key (see API Docs).
          </p>
        )}
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">
          Events <span className="ml-1 text-xs font-normal text-zinc-500">{events.length} shown (newest first, max 100)</span>
        </h2>
        {events.length === 0 ? (
          <p className="text-sm text-zinc-400">
            {status === 'subscribed'
              ? 'Listening — no changes yet. Insert, update or delete a row in this table to see an event.'
              : 'Not connected yet.'}
          </p>
        ) : (
          <ul className="space-y-3">
            {events.map((e, i) => (
              <li key={`${e.receivedAt}-${i}`} className="rounded-md border border-zinc-800 bg-zinc-950 p-3">
                <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                  <span
                    className={`rounded-full px-2 py-0.5 font-medium ${
                      e.event === 'INSERT'
                        ? 'bg-emerald-950 text-emerald-300'
                        : e.event === 'DELETE'
                          ? 'bg-red-950 text-red-300'
                          : 'bg-amber-950 text-amber-300'
                    }`}
                  >
                    {e.event}
                  </span>
                  <span className="font-mono text-zinc-400">{e.table}</span>
                  <span className="text-zinc-500">{e.receivedAt}</span>
                  {e.truncated && <span className="text-zinc-500">(payload truncated — row too large)</span>}
                </div>
                <CodeBlock code={JSON.stringify({ row: e.row, old_row: e.old_row ?? null }, null, 2)} lang="json" />
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
