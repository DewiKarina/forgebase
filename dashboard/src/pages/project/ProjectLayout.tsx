// Project shell: loads the project and its keys, renders the project
// sidebar, and mounts the active project page with the keys it needs.

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  api,
  getProjectKeys,
  saveProjectKeys,
  type Project,
  type StoredProjectKeys,
} from '../../lib/api';
import { navigate, type ProjectPage, type Route } from '../../lib/router';
import { Shell } from '../../components/layout';
import { ErrorBox, Spinner } from '../../components/ui';

export interface ProjectPageProps {
  project: Project;
  apiKey: string | null;
  anonKey: string | null;
  onKeysSaved: () => void;
}

export default function ProjectLayout({
  route,
  page,
  onLogout,
  children,
}: {
  route: Route;
  page: ProjectPage;
  onLogout: () => void;
  children: (props: ProjectPageProps) => ReactNode;
}) {
  const ref = route.name === 'project' ? route.ref : '';
  const [project, setProject] = useState<Project | null>(null);
  const [keys, setKeys] = useState<StoredProjectKeys | null>(() => getProjectKeys(ref));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [keysVersion, setKeysVersion] = useState(0);

  const refreshKeys = useCallback(() => {
    const stored = getProjectKeys(ref);
    if (stored) {
      setKeys(stored);
      return;
    }
    // Org members cannot use /projects/:ref/keys (ownership-only);
    // /api/v1/org-projects/:ref returns the keys for non-viewers.
    api<{ apiKey: string; anonKey: string }>(`/projects/${ref}/keys`)
      .catch(() => api<{ apiKey?: string; anonKey?: string }>(`/api/v1/org-projects/${ref}`))
      .then((k) => {
        if (!k.apiKey || !k.anonKey) return;
        saveProjectKeys(ref, { apiKey: k.apiKey, anonKey: k.anonKey });
        setKeys({ apiKey: k.apiKey, anonKey: k.anonKey });
      })
      .catch(() => undefined);
  }, [ref]);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setProject(null);
    // GET /projects/:ref requires ownership; org members fall back to
    // GET /api/v1/org-projects/:ref, which also accepts org membership
    // (viewers get the project without its keys).
    api<Project>(`/projects/${ref}`)
      .catch(() => api<Project>(`/api/v1/org-projects/${ref}`))
      .then((p) => {
        setProject(p);
        setLoading(false);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : 'Failed to load project');
        setLoading(false);
      });
    refreshKeys();
  }, [ref, refreshKeys]);

  // Re-read keys after a page saves/rotates them (ApiDocs, Overview, Settings).
  useEffect(() => {
    if (keysVersion > 0) setKeys(getProjectKeys(ref));
  }, [keysVersion, ref]);

  // 'keys' belum ada di union ProjectPage (router.ts, dibuat Worker 3):
  // map dilonggarkan ke Record<string, string> agar judulnya bisa
  // ditambahkan di sini tanpa mengubah logika pemuatan proyek/key.
  const titles: Record<string, string> = {
    overview: 'Project overview',
    usage: 'Usage',
    advisors: 'Advisors',
    backups: 'Backups',
    tables: 'Table Editor',
    sql: 'SQL Editor',
    auth: 'Authentication',
    storage: 'Storage',
    functions: 'Edge Functions',
    secrets: 'Secrets',
    realtime: 'Realtime',
    api: 'API Docs',
    keys: 'Kunci API',
    settings: 'Project Settings',
    logs: 'Logs',
    webhooks: 'Database Webhooks',
    rpc: 'Database Functions',
    graphql: 'GraphQL',
    schema: 'Schema Export & Migrations',
    extensions: 'Extensions',
    roles: 'Database Roles',
  };

  if (loading) {
    return (
      <Shell route={route} title="Loading project…" onLogout={onLogout}>
        <Spinner label="Loading project…" />
      </Shell>
    );
  }

  if (!project) {
    return (
      <Shell route={route} title="Project not found" onLogout={onLogout}>
        <ErrorBox error={error ?? `No project with ref "${ref}".`} />
        <button
          type="button"
          className="mt-4 text-sm text-emerald-300 underline"
          onClick={() => navigate('#/projects')}
        >
          Back to all projects
        </button>
      </Shell>
    );
  }

  return (
    <Shell
      route={route}
      projectName={project.name}
      projectRef={project.ref}
      title={titles[page]}
      subtitle={`${project.name} · ref: ${project.ref}${project.created_at ? ` · created ${new Date(project.created_at).toLocaleString()}` : ''}`}
      onLogout={onLogout}
    >
      {!keys && page !== 'api' && page !== 'settings' && (
        <div className="mb-4 rounded-md border border-amber-900 bg-amber-950/50 px-3 py-2 text-sm text-amber-300">
          No project API key saved in this browser for <span className="font-mono">{project.ref}</span>.
          Row reads, inserts, uploads and function invokes need it — open the{' '}
          <a href={`#/project/${encodeURIComponent(project.ref)}/api`} className="underline">
            API Docs
          </a>{' '}
          page to fetch it from the server. Table creation and listing use your console JWT and still work.
        </div>
      )}
      {children({
        project,
        apiKey: keys?.apiKey ?? null,
        anonKey: keys?.anonKey ?? null,
        onKeysSaved: () => setKeysVersion((v) => v + 1),
      })}
    </Shell>
  );
}
