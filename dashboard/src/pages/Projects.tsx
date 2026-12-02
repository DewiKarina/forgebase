import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  API_URL,
  api,
  getProjectKeys,
  saveProjectKeys,
  type Project,
  type ProjectCreated,
} from '../lib/api';
import { Button, Card, CodeBlock, CopyButton, ErrorBox, Input, PageHeader, Spinner } from '../components/ui';
import { navigate, projectUrl } from '../lib/router';

/** Mask a secret Supabase-style: first 8 chars + '…' + last 4 chars. */
function maskSecret(value: string): string {
  if (value.length <= 12) return '•'.repeat(value.length);
  return `${value.slice(0, 8)}…${value.slice(-4)}`;
}

export default function Projects() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<ProjectCreated | null>(null);
  const [deletingRef, setDeletingRef] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [revealedAnon, setRevealedAnon] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api<Project[]>('/projects');
      setProjects(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load projects');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    setCreated(null);
    try {
      const p = await api<ProjectCreated>('/projects', { method: 'POST', body: { name: name.trim() } });
      saveProjectKeys(p.ref, { apiKey: p.apiKey, anonKey: p.anonKey });
      setCreated(p);
      setName('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project');
    } finally {
      setCreating(false);
    }
  }

  async function remove(ref: string) {
    setDeletingRef(ref);
    setError(null);
    try {
      await api(`/projects/${ref}`, { method: 'DELETE' });
      setConfirmDelete(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete project');
    } finally {
      setDeletingRef(null);
    }
  }

  return (
    <div>
      <PageHeader
        title="Projects"
        subtitle="Each project gets its own Postgres schema, API key and anon key."
        actions={<Button variant="secondary" onClick={load}>Refresh</Button>}
      />

      {created && (
        <Card className="mb-6 border-emerald-800 bg-emerald-950/30">
          <div className="flex items-start justify-between gap-2">
            <h2 className="text-base font-semibold text-emerald-300">
              Project created — save your service key now
            </h2>
            <Button variant="ghost" onClick={() => setCreated(null)}>
              Dismiss
            </Button>
          </div>
          <div className="mt-3 rounded-md border border-amber-900 bg-amber-950/50 px-3 py-2 text-xs leading-relaxed text-amber-300">
            <strong>Service key (API key) — shown in full only this once.</strong> Copy it now
            and store it somewhere safe. Once you leave this page it will only ever appear
            masked on the project&apos;s API Keys page. The anon key below stays masked too —
            reveal it when you need it.
          </div>
          <div className="mt-4 space-y-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-400">Project URL</span>
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">
                  {`${API_URL || window.location.origin}/api/v1/${created.ref}`}
                </code>
                <CopyButton text={`${API_URL || window.location.origin}/api/v1/${created.ref}`} />
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-400">Ref</span>
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">{created.ref}</code>
                <CopyButton text={created.ref} />
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-400">Service key (API key)</span>
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">{created.apiKey}</code>
                <CopyButton text={created.apiKey} />
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-400">Anon key</span>
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">
                  {revealedAnon ? created.anonKey : maskSecret(created.anonKey)}
                </code>
                <Button variant="ghost" onClick={() => setRevealedAnon((v) => !v)}>
                  {revealedAnon ? 'Hide' : 'Reveal'}
                </Button>
                <CopyButton text={created.anonKey} />
              </span>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button onClick={() => navigate(projectUrl(created.ref))}>Buka proyek</Button>
            <Button variant="secondary" onClick={() => navigate(projectUrl(created.ref, 'keys'))}>
              Lihat semua key
            </Button>
          </div>
        </Card>
      )}

      <div className="mb-6 max-w-md">
        <Card>
          <h2 className="mb-3 text-sm font-semibold text-zinc-100">Create project</h2>
          <form onSubmit={create} className="space-y-3">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Project name, e.g. my-app"
              aria-label="Project name"
            />
            <Button type="submit" className="w-full" disabled={creating || !name.trim()}>
              {creating ? 'Creating…' : 'Create project'}
            </Button>
          </form>
          <p className="mt-3 text-xs leading-relaxed text-zinc-500">
            The service key is shown in full only once, right after creation. This dashboard
            saves both keys in your browser (localStorage) so the Tables, Storage and Functions
            tabs can use them — you can view them again (masked) any time on the project&apos;s
            API Keys page.
          </p>
        </Card>
      </div>

      <ErrorBox error={error} />

      {loading ? (
        <Spinner label="Loading projects…" />
      ) : projects.length === 0 ? (
        <Card>
          <p className="text-sm text-zinc-400">
            No projects yet. Create your first project above — it will get a Postgres schema
            (<code className="font-mono text-zinc-200">p_&lt;ref&gt;</code>) and its own keys.
          </p>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {projects.map((p) => {
            const keys = getProjectKeys(p.ref);
            return (
              <Card key={p.id ?? p.ref} className="flex flex-col">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-zinc-50">{p.name}</h2>
                    <p className="mt-0.5 font-mono text-xs text-zinc-400">{p.ref}</p>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs ${
                      keys ? 'bg-emerald-950 text-emerald-300' : 'bg-amber-950 text-amber-300'
                    }`}
                    title={keys ? 'API key saved in this browser' : 'API key not saved in this browser — paste it in the project detail page'}
                  >
                    {keys ? 'Key saved' : 'No key saved'}
                  </span>
                </div>
                {p.created_at && (
                  <p className="mt-2 text-xs text-zinc-500">
                    Created {new Date(p.created_at).toLocaleString()}
                  </p>
                )}
                <div className="mt-4 flex gap-2">
                  <Button variant="primary" onClick={() => navigate(projectUrl(p.ref))}>
                    Open
                  </Button>
                  {confirmDelete === p.ref ? (
                    <>
                      <Button variant="danger" disabled={deletingRef === p.ref} onClick={() => remove(p.ref)}>
                        {deletingRef === p.ref ? 'Deleting…' : 'Confirm delete'}
                      </Button>
                      <Button variant="ghost" onClick={() => setConfirmDelete(null)}>
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <Button variant="danger" onClick={() => setConfirmDelete(p.ref)}>
                      Delete
                    </Button>
                  )}
                </div>
                {!keys && (
                  <p className="mt-3 text-xs text-zinc-500">
                    No key saved in this browser. Open the project — the API Keys page fetches
                    the keys from the server, or paste them in Project Settings.
                  </p>
                )}
              </Card>
            );
          })}
        </div>
      )}

      <div className="mt-8">
        <h3 className="mb-2 text-sm font-semibold text-zinc-200">API reference</h3>
        <CodeBlock
          code={`# List projects (console JWT)
curl -H "Authorization: Bearer <CONSOLE_JWT>" http://localhost:3000/projects

# Create project — returns apiKey + anonKey exactly once
curl -X POST -H "Authorization: Bearer <CONSOLE_JWT>" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"my-app"}' http://localhost:3000/projects`}
        />
      </div>
    </div>
  );
}
