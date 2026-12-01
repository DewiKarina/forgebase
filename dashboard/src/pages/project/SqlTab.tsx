import { useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Textarea, labelCls } from '../../components/ui';

interface SqlResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
}

const EXAMPLE = `SELECT id, title, done, created_at FROM todos ORDER BY created_at DESC LIMIT 20`;

export default function SqlTab({ ref }: { ref: string }) {
  const [sql, setSql] = useState(EXAMPLE);
  const [allowWrite, setAllowWrite] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SqlResult | null>(null);
  const [history, setHistory] = useState<
    { sql: string; at: string; ok: boolean; rowCount: number | null; error: string | null }[]
  >([]);

  async function run(e: FormEvent) {
    e.preventDefault();
    if (!sql.trim()) return;
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const res = await api<SqlResult>('/api/v1/sql', {
        method: 'POST',
        body: { sql, allowWrite, projectRef: ref },
      });
      setResult(res);
      setHistory((h) =>
        [{ sql, at: new Date().toLocaleTimeString(), ok: true, rowCount: res.rowCount, error: null }, ...h].slice(0, 20),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Query failed';
      setError(msg);
      setHistory((h) =>
        [{ sql, at: new Date().toLocaleTimeString(), ok: false, rowCount: null, error: msg }, ...h].slice(0, 20),
      );
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">SQL editor</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Run SQL against this project's schema (<code className="font-mono">p_{ref}</code> — table
          names can be written unqualified). <code className="font-mono">SELECT</code> /{' '}
          <code className="font-mono">WITH</code> queries run read-only. Writes and DDL need the
          checkbox below, run with a 5 second statement timeout, and return at most 1000 rows.
          The internal <code className="font-mono">forge</code> schema can only be read, never
          written. Only one statement per run.
        </p>
        <form onSubmit={run} className="space-y-3">
          <div>
            <label className={labelCls} htmlFor="sql-query">SQL</label>
            <Textarea id="sql-query" rows={12} className="resize-y" value={sql} onChange={(e) => setSql(e.target.value)} spellCheck={false} />
          </div>
          <label className="flex items-center gap-2 text-sm text-zinc-300">
            <input type="checkbox" checked={allowWrite} onChange={(e) => setAllowWrite(e.target.checked)} />
            Allow writes / DDL (INSERT, UPDATE, DELETE, CREATE TABLE, …)
          </label>
          <div className="flex gap-2">
            <Button type="submit" disabled={running || !sql.trim()}>
              {running ? 'Running…' : 'Run query'}
            </Button>
            <Button variant="secondary" onClick={() => setSql(EXAMPLE)}>
              Reset example
            </Button>
          </div>
          <ErrorBox error={error} />
        </form>
      </Card>

      {result !== null && (
        <Card>
          <h2 className="mb-3 text-sm font-semibold text-zinc-100">
            Result <span className="ml-2 text-xs font-normal text-zinc-500">{result.rowCount} row(s)</span>
          </h2>
          {result.rows.length === 0 ? (
            <p className="text-sm text-zinc-400">
              Query ran successfully and returned no rows.
              {result.columns.length > 0 && ` Columns: ${result.columns.join(', ')}.`}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-zinc-800 text-xs uppercase text-zinc-500">
                    {result.columns.map((c) => (
                      <th key={c} className="px-2 py-2 font-medium">{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((row, i) => (
                    <tr key={i} className="border-b border-zinc-800/60">
                      {result.columns.map((c) => (
                        <td key={c} className="max-w-xs truncate px-2 py-2 font-mono text-xs text-zinc-300">
                          {typeof row[c] === 'object' ? JSON.stringify(row[c]) : String(row[c] ?? '')}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <details className="mt-3">
            <summary className="cursor-pointer text-xs text-zinc-500">Raw JSON</summary>
            <div className="mt-2">
              <CodeBlock code={JSON.stringify(result.rows, null, 2)} lang="json" />
            </div>
          </details>
        </Card>
      )}

      {history.length > 0 && (
        <Card>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Run history</h2>
            <Button variant="secondary" onClick={() => setHistory([])}>
              Clear
            </Button>
          </div>
          <ul className="space-y-1">
            {history.map((h, i) => (
              <li key={`${h.at}-${i}`}>
                <button
                  type="button"
                  onClick={() => setSql(h.sql)}
                  className="w-full rounded-md px-3 py-2 text-left text-sm hover:bg-zinc-800"
                  title="Load this query back into the editor"
                >
                  <span className={`mr-2 font-mono text-xs ${h.ok ? 'text-emerald-300' : 'text-red-300'}`}>
                    {h.ok ? `OK${h.rowCount !== null ? ` · ${h.rowCount} row(s)` : ''}` : 'ERROR'}
                  </span>
                  <span className="font-mono text-xs text-zinc-300">{h.sql}</span>
                  <span className="ml-2 text-xs text-zinc-500">{h.at}</span>
                  {h.error && <span className="block truncate font-mono text-xs text-red-300">{h.error}</span>}
                </button>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-zinc-500">
            Click a past run to load its SQL back into the editor. History lives only in this
            browser session.
          </p>
        </Card>
      )}
    </div>
  );
}
