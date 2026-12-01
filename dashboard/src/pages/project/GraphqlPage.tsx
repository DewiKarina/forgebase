import { useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Textarea, labelCls } from '../../components/ui';

const EXAMPLE = `{
  todos(limit: 5) {
    id
    title
    done
  }
}`;

export default function GraphqlPage({ ref, apiKey }: { ref: string; apiKey: string | null }) {
  const [query, setQuery] = useState(EXAMPLE);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<unknown>(null);

  async function run(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const res = await api<unknown>(`/graphql/v1/${ref}`, {
        method: 'POST',
        apiKey: apiKey ?? undefined,
        console: apiKey ? false : true,
        body: { query },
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
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">GraphQL</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          One query field per table, with filter arguments (
          <code className="font-mono">title_eq</code>, <code className="font-mono">done_neq</code>,{' '}
          <code className="font-mono">created_at_gt</code>, <code className="font-mono">created_at_lt</code>,{' '}
          <code className="font-mono">title_like</code>) plus{' '}
          <code className="font-mono">orderBy: "created_at.desc"</code>,{' '}
          <code className="font-mono">limit</code> and <code className="font-mono">offset</code>.
          Reads go through the same path as the REST API: row-level policies and column
          privileges apply (the anon key reads as <code className="font-mono">anon</code>, an
          end-user JWT as <code className="font-mono">authenticated</code>, the project API key
          bypasses). Queries only — there are no mutations; write through the REST API.
          Unknown fields return a real GraphQL validation error.
        </p>
        <form onSubmit={run} className="space-y-3">
          <div>
            <label className={labelCls} htmlFor="gql-query">Query</label>
            <Textarea id="gql-query" rows={12} className="resize-y" value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={running || !query.trim()}>
              {running ? 'Running…' : 'Run query'}
            </Button>
            <Button variant="secondary" onClick={() => setQuery(EXAMPLE)}>
              Reset example
            </Button>
          </div>
          <ErrorBox error={error} />
          {!apiKey && (
            <p className="text-xs text-amber-300">
              No project API key saved in this browser — this query runs with your console JWT
              (service role, bypasses policies). Paste a key in the API Docs tab to query as
              the project instead.
            </p>
          )}
        </form>
      </Card>

      {result !== null && (
        <Card>
          <h2 className="mb-3 text-sm font-semibold text-zinc-100">Result</h2>
          <CodeBlock code={JSON.stringify(result, null, 2)} lang="json" />
        </Card>
      )}
    </div>
  );
}
