// Settings — admin account, server health, and environment status.

import { useEffect, useState } from 'react';
import { api, getAdminEmail, API_URL } from '../lib/api';
import { Card, ErrorBox, Spinner } from '../components/ui';

const GITHUB_REPO = 'https://github.com/sakurabeatmedia-gif/forgebase';

export default function Settings() {
  const email = getAdminEmail();
  const [health, setHealth] = useState<{ ok: boolean; service: string; version: string } | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [googleConfigured, setGoogleConfigured] = useState<boolean | null>(null);

  useEffect(() => {
    api<{ ok: boolean; service: string; version: string }>('/health', { admin: false })
      .then(setHealth)
      .catch((err: unknown) => setHealthError(err instanceof Error ? err.message : 'Health check failed'));
    // GET /auth/admin/google/url returns 501 when Google OAuth is not
    // configured on the server. A 200 means it is configured; the URL
    // itself is only used by the login page, never opened here.
    api<{ url: string }>('/auth/admin/google/url', { admin: false })
      .then(() => setGoogleConfigured(true))
      .catch((err: unknown) => {
        const status = (err as { status?: number }).status;
        setGoogleConfigured(status === 501 ? false : null);
      });
  }, []);

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Admin account</h2>
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Email</span>
            <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">{email ?? '—'}</code>
          </div>
          <p className="text-xs leading-relaxed text-zinc-500">
            Signed in with the admin JWT (15 minute access token, rotating 7 day refresh token).
            Sign out from the sidebar.
          </p>
        </div>
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Server health</h2>
        <ErrorBox error={healthError} />
        {!health && !healthError ? (
          <Spinner label="Checking /health…" />
        ) : health ? (
          <div className="space-y-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-400">Status</span>
              <span className="rounded-full bg-emerald-950 px-2 py-0.5 text-xs text-emerald-300">
                {health.ok ? 'Online' : 'Unhealthy'}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-400">Service</span>
              <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">{health.service}</code>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-400">Version</span>
              <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">{health.version}</code>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-zinc-400">API base URL</span>
              <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">{API_URL || '(same origin)'}</code>
            </div>
          </div>
        ) : null}
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Environment</h2>
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Google OAuth (admin sign-in)</span>
            {googleConfigured === null ? (
              <span className="text-xs text-zinc-500">Unknown</span>
            ) : googleConfigured ? (
              <span className="rounded-full bg-emerald-950 px-2 py-0.5 text-xs text-emerald-300">Configured</span>
            ) : (
              <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
                Not configured — set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Rate limits (defaults)</span>
            <span className="text-xs text-zinc-300">100 req/min on auth routes · 300 req/min global</span>
          </div>
          <p className="text-xs leading-relaxed text-zinc-500">
            Limits are configurable with the RATE_LIMIT_AUTH and RATE_LIMIT_GLOBAL environment
            variables. Storage files live on the server disk (STORAGE_DIR); on free hosting
            tiers that disk is ephemeral — attach a volume for permanent file storage.
          </p>
        </div>
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Documentation</h2>
        <ul className="space-y-2 text-sm">
          <li>
            <a className="text-emerald-300 hover:underline" href={`${GITHUB_REPO}/blob/main/README.md`} target="_blank" rel="noreferrer">
              README — quick start and deployment
            </a>
          </li>
          <li>
            <a className="text-emerald-300 hover:underline" href={`${GITHUB_REPO}/blob/main/SPEC.md`} target="_blank" rel="noreferrer">
              SPEC — full API contract
            </a>
          </li>
          <li>
            <a className="text-emerald-300 hover:underline" href={`${GITHUB_REPO}/blob/main/docs/ARCHITECTURE.md`} target="_blank" rel="noreferrer">
              Architecture
            </a>
          </li>
          <li>
            <a className="text-emerald-300 hover:underline" href={`${GITHUB_REPO}/blob/main/docs/TESTING.md`} target="_blank" rel="noreferrer">
              Testing (E2E suite)
            </a>
          </li>
          <li>
            <a className="text-emerald-300 hover:underline" href={`${GITHUB_REPO}/blob/main/TRANSFER.md`} target="_blank" rel="noreferrer">
              Ownership transfer terms
            </a>
          </li>
        </ul>
      </Card>
    </div>
  );
}
