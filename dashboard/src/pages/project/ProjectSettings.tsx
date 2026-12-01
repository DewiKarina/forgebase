// Project Settings — key management and the danger zone (delete project).

import { useState } from 'react';
import {
  api,
  saveProjectKeys,
  type StoredProjectKeys,
} from '../../lib/api';
import { navigate } from '../../lib/router';
import { Button, Card, CopyButton, ErrorBox, Input, labelCls } from '../../components/ui';
import type { ProjectPageProps } from './ProjectLayout';

export default function ProjectSettings({ project, apiKey, anonKey, onKeysSaved }: ProjectPageProps) {
  const [pasteKey, setPasteKey] = useState('');
  const [pasteAnon, setPasteAnon] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  async function rotateKeys() {
    if (
      !window.confirm(
        'Rotate the project keys? The current API key, anon key and end-user JWTs will stop working immediately. Update any app using the old keys.',
      )
    )
      return;
    setRotating(true);
    setError(null);
    setMsg('');
    try {
      const keys = await api<{ apiKey: string; anonKey: string }>(
        `/projects/${project.ref}/keys/rotate`,
        { method: 'POST', body: {} },
      );
      saveProjectKeys(project.ref, keys);
      setMsg('Keys rotated — old keys no longer work.');
      onKeysSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Key rotation failed');
    } finally {
      setRotating(false);
    }
  }

  function savePasted() {
    if (!pasteKey.trim()) return;
    const keys: StoredProjectKeys = { apiKey: pasteKey.trim(), anonKey: pasteAnon.trim() };
    saveProjectKeys(project.ref, keys);
    setMsg('Keys saved in this browser (localStorage).');
    setPasteKey('');
    setPasteAnon('');
    onKeysSaved();
  }

  async function deleteProject() {
    setDeleting(true);
    setError(null);
    try {
      await api(`/projects/${project.ref}`, { method: 'DELETE' });
      navigate('#/projects');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete project');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Project</h2>
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Name</span>
            <span className="text-zinc-100">{project.name}</span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Ref</span>
            <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">{project.ref}</code>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Postgres schema</span>
            <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">p_{project.ref}</code>
          </div>
          {project.created_at && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-400">Created</span>
              <span className="text-zinc-100">{new Date(project.created_at).toLocaleString()}</span>
            </div>
          )}
        </div>
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">API keys</h2>
        <div className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">API key</span>
            {apiKey ? (
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">{apiKey}</code>
                <CopyButton text={apiKey} />
              </span>
            ) : (
              <span className="text-amber-300">Not saved in this browser</span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Anon key</span>
            {anonKey ? (
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">{anonKey}</code>
                <CopyButton text={anonKey} />
              </span>
            ) : (
              <span className="text-amber-300">Not saved in this browser</span>
            )}
          </div>
        </div>
        <ErrorBox error={error} />
        {msg && <p className="mt-3 text-sm text-emerald-300">{msg}</p>}
        <div className="mt-3 flex gap-2">
          <Button variant="danger" onClick={rotateKeys} disabled={rotating}>
            {rotating ? 'Rotating…' : 'Rotate keys'}
          </Button>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-zinc-500">
          Rotation regenerates both keys and the per-project JWT secret, so old end-user tokens
          stop working too.
        </p>
      </Card>

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Paste keys for this project</h2>
        <p className="mb-3 text-xs text-zinc-500">
          Created this project elsewhere, or cleared browser storage? Paste the keys here to
          enable the Table Editor, Storage and Edge Functions pages.
        </p>
        <div className="space-y-3">
          <div>
            <label className={labelCls} htmlFor="paste-apikey">API key</label>
            <Input id="paste-apikey" value={pasteKey} onChange={(e) => setPasteKey(e.target.value)} placeholder="fbk_…" />
          </div>
          <div>
            <label className={labelCls} htmlFor="paste-anonkey">Anon key (optional)</label>
            <Input id="paste-anonkey" value={pasteAnon} onChange={(e) => setPasteAnon(e.target.value)} placeholder="anon key" />
          </div>
          <Button variant="secondary" onClick={savePasted} disabled={!pasteKey.trim()}>
            Save keys in this browser
          </Button>
        </div>
      </Card>

      <Card className="border-red-900">
        <h2 className="mb-1 text-sm font-semibold text-red-300">Danger zone</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Deleting a project drops its Postgres schema and all of its tables, users, buckets,
          files, functions and secrets. This cannot be undone.
        </p>
        {confirmDelete ? (
          <div className="flex gap-2">
            <Button variant="danger" onClick={deleteProject} disabled={deleting}>
              {deleting ? 'Deleting…' : 'Confirm — delete this project'}
            </Button>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button variant="danger" onClick={() => setConfirmDelete(true)}>
            Delete project
          </Button>
        )}
      </Card>
    </div>
  );
}
