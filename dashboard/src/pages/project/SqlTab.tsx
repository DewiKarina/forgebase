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
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Query failed');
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
    </div>
  );
}
