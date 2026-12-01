import { useState, type FormEvent } from 'react';
import { api, API_URL } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Input, Textarea, labelCls } from '../../components/ui';

const HELLO_WORLD = `// Hello-world edge function.
// The code runs as a function body in the vm sandbox (5s timeout).
// Available: \`input\` (the JSON request body) and \`ctx\`
// (\`ctx.project\` = project ref, \`ctx.baseUrl\` = this backend's URL).
// Return any JSON value. No \`require\`/network except fetch to the
// project's own DB API via ctx.baseUrl.
return { message: "Hello, " + (input.name || "world") + "!", at: new Date().toISOString() };
`;

// SPEC v0.1 defines deploy (POST /functions/v1/:ref) and invoke
// (POST /functions/v1/:ref/:slug) but NO list-functions endpoint, so
// deployed functions are tracked only in this session's local list.

export default function FunctionsTab({ ref, apiKey }: { ref: string; apiKey: string | null }) {
  const [slug, setSlug] = useState('hello_world');
  const [code, setCode] = useState(HELLO_WORLD);
  const [deploying, setDeploying] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [deployed, setDeployed] = useState<string[]>([]);
  const [invokeSlug, setInvokeSlug] = useState('hello_world');
  const [invokeInput, setInvokeInput] = useState('{"name": "ForgeBase"}');
  const [invoking, setInvoking] = useState(false);
  const [invokeError, setInvokeError] = useState<string | null>(null);
  const [invokeResult, setInvokeResult] = useState<unknown>(null);

  async function deploy(e: FormEvent) {
    e.preventDefault();
    if (!slug.trim() || !code.trim()) return;
    setDeploying(true);
    setDeployError(null);
    try {
      await api(`/functions/v1/${ref}`, { method: 'POST', body: { slug: slug.trim(), code } });
      setDeployed((d) => (d.includes(slug.trim()) ? d : [...d, slug.trim()]));
      setInvokeSlug(slug.trim());
    } catch (err) {
      setDeployError(err instanceof Error ? err.message : 'Deploy failed');
    } finally {
      setDeploying(false);
    }
  }

  async function invoke(e: FormEvent) {
    e.preventDefault();
    if (!invokeSlug.trim()) return;
    if (!apiKey) {
      setInvokeError('A project API key is required to invoke a function (SPEC). Paste it in the API Docs tab.');
      return;
    }
    let input: unknown = {};
    try {
      input = invokeInput.trim() ? JSON.parse(invokeInput) : {};
    } catch {
      setInvokeError('Invoke input is not valid JSON.');
      return;
    }
    setInvoking(true);
    setInvokeError(null);
    setInvokeResult(null);
    try {
      const res = await api<unknown>(`/functions/v1/${ref}/${invokeSlug.trim()}`, {
        method: 'POST',
        apiKey,
        admin: false,
        body: input,
      });
      setInvokeResult(res);
    } catch (err) {
      setInvokeError(err instanceof Error ? err.message : 'Invoke failed');
    } finally {
      setInvoking(false);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Deploy edge function</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          JavaScript stored in Postgres and run in a Node <code className="font-mono">vm</code> sandbox
          (5s timeout, no <code className="font-mono">require</code>/network except fetch to the
          project's own DB API). Slugs allow only <code className="font-mono">[a-z0-9_]</code> —
          no hyphens. The code is a function body: use <code className="font-mono">input</code> and{' '}
          <code className="font-mono">ctx</code>, and <code className="font-mono">return</code> JSON.
        </p>
        <form onSubmit={deploy} className="space-y-3">
          <div>
            <label className={labelCls} htmlFor="fn-slug">Slug</label>
            <Input id="fn-slug" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="hello_world" pattern="[a-z0-9_]+" title="Lowercase letters, digits and underscores only — hyphens are rejected by the backend" />
          </div>
          <div>
            <label className={labelCls} htmlFor="fn-code">Code</label>
            <Textarea id="fn-code" rows={14} value={code} onChange={(e) => setCode(e.target.value)} spellCheck={false} />
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={deploying || !slug.trim() || !code.trim()}>
              {deploying ? 'Deploying…' : 'Deploy function'}
            </Button>
            <Button variant="secondary" onClick={() => setCode(HELLO_WORLD)}>
              Reset to hello-world
            </Button>
          </div>
          <ErrorBox error={deployError} />
        </form>
        {deployed.length > 0 && (
          <div className="mt-4">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
              Deployed this session
            </h3>
            <ul className="space-y-1">
              {deployed.map((s) => (
                <li key={s}>
                  <button
                    type="button"
                    className="font-mono text-sm text-emerald-300 hover:underline"
                    onClick={() => setInvokeSlug(s)}
                  >
                    {s}
                  </button>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-zinc-500">
              SPEC v0.1 has no list-functions endpoint, so functions deployed in an earlier session
              are not shown here — invoke them by slug below.
            </p>
          </div>
        )}
      </Card>

      <div className="space-y-6">
        <Card>
          <h2 className="mb-1 text-sm font-semibold text-zinc-100">Invoke function</h2>
          <p className="mb-4 text-xs text-zinc-500">
            POST /functions/v1/{ref}/&lt;slug&gt; with the project API key.
          </p>
          {!apiKey && (
            <p className="mb-3 text-sm text-amber-300">
              A project API key is required to invoke. Paste it in the API Docs tab.
            </p>
          )}
          <form onSubmit={invoke} className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="invoke-slug">Slug</label>
              <Input id="invoke-slug" value={invokeSlug} onChange={(e) => setInvokeSlug(e.target.value)} placeholder="hello_world" />
            </div>
            <div>
              <label className={labelCls} htmlFor="invoke-input">JSON input</label>
              <Textarea id="invoke-input" rows={4} value={invokeInput} onChange={(e) => setInvokeInput(e.target.value)} spellCheck={false} />
            </div>
            <Button type="submit" disabled={invoking || !apiKey || !invokeSlug.trim()}>
              {invoking ? 'Invoking…' : 'Invoke'}
            </Button>
            <ErrorBox error={invokeError} />
          </form>
          {invokeResult !== null && (
            <div className="mt-4">
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">Result</h3>
              <CodeBlock code={JSON.stringify(invokeResult, null, 2)} lang="json" />
            </div>
          )}
        </Card>

        <Card>
          <h2 className="mb-2 text-sm font-semibold text-zinc-100">API reference</h2>
          <CodeBlock
            code={`# Deploy (admin JWT)
curl -X POST -H "Authorization: Bearer <ADMIN_JWT>" \\
  -H "Content-Type: application/json" \\
  -d '{"slug":"hello_world","code":"return {message: \\"Hello, \\" + (input.name || \\"world\\") + \\"!\\"};"}' \\
  ${API_URL}/functions/v1/${ref}

# Invoke (project API key)
curl -X POST -H "apikey: <PROJECT_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"ForgeBase"}' \\
  ${API_URL}/functions/v1/${ref}/hello_world`}
          />
        </Card>
      </div>
    </div>
  );
}
