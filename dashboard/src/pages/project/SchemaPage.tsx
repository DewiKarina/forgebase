import { useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Textarea, labelCls } from '../../components/ui';

export default function SchemaPage({ ref }: { ref: string }) {
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  const [sql, setSql] = useState('ALTER TABLE todos ADD COLUMN note text;');
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyResult, setApplyResult] = useState<unknown>(null);

  async function exportSchema() {
    setExporting(true);
    setExportError(null);
    setExported(null);
    try {
      const res = await api<{ sql: string }>(`/api/v1/${ref}/schema/export`);
      setExported(res.sql);
      const blob = new Blob([res.sql], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${ref}-schema.sql`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setExporting(false);
    }
  }

  async function apply(e: FormEvent) {
    e.preventDefault();
    if (!sql.trim()) return;
    setApplying(true);
    setApplyError(null);
    setApplyResult(null);
    try {
      const res = await api(`/api/v1/${ref}/schema/apply`, { method: 'POST', body: { sql } });
      setApplyResult(res);
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : 'Apply failed');
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Schema export</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Downloads a real SQL dump of this project's schema, generated from live database
          metadata: <code className="font-mono">CREATE TABLE</code> for every project table
          (columns, types, defaults, constraints), plus indexes. Row-level and column
          policies are ForgeBase app-level rules, not Postgres RLS, so they are exported as
          comments, not statements.
        </p>
        <ErrorBox error={exportError} />
        <Button onClick={exportSchema} disabled={exporting}>
          {exporting ? 'Exporting…' : 'Export schema (.sql)'}
        </Button>
        {exported !== null && (
          <div className="mt-3">
            <CodeBlock code={exported} lang="sql" />
          </div>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Apply a migration</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Runs several statements in one transaction. Only DDL/DML touching this project's
          schema is allowed (<code className="font-mono">ALTER/CREATE/DROP TABLE</code>,{' '}
          <code className="font-mono">CREATE/DROP INDEX</code>,{' '}
          <code className="font-mono">INSERT/UPDATE/DELETE</code>,{' '}
          <code className="font-mono">CREATE/DROP FUNCTION/TRIGGER</code>). Anything touching
          the internal <code className="font-mono">forge</code> schema, another project's
          schema, <code className="font-mono">CREATE EXTENSION</code>,{' '}
          <code className="font-mono">COPY</code>, <code className="font-mono">DO</code>, roles
          or grants is rejected. Unqualified table names resolve to this project. After a
          successful apply, the table registry is re-synced from the real schema, so tables
          and columns added here show up in the Table Editor.
        </p>
        <form onSubmit={apply} className="space-y-3">
          <div>
            <label className={labelCls} htmlFor="schema-sql">Migration SQL</label>
            <Textarea id="schema-sql" rows={8} className="resize-y" value={sql} onChange={(e) => setSql(e.target.value)} spellCheck={false} />
          </div>
          <ErrorBox error={applyError} />
          <Button type="submit" disabled={applying || !sql.trim()}>
            {applying ? 'Applying…' : 'Apply migration'}
          </Button>
        </form>
        {applyResult !== null && (
          <div className="mt-3">
            <CodeBlock code={JSON.stringify(applyResult, null, 2)} lang="json" />
          </div>
        )}
      </Card>
    </div>
  );
}
