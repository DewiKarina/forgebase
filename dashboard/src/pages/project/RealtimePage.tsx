// Realtime — live WebSocket viewer. Connects to /realtime/v1, subscribes
// to one table (Postgres Changes), and also joins a Broadcast channel
// with Presence tracking. Change events, broadcast messages, and
// presence state all arrive live on the same socket.

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, API_URL, type TableDef } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Input, Select, Textarea, labelCls } from '../../components/ui';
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

interface BroadcastMsg {
  from: string;
  event: string;
  payload: unknown;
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
  // Broadcast + Presence state (same socket as the change feed).
  const [channel, setChannel] = useState('lobby');
  const [joinedChannel, setJoinedChannel] = useState<string | null>(null);
  const [bcEvent, setBcEvent] = useState('message');
  const [bcPayload, setBcPayload] = useState('{"text": "hello room"}');
  const [trackState, setTrackState] = useState('{"user": "admin"}');
  const [presence, setPresence] = useState<Record<string, Record<string, unknown>>>({});
  const [bcLog, setBcLog] = useState<BroadcastMsg[]>([]);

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
    setJoinedChannel(null);
  }, []);

  function sendJson(obj: Record<string, unknown>): boolean {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setError('Not connected — connect & subscribe first.');
      return false;
    }
    ws.send(JSON.stringify(obj));
    return true;
  }

  function joinChannel() {
    if (!channel.trim()) return;
    // The project API key (when pasted in API Docs) is sent as the token,
    // so private:* channels can be joined from here; public channels work
    // without it too.
    if (sendJson({ type: 'join', project: project.ref, channel: channel.trim(), token: apiKey ?? undefined })) {
      setJoinedChannel(channel.trim());
    }
  }

  function leaveChannel() {
    if (!joinedChannel) return;
    sendJson({ type: 'leave', project: project.ref, channel: joinedChannel });
    setJoinedChannel(null);
    setPresence({});
  }

  function sendBroadcast() {
    if (!joinedChannel) {
      setError('Join a channel first.');
      return;
    }
    let payload: unknown;
    try {
      payload = bcPayload.trim() ? JSON.parse(bcPayload) : null;
    } catch {
      setError('Broadcast payload is not valid JSON.');
      return;
    }
    setError(null);
    sendJson({ type: 'broadcast', project: project.ref, channel: joinedChannel, event: bcEvent || 'message', payload });
  }

  function trackPresence() {
    if (!joinedChannel) {
      setError('Join a channel first.');
      return;
    }
    let state: Record<string, unknown> | null;
    try {
      state = trackState.trim() ? (JSON.parse(trackState) as Record<string, unknown>) : null;
    } catch {
      setError('Presence state is not valid JSON.');
      return;
    }
    setError(null);
    sendJson({ type: 'track', project: project.ref, channel: joinedChannel, state });
  }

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
        if (msg.type === 'joined') {
          setJoinedChannel((msg as unknown as { channel: string }).channel);
          return;
        }
        if (msg.type === 'broadcast') {
          const b = msg as unknown as { from: string; event: string; payload: unknown };
          setBcLog((prev) =>
            [{ from: b.from, event: b.event, payload: b.payload, receivedAt: new Date().toLocaleTimeString() }, ...prev].slice(0, 100),
          );
          return;
        }
        if (msg.type === 'presence') {
          const p = msg as unknown as { event: string; state: Record<string, Record<string, unknown>> };
          if (p.event === 'sync' && p.state) setPresence(p.state);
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
        setJoinedChannel(null);
        setPresence({});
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
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Broadcast &amp; Presence</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Join a room on the same socket, send low-latency messages to the other members, and track
          who is online. Channels named <code className="font-mono">private:*</code> require an
          authenticated token (the project API key is sent automatically when pasted in API Docs).
          Database changes also arrive here as broadcasts on channel{' '}
          <code className="font-mono">db:&lt;table&gt;</code> — join that channel to watch a table
          without subscribing to it above.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className={labelCls} htmlFor="rt-channel">Channel</label>
            <Input
              id="rt-channel"
              value={channel}
              onChange={(e) => setChannel(e.target.value)}
              placeholder="lobby"
              disabled={status === 'disconnected' || joinedChannel !== null}
            />
          </div>
          {joinedChannel ? (
            <Button variant="secondary" onClick={leaveChannel}>
              Leave {joinedChannel}
            </Button>
          ) : (
            <Button onClick={joinChannel} disabled={status === 'disconnected' || !channel.trim()}>
              Join channel
            </Button>
          )}
          <span className="pb-2 text-xs text-zinc-400">
            {joinedChannel ? `In channel ${joinedChannel}` : 'Not in a channel — connect above first.'}
          </span>
        </div>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <div className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="rt-bc-event">Broadcast event</label>
              <Input id="rt-bc-event" value={bcEvent} onChange={(e) => setBcEvent(e.target.value)} placeholder="message" />
            </div>
            <div>
              <label className={labelCls} htmlFor="rt-bc-payload">Broadcast payload (JSON)</label>
              <Textarea id="rt-bc-payload" rows={3} value={bcPayload} onChange={(e) => setBcPayload(e.target.value)} spellCheck={false} />
            </div>
            <Button variant="secondary" onClick={sendBroadcast} disabled={!joinedChannel}>
              Send broadcast
            </Button>
            <div>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
                Broadcasts received ({bcLog.length})
              </h3>
              {bcLog.length === 0 ? (
                <p className="text-xs text-zinc-500">No broadcasts yet — open this page in a second tab, join the same channel, and send one.</p>
              ) : (
                <ul className="space-y-2">
                  {bcLog.map((b, i) => (
                    <li key={`${b.receivedAt}-${i}`} className="rounded-md border border-zinc-800 bg-zinc-950 p-2">
                      <div className="text-xs text-zinc-400">
                        <span className="font-mono text-emerald-300">{b.event}</span> from{' '}
                        <span className="font-mono">{b.from}</span>{' '}
                        <span className="text-zinc-500">{b.receivedAt}</span>
                      </div>
                      <CodeBlock code={JSON.stringify(b.payload, null, 2)} lang="json" />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <div className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="rt-track">My presence state (JSON)</label>
              <Textarea id="rt-track" rows={3} value={trackState} onChange={(e) => setTrackState(e.target.value)} spellCheck={false} />
            </div>
            <Button variant="secondary" onClick={trackPresence} disabled={!joinedChannel}>
              Track my presence
            </Button>
            <div>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
                Who is here ({Object.keys(presence).length})
              </h3>
              {Object.keys(presence).length === 0 ? (
                <p className="text-xs text-zinc-500">Nobody is tracking presence in this channel yet.</p>
              ) : (
                <ul className="space-y-2">
                  {Object.entries(presence).map(([clientId, state]) => (
                    <li key={clientId} className="rounded-md border border-zinc-800 bg-zinc-950 p-2">
                      <div className="mb-1 font-mono text-xs text-emerald-300">{clientId}</div>
                      <CodeBlock code={JSON.stringify(state, null, 2)} lang="json" />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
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
