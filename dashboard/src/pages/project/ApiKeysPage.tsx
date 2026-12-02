// API Keys — the canonical page for a project's credentials (route
// #/project/:ref/keys). Supabase-style display: every key is MASKED by
// default (a few leading + trailing characters), with a per-key Reveal
// toggle and Copy button. The service key (API key) is only ever shown
// in full once — right after creation or rotation — and is masked again
// afterwards. Key values are never written to the console, to a URL, or
// into example code (examples use placeholders).

import { useCallback, useEffect, useState } from 'react';
import { API_URL, api, saveProjectKeys } from '../../lib/api';
import { Button, Card, CopyButton, ErrorBox, Spinner } from '../../components/ui';
import type { ProjectPageProps } from './ProjectLayout';

/** Mask a secret Supabase-style: first 8 chars + '…' + last 4 chars. */
function maskSecret(value: string): string {
  if (value.length <= 12) return '•'.repeat(value.length);
  return `${value.slice(0, 8)}…${value.slice(-4)}`;
}

function KeyRow({
  label,
  hint,
  value,
  secret,
}: {
  label: string;
  hint: string;
  value: string;
  secret?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="rounded-md border border-zinc-800 px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-zinc-100">{label}</p>
          <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{hint}</p>
        </div>
        <span className="flex items-center gap-1">
          <code className="max-w-full rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">
            {revealed ? value : maskSecret(value)}
          </code>
          <Button variant="ghost" onClick={() => setRevealed((v) => !v)}>
            {revealed ? 'Hide' : 'Reveal'}
          </Button>
          <CopyButton text={value} />
        </span>
      </div>
      {secret && (
        <p className="mt-2 rounded border border-amber-900 bg-amber-950/50 px-2 py-1.5 text-xs leading-relaxed text-amber-300">
          Service key — full access to this project. Never share it, never put it in frontend
          code or a public repo. If it leaks, rotate the keys below immediately.
        </p>
      )}
    </div>
  );
}

/** Minimal bash highlighting for the usage example: comments + quoted strings. */
function highlightBashLine(line: string) {
  if (line.trimStart().startsWith('#')) {
    return <span className="text-zinc-500">{line}</span>;
  }
  const parts = line.split(/("[^"]*"|'[^']*')/g);
  return (
    <>
      {parts.map((p, i) =>
        /^["']/.test(p) ? (
          <span key={i} className="text-emerald-300">
            {p}
          </span>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

export default function ApiKeysPage({ project, apiKey, anonKey, onKeysSaved }: ProjectPageProps) {
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotateMsg, setRotateMsg] = useState('');
  // New service key after a rotation: shown in full exactly once here,
  // then masked again (the row above always stays masked by default).
  const [justRotated, setJustRotated] = useState<string | null>(null);

  // Keys are retrievable from the server (GET /projects/:ref/keys), so a
  // project created elsewhere still shows its keys here. Org members fall
  // back to /api/v1/org-projects/:ref (same fallback as ProjectLayout).
  const fetchKeys = useCallback(async () => {
    if (apiKey && anonKey) return;
    setKeysLoading(true);
    setKeysError(null);
    try {
      const keys = await api<{ apiKey: string; anonKey: string }>(`/projects/${project.ref}/keys`).catch(() =>
        api<{ apiKey?: string; anonKey?: string }>(`/api/v1/org-projects/${project.ref}`),
      );
      if (!keys.apiKey || !keys.anonKey) throw new Error('No keys returned for this project');
      saveProjectKeys(project.ref, { apiKey: keys.apiKey, anonKey: keys.anonKey });
      onKeysSaved();
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : 'Failed to load keys');
    } finally {
      setKeysLoading(false);
    }
  }, [apiKey, anonKey, project.ref, onKeysSaved]);

  useEffect(() => {
    fetchKeys();
  }, [fetchKeys]);

  async function rotateKeys() {
    if (
      !window.confirm(
        'Rotate the project keys? The current API key, anon key and end-user JWTs will stop working immediately. Update any app using the old keys.',
      )
    )
      return;
    setRotating(true);
    setKeysError(null);
    setRotateMsg('');
    try {
      const keys = await api<{ apiKey: string; anonKey: string }>(
        `/projects/${project.ref}/keys/rotate`,
        { method: 'POST', body: {} },
      );
      saveProjectKeys(project.ref, keys);
      setJustRotated(keys.apiKey);
      setRotateMsg('Keys rotated — old keys no longer work.');
      onKeysSaved();
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : 'Key rotation failed');
    } finally {
      setRotating(false);
    }
  }

  // Project URL = the API base URL for this project (not a secret).
  const apiBase = API_URL || (typeof window !== 'undefined' ? window.location.origin : '');
  const projectUrl = `${apiBase}/api/v1/${project.ref}`;
  const authBase = `${apiBase}/auth/${project.ref}`;

  const exampleCode = `# Project ref: ${project.ref}
# Project URL (API base): ${projectUrl}

# List rows (project API key)
curl -H "apikey: <PROJECT_API_KEY>" \\
  "${projectUrl}/tables/posts?limit=20"

# Sign up an end-user (no key needed)
curl -X POST -H "Content-Type: application/json" \\
  -d '{"email":"user@example.com","password":"secret"}' \\
  "${authBase}/signup"`;
  const exampleLines = exampleCode.split('\n');

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Kunci API</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Keys are masked by default — reveal one at a time when you need it, and copy it
          straight from here. Keys can be fetched from the server again any time, so they are
          never lost if this browser&apos;s storage is cleared.
        </p>
        <div className="space-y-3">
          <div className="rounded-md border border-zinc-800 px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium text-zinc-100">Project URL</p>
                <p className="mt-0.5 text-xs text-zinc-500">Base URL for this project&apos;s REST API.</p>
              </div>
              <span className="flex items-center gap-1">
                <code className="max-w-full rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">
                  {projectUrl}
                </code>
                <CopyButton text={projectUrl} />
              </span>
            </div>
          </div>
          <div className="rounded-md border border-zinc-800 px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium text-zinc-100">Project ref</p>
                <p className="mt-0.5 text-xs text-zinc-500">Identifies this project in URLs and API paths.</p>
              </div>
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100">{project.ref}</code>
                <CopyButton text={project.ref} />
              </span>
            </div>
          </div>
          {anonKey ? (
            <KeyRow
              label="Anon key"
              hint="Public key for end-user clients (browser / mobile app). Safe to embed in frontend code."
              value={anonKey}
            />
          ) : (
            <p className="text-sm text-amber-300">Anon key not available yet.</p>
          )}
          {apiKey ? (
            <KeyRow
              label="Service key (API key)"
              hint="Full-access key for server-side code only. Shown masked — reveal it only when you need to copy it."
              value={apiKey}
              secret
            />
          ) : (
            <p className="text-sm text-amber-300">Service key not available yet.</p>
          )}
        </div>
        <ErrorBox error={keysError} />
        {keysLoading && (
          <div className="mt-3">
            <Spinner label="Loading keys…" />
          </div>
        )}
        {!apiKey && !anonKey && !keysLoading && keysError && (
          <p className="mt-3 text-xs leading-relaxed text-zinc-500">
            If this project was created elsewhere, paste the keys in Project Settings to save
            them in this browser.
          </p>
        )}
      </Card>

      {justRotated && (
        <Card className="border-amber-800 bg-amber-950/30">
          <h2 className="mb-1 text-sm font-semibold text-amber-300">
            New service key — shown in full only this once
          </h2>
          <p className="mb-3 text-xs leading-relaxed text-amber-200/80">
            Copy it now and store it somewhere safe. Once you leave this page it will only ever
            appear masked here, like the other keys.
          </p>
          <div className="flex flex-wrap items-center gap-1">
            <code className="max-w-full rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">
              {justRotated}
            </code>
            <CopyButton text={justRotated} />
            <Button variant="ghost" onClick={() => setJustRotated(null)}>
              I&apos;ve saved it
            </Button>
          </div>
        </Card>
      )}

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Rotate keys</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Rotation regenerates both keys and the per-project JWT secret, so old end-user tokens
          stop working too. Use it immediately if a key leaks.
        </p>
        {rotateMsg && <p className="mb-3 text-sm text-emerald-300">{rotateMsg}</p>}
        <Button variant="danger" onClick={rotateKeys} disabled={rotating}>
          {rotating ? 'Rotating…' : 'Rotate keys'}
        </Button>
      </Card>

      <Card>
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-zinc-100">Example usage</h2>
          <CopyButton text={exampleCode} label="Copy all" />
        </div>
        <div className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-200">
          {exampleLines.map((line, i) => (
            <div key={i} className="flex">
              <span className="w-6 shrink-0 select-none pr-3 text-right text-zinc-600">{i + 1}</span>
              <span className="whitespace-pre">{highlightBashLine(line)}</span>
            </div>
          ))}
        </div>
        <p className="mt-3 text-xs leading-relaxed text-zinc-500">
          The examples use <code className="font-mono text-zinc-300">&lt;PROJECT_API_KEY&gt;</code>{' '}
          as a placeholder — the real service key is never printed here. Send it as the{' '}
          <code className="font-mono text-zinc-300">apikey</code> header or as{' '}
          <code className="font-mono text-zinc-300">Authorization: Bearer &lt;service key&gt;</code>.
        </p>
      </Card>
    </div>
  );
}
