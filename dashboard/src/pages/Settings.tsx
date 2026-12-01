// Settings — your account, server health, and environment status.

import { useEffect, useState } from 'react';
import { api, getConsoleEmail, API_URL, type ManagementToken, type ManagementTokenCreated, type InstanceInfo } from '../lib/api';
import { Button, Card, CodeBlock, CopyButton, ErrorBox, Input, Spinner, labelCls } from '../components/ui';

const GITHUB_REPO = 'https://github.com/sakurabeatmedia-gif/forgebase';

export default function Settings() {
  const email = getConsoleEmail();
  const [health, setHealth] = useState<{ ok: boolean; service: string; version: string } | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [instance, setInstance] = useState<InstanceInfo | null>(null);
  const [googleConfigured, setGoogleConfigured] = useState<boolean | null>(null);

  // Management API tokens (6.13): personal access tokens (fbm_…) for
  // programmatic access without a session JWT. A token is shown
  // once at creation and never again.
  const [tokens, setTokens] = useState<ManagementToken[]>([]);
  const [tokensLoading, setTokensLoading] = useState(true);
  const [tokensError, setTokensError] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState('');
  const [creatingToken, setCreatingToken] = useState(false);
  const [newToken, setNewToken] = useState<ManagementTokenCreated | null>(null);

  async function loadTokens() {
    setTokensLoading(true);
    setTokensError(null);
    try {
      setTokens(await api<ManagementToken[]>('/api/v1/management-tokens'));
    } catch (err) {
      setTokensError(err instanceof Error ? err.message : 'Failed to load API tokens');
    } finally {
      setTokensLoading(false);
    }
  }

  useEffect(() => {
    loadTokens();
  }, []);

  async function createToken() {
    if (!tokenName.trim()) return;
    setCreatingToken(true);
    setTokensError(null);
    setNewToken(null);
    try {
      const created = await api<ManagementTokenCreated>('/api/v1/management-tokens', {
        method: 'POST',
        body: { name: tokenName.trim() },
      });
      setNewToken(created);
      setTokenName('');
      await loadTokens();
    } catch (err) {
      setTokensError(err instanceof Error ? err.message : 'Failed to create token');
    } finally {
      setCreatingToken(false);
    }
  }

  async function revokeToken(id: string) {
    if (!window.confirm('Revoke this token? It will stop working immediately.')) return;
    try {
      await api(`/api/v1/management-tokens/${id}`, { method: 'DELETE' });
      await loadTokens();
    } catch (err) {
      setTokensError(err instanceof Error ? err.message : 'Failed to revoke token');
    }
  }

  useEffect(() => {
    api<{ ok: boolean; service: string; version: string }>('/health', { console: false })
      .then(setHealth)
      .catch((err: unknown) => setHealthError(err instanceof Error ? err.message : 'Health check failed'));
    // 6.2 / 6.4: the instance's custom domain and HTTPS enforcement.
    api<InstanceInfo>('/api/v1/instance')
      .then(setInstance)
      .catch(() => setInstance(null));
    // GET /auth/google/url returns 501 when Google OAuth is not
    // configured on the server. A 200 means it is configured; the URL
    // itself is only used by the login page, never opened here.
    api<{ url: string }>('/auth/google/url', { console: false })
      .then(() => setGoogleConfigured(true))
      .catch((err: unknown) => {
        const status = (err as { status?: number }).status;
        setGoogleConfigured(status === 501 ? false : null);
      });
  }, []);

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Your account</h2>
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Email</span>
            <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">{email ?? '—'}</code>
          </div>
          <p className="text-xs leading-relaxed text-zinc-500">
            Signed in with the console JWT (15 minute access token, rotating 7 day refresh token).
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
            {instance && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-zinc-400">Custom domain (DOMAIN)</span>
                  <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">
                    {instance.domain ?? 'not set — set DOMAIN and point DNS at this server'}
                  </code>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-zinc-400">Force HTTPS (FORCE_HTTPS)</span>
                  <span className="text-zinc-100">{instance.force_https ? 'on — plain HTTP redirects to https + HSTS' : 'off'}</span>
                </div>
              </>
            )}
          </div>
        ) : null}
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Environment</h2>
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Google OAuth (console sign-in)</span>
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
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Management API tokens</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Personal access tokens (<code className="font-mono">fbm_…</code>) for the Management
          API (<code className="font-mono">/api/v1/management/projects</code>) — programmatic
          access without a session JWT. Send one as{' '}
          <code className="font-mono">Authorization: Bearer &lt;token&gt;</code>. A token is
          shown once at creation and never again; only its hash is stored.
        </p>
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <div>
            <label className={labelCls} htmlFor="token-name">Token name</label>
            <Input id="token-name" value={tokenName} onChange={(e) => setTokenName(e.target.value)} placeholder="CI deploy token" />
          </div>
          <Button onClick={createToken} disabled={creatingToken || !tokenName.trim()}>
            {creatingToken ? 'Creating…' : 'Create token'}
          </Button>
        </div>
        <ErrorBox error={tokensError} />
        {newToken && (
          <div className="mb-3 rounded-md border border-amber-900 bg-amber-950/50 px-3 py-2 text-sm">
            <p className="font-medium text-amber-300">
              Copy this token now — it will never be shown again.
            </p>
            <span className="mt-2 flex items-center gap-1">
              <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">{newToken.token}</code>
              <CopyButton text={newToken.token} />
            </span>
          </div>
        )}
        {tokensLoading ? (
          <Spinner label="Loading tokens…" />
        ) : tokens.length === 0 ? (
          <p className="text-sm text-zinc-400">No Management API tokens yet.</p>
        ) : (
          <ul className="space-y-2">
            {tokens.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                <span>
                  <span className="text-zinc-100">{t.name}</span>{' '}
                  <code className="font-mono text-xs text-zinc-500">{t.token_prefix}…</code>
                  <span className="ml-2 text-xs text-zinc-500">
                    created {t.created_at ? new Date(t.created_at).toLocaleString() : '—'}
                    {t.last_used_at ? ` · last used ${new Date(t.last_used_at).toLocaleString()}` : ' · never used'}
                    {t.revoked_at ? ` · revoked ${new Date(t.revoked_at).toLocaleString()}` : ''}
                  </span>
                </span>
                {!t.revoked_at && (
                  <Button variant="danger" onClick={() => revokeToken(t.id)}>
                    Revoke
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">MCP server</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          ForgeBase is an MCP server for AI tools, over Streamable HTTP (JSON-RPC 2.0,
          protocol version 2024-11-05). Connect your MCP client to the endpoint below
          with your console JWT or a Management API token from the card above as{' '}
          <code className="font-mono">Authorization: Bearer &lt;token&gt;</code>.
          Tools: <code className="font-mono">list_projects</code>,{' '}
          <code className="font-mono">create_project</code>,{' '}
          <code className="font-mono">list_tables</code>,{' '}
          <code className="font-mono">run_sql</code>,{' '}
          <code className="font-mono">invoke_function</code>,{' '}
          <code className="font-mono">list_users</code> — each one runs the real backend
          operation. SSE streaming notifications are not supported (GET on the endpoint
          answers 405).
        </p>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="text-zinc-400">MCP endpoint</span>
          <span className="flex items-center gap-1">
            <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">
              {(API_URL || window.location.origin) + (instance?.mcp_endpoint ?? '/mcp')}
            </code>
            <CopyButton text={(API_URL || window.location.origin) + (instance?.mcp_endpoint ?? '/mcp')} />
          </span>
        </div>
        <CodeBlock
          lang="json"
          code={JSON.stringify(
            {
              mcpServers: {
                forgebase: {
                  url: (API_URL || window.location.origin) + (instance?.mcp_endpoint ?? '/mcp'),
                  headers: { Authorization: 'Bearer <console JWT or fbm_ token>' },
                },
              },
            },
            null,
            2,
          )}
        />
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
