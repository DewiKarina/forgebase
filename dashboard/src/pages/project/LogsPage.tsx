// 8.5 Logs viewer — one page over the REAL stored logs (no live tail,
// no generated lines): edge-function console output (forge.function_logs)
// and the audit log (forge.audit_log), both newest first, paginated,
// with server-side filters. The audit entries here are the same rows
// the global Audit Logs page shows, scoped to this project.

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { Button, Card, ErrorBox, Input, Select, Spinner, labelCls } from '../../components/ui';

interface FunctionLogRow {
  id: string;
  invocation_id: string;
  slug: string;
  trigger: string;
  level: string;
  message: string;
  created_at: string;
}

interface AuditLogRow {
  id: string;
  console_email: string;
  action: string;
  project_ref: string;
  details: Record<string, unknown>;
  created_at: string;
}

interface LogsResponse<T> {
  type: string;
  data: T[];
  count: number;
  limit: number;
  offset: number;
}

const PAGE_SIZE = 50;

export default function LogsPage({ ref }: { ref: string }) {
  const [type, setType] = useState<'function' | 'audit'>('function');
  const [logs, setLogs] = useState<FunctionLogRow[]>([]);
  const [audit, setAudit] = useState<AuditLogRow[]>([]);
  const [count, setCount] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Function-log filters: inputs are typed freely, applied on submit
  // (server-side, via the logs endpoint).
  const [fnSlugInput, setFnSlugInput] = useState('');
  const [fnSlug, setFnSlug] = useState('');
  const [fnLevel, setFnLevel] = useState('');
  const [fnTrigger, setFnTrigger] = useState('');
  // Audit-log filters (same pattern).
  const [auditActionInput, setAuditActionInput] = useState('');
  const [auditAction, setAuditAction] = useState('');
  const [auditEmailInput, setAuditEmailInput] = useState('');
  const [auditEmail, setAuditEmail] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      params.set('type', type);
      params.set('limit', String(PAGE_SIZE));
      params.set('offset', String(page * PAGE_SIZE));
      if (type === 'function') {
        if (fnSlug.trim()) params.set('function', fnSlug.trim());
        if (fnLevel) params.set('level', fnLevel);
        if (fnTrigger) params.set('trigger', fnTrigger);
      } else {
        if (auditAction.trim()) params.set('action', auditAction.trim());
        if (auditEmail.trim()) params.set('console_email', auditEmail.trim());
      }
      if (type === 'function') {
        const res = await api<LogsResponse<FunctionLogRow>>(`/api/v1/${ref}/logs?${params.toString()}`);
        setLogs(res.data ?? []);
        setCount(res.count ?? 0);
      } else {
        const res = await api<LogsResponse<AuditLogRow>>(`/api/v1/${ref}/logs?${params.toString()}`);
        setAudit(res.data ?? []);
        setCount(res.count ?? 0);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load logs');
    } finally {
      setLoading(false);
    }
  }, [ref, type, page, fnSlug, fnLevel, fnTrigger, auditAction, auditEmail]);

  useEffect(() => {
    load();
  }, [load]);

  function applyFilters(e: FormEvent) {
    e.preventDefault();
    setPage(0);
    setFnSlug(fnSlugInput);
    setAuditAction(auditActionInput);
    setAuditEmail(auditEmailInput);
    // The load effect re-runs when the applied filter state changes.
  }

  function switchType(next: 'function' | 'audit') {
    setType(next);
    setPage(0);
    setFnSlugInput('');
    setFnSlug('');
    setFnLevel('');
    setFnTrigger('');
    setAuditActionInput('');
    setAuditAction('');
    setAuditEmailInput('');
    setAuditEmail('');
  }

  return (
    <div className="space-y-6">
      <Card>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Button variant={type === 'function' ? 'primary' : 'secondary'} onClick={() => switchType('function')}>
            Function logs
          </Button>
          <Button variant={type === 'audit' ? 'primary' : 'secondary'} onClick={() => switchType('audit')}>
            Audit log
          </Button>
          <span className="ml-auto text-xs text-zinc-500">{count} entries total</span>
          <Button variant="secondary" onClick={load} disabled={loading}>
            Refresh
          </Button>
        </div>
        <form onSubmit={applyFilters} className="mb-3 flex flex-wrap items-end gap-2">
          {type === 'function' ? (
            <>
              <div>
                <label className={labelCls} htmlFor="logs-function">Function slug</label>
                <Input id="logs-function" value={fnSlugInput} onChange={(e) => setFnSlugInput(e.target.value)} placeholder="e.g. hello" />
              </div>
              <div>
                <label className={labelCls} htmlFor="logs-level">Level</label>
                <Select id="logs-level" value={fnLevel} onChange={(e) => setFnLevel(e.target.value)}>
                  <option value="">— any —</option>
                  <option value="info">info</option>
                  <option value="error">error</option>
                </Select>
              </div>
              <div>
                <label className={labelCls} htmlFor="logs-trigger">Trigger</label>
                <Select id="logs-trigger" value={fnTrigger} onChange={(e) => setFnTrigger(e.target.value)}>
                  <option value="">— any —</option>
                  <option value="manual">manual</option>
                  <option value="cron">cron</option>
                  <option value="hook">hook</option>
                </Select>
              </div>
            </>
          ) : (
            <>
              <div>
                <label className={labelCls} htmlFor="logs-action">Action</label>
                <Input id="logs-action" value={auditActionInput} onChange={(e) => setAuditActionInput(e.target.value)} placeholder="e.g. table.create" />
              </div>
              <div>
                <label className={labelCls} htmlFor="logs-email">User email</label>
                <Input id="logs-email" value={auditEmailInput} onChange={(e) => setAuditEmailInput(e.target.value)} placeholder="user@example.com" />
              </div>
            </>
          )}
          <Button type="submit" disabled={loading}>
            Apply filters
          </Button>
        </form>
        <p className="mb-3 text-xs text-zinc-500">
          {type === 'function'
            ? 'Every console.log / console.error line from every edge-function invocation in this project, newest first.'
            : 'Every audited console write for this project (table changes, key rotation, settings updates, user deletes), newest first.'}
        </p>
        <ErrorBox error={error} />
        {loading ? (
          <Spinner label="Loading logs…" />
        ) : type === 'function' ? (
          logs.length === 0 ? (
            <p className="text-sm text-zinc-400">No function logs match these filters.</p>
          ) : (
            <ul className="space-y-1">
              {logs.map((l) => (
                <li key={l.id} className="rounded-md border border-zinc-800 px-3 py-2 font-mono text-xs">
                  <span className="text-zinc-500">{new Date(l.created_at).toLocaleString()}</span>{' '}
                  <span className="text-zinc-200">{l.slug}</span>{' '}
                  <span className="text-zinc-500">· {l.trigger}</span>{' '}
                  <span className={l.level === 'error' ? 'font-semibold text-red-300' : 'text-zinc-400'}>
                    {l.level}
                  </span>
                  <span className="block whitespace-pre-wrap break-words text-zinc-300">{l.message}</span>
                </li>
              ))}
            </ul>
          )
        ) : audit.length === 0 ? (
          <p className="text-sm text-zinc-400">No audit entries match these filters.</p>
        ) : (
          <ul className="space-y-1">
            {audit.map((a) => (
              <li key={a.id} className="rounded-md border border-zinc-800 px-3 py-2 font-mono text-xs">
                <span className="text-zinc-500">{new Date(a.created_at).toLocaleString()}</span>{' '}
                <span className="text-zinc-200">{a.action}</span>{' '}
                <span className="text-zinc-500">· {a.console_email}</span>
                <span className="block whitespace-pre-wrap break-words text-zinc-400">
                  {JSON.stringify(a.details)}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex items-center gap-2 text-xs text-zinc-400">
          <Button variant="secondary" disabled={page === 0 || loading} onClick={() => setPage(page - 1)}>
            ← Prev
          </Button>
          <span>Page {page + 1}</span>
          <Button
            variant="secondary"
            disabled={(page + 1) * PAGE_SIZE >= count || loading}
            onClick={() => setPage(page + 1)}
          >
            Next →
          </Button>
        </div>
      </Card>
    </div>
  );
}
