import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Input, Select, Spinner, Textarea, labelCls } from '../../components/ui';

interface RpcFunction {
  name: string;
  args: { name: string; type: string }[];
  identity_args: string;
  returns: string;
  language: string;
}

const ARG_TYPES = ['text', 'integer', 'real', 'boolean', 'timestamp', 'jsonb', 'uuid', 'vector'];
const RETURN_TYPES = [...ARG_TYPES, 'void', 'trigger'];

const ADD_EXAMPLE_BODY = 'SELECT a + b';

export default function RpcPage({ ref, apiKey }: { ref: string; apiKey: string | null }) {
  const [functions, setFunctions] = useState<RpcFunction[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('add');
  const [argsText, setArgsText] = useState('a integer\nb integer');
  const [returns, setReturns] = useState('integer');
  const [language, setLanguage] = useState<'sql' | 'plpgsql'>('sql');
  const [body, setBody] = useState(ADD_EXAMPLE_BODY);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [callName, setCallName] = useState('');
  const [callArgs, setCallArgs] = useState('{"a": 2, "b": 3}');
  const [calling, setCalling] = useState(false);
  const [callError, setCallError] = useState<string | null>(null);
  const [callResult, setCallResult] = useState<unknown>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setFunctions(await api<RpcFunction[]>(`/api/v1/${ref}/rpc`));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load functions');
    } finally {
      setLoading(false);
    }
  }, [ref]);

  useEffect(() => {
    load();
  }, [load]);

  function parseArgs(): { name: string; type: string }[] {
    return argsText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [argName, argType] = line.split(/\s+/);
        if (!argName || !argType) throw new Error(`Bad argument line: "${line}" — use "name type"`);
        return { name: argName, type: argType };
      });
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setCreateError(null);
    try {
      const args = parseArgs();
      await api(`/api/v1/${ref}/rpc`, {
        method: 'POST',
        body: { name: name.trim(), args, returns, language, body },
      });
      setCallName(name.trim());
      await load();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Failed to create function');
    } finally {
      setCreating(false);
    }
  }

  async function remove(fnName: string) {
    if (!window.confirm(`Drop function "${fnName}"? Triggers using it will break.`)) return;
    try {
      await api(`/api/v1/${ref}/rpc/${fnName}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to drop function');
    }
  }

  async function callFn(e: FormEvent) {
    e.preventDefault();
    if (!callName.trim()) return;
    setCalling(true);
    setCallError(null);
    setCallResult(null);
    try {
      const args = callArgs.trim() ? (JSON.parse(callArgs) as Record<string, unknown>) : {};
      const res = await api<unknown>(`/api/v1/${ref}/rpc/${callName.trim()}`, {
        method: 'POST',
        apiKey: apiKey ?? undefined,
        console: apiKey ? false : true,
        body: { args },
      });
      setCallResult(res);
    } catch (err) {
      setCallError(err instanceof Error ? err.message : 'Call failed');
    } finally {
      setCalling(false);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Database functions (RPC)</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Postgres functions living in this project's schema (
          <code className="font-mono">p_{ref}</code>). Create with SQL or PL/pgSQL, then call
          them from the API or from the form below. Functions run with the project's schema
          first on their search path, so unqualified table names resolve to project tables.
          Functions returning <code className="font-mono">trigger</code> cannot be called
          directly — attach them to a table trigger in the Table Editor instead. Bodies may
          not reference the internal <code className="font-mono">forge</code> schema.
        </p>
        <form onSubmit={create} className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <div>
              <label className={labelCls} htmlFor="rpc-name">Function name</label>
              <Input id="rpc-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="add" />
            </div>
            <div>
              <label className={labelCls} htmlFor="rpc-returns">Returns</label>
              <Select id="rpc-returns" value={returns} onChange={(e) => setReturns(e.target.value)}>
                {RETURN_TYPES.map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </Select>
            </div>
            <div>
              <label className={labelCls} htmlFor="rpc-lang">Language</label>
              <Select id="rpc-lang" value={language} onChange={(e) => setLanguage(e.target.value as 'sql' | 'plpgsql')}>
                <option value="sql">sql</option>
                <option value="plpgsql">plpgsql</option>
              </Select>
            </div>
          </div>
          <div>
            <label className={labelCls} htmlFor="rpc-args">Arguments (one per line: name type)</label>
            <Textarea id="rpc-args" rows={3} value={argsText} onChange={(e) => setArgsText(e.target.value)} spellCheck={false} />
          </div>
          <div>
            <label className={labelCls} htmlFor="rpc-body">Body</label>
            <Textarea id="rpc-body" rows={6} className="resize-y" value={body} onChange={(e) => setBody(e.target.value)} spellCheck={false} />
          </div>
          <ErrorBox error={createError} />
          <Button type="submit" disabled={creating || !name.trim() || !body.trim()}>
            {creating ? 'Creating…' : 'Create function'}
          </Button>
        </form>
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Functions</h2>
        <ErrorBox error={error} />
        {loading ? (
          <Spinner label="Loading functions…" />
        ) : functions.length === 0 ? (
          <p className="text-sm text-zinc-400">No functions yet in this project.</p>
        ) : (
          <ul className="space-y-1">
            {functions.map((f) => (
              <li key={f.name} className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                <span className="font-mono text-xs text-zinc-200">
                  {f.name}({f.identity_args}) → {f.returns} · {f.language}
                </span>
                <span className="flex gap-2">
                  <Button variant="secondary" onClick={() => { setCallName(f.name); setCallArgs('{}'); }}>
                    Call
                  </Button>
                  <Button variant="danger" onClick={() => remove(f.name)}>Drop</Button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Call a function</h2>
        <form onSubmit={callFn} className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <div>
              <label className={labelCls} htmlFor="rpc-call-name">Function</label>
              <Input id="rpc-call-name" value={callName} onChange={(e) => setCallName(e.target.value)} placeholder="add" />
            </div>
            <div className="min-w-64 flex-1">
              <label className={labelCls} htmlFor="rpc-call-args">Arguments (JSON object)</label>
              <Input id="rpc-call-args" value={callArgs} onChange={(e) => setCallArgs(e.target.value)} placeholder='{"a": 2, "b": 3}' />
            </div>
          </div>
          <ErrorBox error={callError} />
          <Button type="submit" disabled={calling || !callName.trim()}>
            {calling ? 'Calling…' : 'Call'}
          </Button>
        </form>
        {callResult !== null && (
          <div className="mt-3">
            <CodeBlock code={JSON.stringify(callResult, null, 2)} lang="json" />
          </div>
        )}
      </Card>
    </div>
  );
}
