// Project Settings — key management, log drains, and the danger zone (delete project).

import { useCallback, useEffect, useState } from 'react';
import {
  api,
  saveProjectKeys,
  type IpAllowlistEntry,
  type LogDrain,
  type LogDrainDelivery,
  type ProjectSettings,
  type StoredProjectKeys,
} from '../../lib/api';
import { navigate } from '../../lib/router';
import { Button, Card, CodeBlock, CopyButton, ErrorBox, Input, Spinner, labelCls } from '../../components/ui';
import type { ProjectPageProps } from './ProjectLayout';

export default function ProjectSettings({ project, apiKey, anonKey, onKeysSaved }: ProjectPageProps) {
  const [pasteKey, setPasteKey] = useState('');
  const [pasteAnon, setPasteAnon] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // 8.7 Per-project settings (GET/PUT /api/v1/:ref/settings). Every
  // field below is enforced by the server: allow_signup + password
  // minimum length in the end-user signup endpoint, max upload size on
  // the single-file upload route, default bucket visibility on bucket
  // creation when no explicit `public` flag is sent.
  const [settings, setSettings] = useState<ProjectSettings | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsMsg, setSettingsMsg] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);

  const loadSettings = useCallback(async () => {
    setSettingsLoading(true);
    setSettingsError(null);
    try {
      setSettings(await api<ProjectSettings>(`/api/v1/${project.ref}/settings`));
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : 'Failed to load settings');
    } finally {
      setSettingsLoading(false);
    }
  }, [project.ref]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  async function saveSettings() {
    if (!settings) return;
    setSavingSettings(true);
    setSettingsError(null);
    setSettingsMsg('');
    try {
      // The Google client secret is write-only: only send it when the
      // user typed a new one, otherwise leave the stored value alone
      // (the GET response masks it as null, which must not be echoed).
      const body: Record<string, unknown> = { ...settings };
      if (googleSecret.trim()) body.google_client_secret = googleSecret.trim();
      else delete body.google_client_secret;
      const saved = await api<ProjectSettings>(`/api/v1/${project.ref}/settings`, {
        method: 'PUT',
        body,
      });
      setSettings(saved);
      setGoogleSecret('');
      setSettingsMsg('Settings saved — they are enforced immediately.');
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSavingSettings(false);
    }
  }

  // Google sign-in for end users (per-project OAuth client). The exact
  // callback URI to register in Google Cloud Console comes from
  // GET /auth/:ref/google/url, so the dashboard never guesses it.
  const [googleSecret, setGoogleSecret] = useState('');
  const [callbackUri, setCallbackUri] = useState<string | null>(null);

  useEffect(() => {
    if (!settings?.google_oauth_enabled || !settings.google_client_id) {
      setCallbackUri(null);
      return;
    }
    let cancelled = false;
    api<{ url: string; redirect_uri: string }>(`/auth/${project.ref}/google/url`)
      .then((res) => {
        if (!cancelled) setCallbackUri(res.redirect_uri);
      })
      .catch(() => {
        if (!cancelled) setCallbackUri(null);
      });
    return () => {
      cancelled = true;
    };
  }, [settings?.google_oauth_enabled, settings?.google_client_id, project.ref]);

  // IP allowlist (6.3): per-project list of allowed client IPs / CIDRs.
  // Empty list = no restriction. Enforced on the project API routes and
  // the dashboard API routes; the allowlist endpoints themselves are
  // exempt so a bad entry can always be removed.
  const [allowlist, setAllowlist] = useState<IpAllowlistEntry[]>([]);
  const [allowlistLoading, setAllowlistLoading] = useState(true);
  const [allowlistError, setAllowlistError] = useState<string | null>(null);
  const [allowlistCidr, setAllowlistCidr] = useState('');
  const [addingAllowlist, setAddingAllowlist] = useState(false);
  const [allowlistMsg, setAllowlistMsg] = useState('');

  const loadAllowlist = useCallback(async () => {
    setAllowlistLoading(true);
    setAllowlistError(null);
    try {
      setAllowlist(await api<IpAllowlistEntry[]>(`/api/v1/${project.ref}/ip-allowlist`));
    } catch (err) {
      setAllowlistError(err instanceof Error ? err.message : 'Failed to load IP allowlist');
    } finally {
      setAllowlistLoading(false);
    }
  }, [project.ref]);

  useEffect(() => {
    loadAllowlist();
  }, [loadAllowlist]);

  async function addAllowlistEntry() {
    if (!allowlistCidr.trim()) return;
    setAddingAllowlist(true);
    setAllowlistMsg('');
    setAllowlistError(null);
    try {
      await api(`/api/v1/${project.ref}/ip-allowlist`, {
        method: 'POST',
        body: { cidr: allowlistCidr.trim() },
      });
      setAllowlistCidr('');
      setAllowlistMsg('Entry added — requests from other IPs are now rejected with 403.');
      await loadAllowlist();
    } catch (err) {
      setAllowlistError(err instanceof Error ? err.message : 'Failed to add allowlist entry');
    } finally {
      setAddingAllowlist(false);
    }
  }

  async function deleteAllowlistEntry(id: string, cidr: string) {
    if (!window.confirm(`Remove ${cidr} from the IP allowlist?`)) return;
    try {
      await api(`/api/v1/${project.ref}/ip-allowlist/${id}`, { method: 'DELETE' });
      await loadAllowlist();
    } catch (err) {
      setAllowlistError(err instanceof Error ? err.message : 'Failed to remove allowlist entry');
    }
  }

  // Log drains (6.8): audit entries POSTed as JSON batches to an
  // console-configured HTTP endpoint. The secret header value is stored
  // server-side and never returned by the API.
  const [drains, setDrains] = useState<LogDrain[]>([]);
  const [drainsLoading, setDrainsLoading] = useState(true);
  const [drainsError, setDrainsError] = useState<string | null>(null);
  const [drainUrl, setDrainUrl] = useState('');
  const [drainHeaderName, setDrainHeaderName] = useState('');
  const [drainHeaderValue, setDrainHeaderValue] = useState('');
  const [creatingDrain, setCreatingDrain] = useState(false);
  const [drainMsg, setDrainMsg] = useState('');
  const [testResult, setTestResult] = useState<unknown>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [selectedDrain, setSelectedDrain] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<LogDrainDelivery[]>([]);

  const loadDrains = useCallback(async () => {
    setDrainsLoading(true);
    setDrainsError(null);
    try {
      setDrains(await api<LogDrain[]>(`/api/v1/${project.ref}/log-drains`));
    } catch (err) {
      setDrainsError(err instanceof Error ? err.message : 'Failed to load log drains');
    } finally {
      setDrainsLoading(false);
    }
  }, [project.ref]);

  useEffect(() => {
    loadDrains();
  }, [loadDrains]);

  useEffect(() => {
    if (!selectedDrain) return;
    api<LogDrainDelivery[]>(`/api/v1/${project.ref}/log-drains/${selectedDrain}/deliveries`)
      .then(setDeliveries)
      .catch(() => setDeliveries([]));
  }, [selectedDrain, project.ref]);

  async function createDrain() {
    if (!drainUrl.trim()) return;
    setCreatingDrain(true);
    setDrainMsg('');
    setDrainsError(null);
    try {
      await api(`/api/v1/${project.ref}/log-drains`, {
        method: 'POST',
        body: {
          url: drainUrl.trim(),
          secret_header_name: drainHeaderName.trim() || undefined,
          secret_header_value: drainHeaderValue || undefined,
        },
      });
      setDrainUrl('');
      setDrainHeaderName('');
      setDrainHeaderValue('');
      setDrainMsg('Log drain created — new audit entries will be forwarded to it.');
      await loadDrains();
    } catch (err) {
      setDrainsError(err instanceof Error ? err.message : 'Failed to create log drain');
    } finally {
      setCreatingDrain(false);
    }
  }

  async function testDrain(id: string) {
    setTestingId(id);
    setTestResult(null);
    try {
      const res = await api(`/api/v1/${project.ref}/log-drains/${id}/test`, { method: 'POST' });
      setTestResult(res);
    } catch (err) {
      setTestResult({ error: err instanceof Error ? err.message : 'Test failed' });
    } finally {
      setTestingId(null);
    }
  }

  async function deleteDrain(id: string) {
    if (!window.confirm('Delete this log drain? Audit entries will no longer be forwarded to it.')) return;
    try {
      await api(`/api/v1/${project.ref}/log-drains/${id}`, { method: 'DELETE' });
      if (selectedDrain === id) setSelectedDrain(null);
      await loadDrains();
    } catch (err) {
      setDrainsError(err instanceof Error ? err.message : 'Failed to delete log drain');
    }
  }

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

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">IP allowlist</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Restrict this project&apos;s API and dashboard routes to specific client IPs or CIDR
          ranges (for example <code className="font-mono">203.0.113.0/24</code>). An empty list
          means no restriction. The client IP is the leftmost{' '}
          <code className="font-mono">X-Forwarded-For</code> address when ForgeBase runs behind
          a reverse proxy, otherwise the connection&apos;s remote address — only run behind a
          proxy you control. These management endpoints are exempt from enforcement, so a bad
          entry can always be removed.
        </p>
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <div>
            <label className={labelCls} htmlFor="allowlist-cidr">IP address or CIDR</label>
            <Input id="allowlist-cidr" value={allowlistCidr} onChange={(e) => setAllowlistCidr(e.target.value)} placeholder="203.0.113.0/24" />
          </div>
          <Button variant="secondary" onClick={addAllowlistEntry} disabled={addingAllowlist || !allowlistCidr.trim()}>
            {addingAllowlist ? 'Adding…' : 'Add entry'}
          </Button>
        </div>
        <ErrorBox error={allowlistError} />
        {allowlistMsg && <p className="mb-3 text-sm text-emerald-300">{allowlistMsg}</p>}
        {allowlistLoading ? (
          <Spinner label="Loading IP allowlist…" />
        ) : allowlist.length === 0 ? (
          <p className="text-sm text-zinc-400">No restriction — any IP can reach this project&apos;s API.</p>
        ) : (
          <ul className="space-y-2">
            {allowlist.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                <code className="font-mono text-xs text-zinc-100">{entry.cidr}</code>
                <Button variant="danger" onClick={() => deleteAllowlistEntry(entry.id, entry.cidr)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Auth settings</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Enforced by the server on the end-user signup endpoint (
          <code className="font-mono">POST /auth/{project.ref}/signup</code>). Turning
          signups off answers 403; the password minimum applies to new signups.
        </p>
        <ErrorBox error={settingsError} />
        {settingsMsg && <p className="mb-3 text-sm text-emerald-300">{settingsMsg}</p>}
        {settingsLoading ? (
          <Spinner label="Loading settings…" />
        ) : settings ? (
          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm text-zinc-300">
              <input
                type="checkbox"
                checked={settings.allow_signup}
                onChange={(e) => setSettings({ ...settings, allow_signup: e.target.checked })}
              />
              Allow end-user signups
            </label>
            <div>
              <label className={labelCls} htmlFor="settings-min-pw">Minimum password length (8–128)</label>
              <Input
                id="settings-min-pw"
                type="number"
                min={8}
                max={128}
                value={settings.password_min_length}
                onChange={(e) =>
                  setSettings({ ...settings, password_min_length: Number(e.target.value) || 8 })
                }
                className="w-32"
              />
            </div>
            <Button variant="secondary" onClick={saveSettings} disabled={savingSettings}>
              {savingSettings ? 'Saving…' : 'Save auth settings'}
            </Button>
          </div>
        ) : null}
      </Card>

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Google sign-in (end users)</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Let end users sign in with Google using this project&apos;s own OAuth client (
          <code className="font-mono">GET /auth/{project.ref}/google/url</code> and{' '}
          <code className="font-mono">/auth/{project.ref}/google/callback</code>). Google users are
          created in this project&apos;s user list with their Google account linked, and get a
          normal end-user JWT. This is separate from the console&apos;s own Google sign-in.
        </p>
        <ErrorBox error={settingsError} />
        {settingsMsg && <p className="mb-3 text-sm text-emerald-300">{settingsMsg}</p>}
        {settingsLoading ? (
          <Spinner label="Loading settings…" />
        ) : settings ? (
          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm text-zinc-300">
              <input
                type="checkbox"
                checked={settings.google_oauth_enabled}
                onChange={(e) => setSettings({ ...settings, google_oauth_enabled: e.target.checked })}
              />
              Enable Google sign-in for end users
            </label>
            <div>
              <label className={labelCls} htmlFor="settings-google-client-id">Google OAuth client ID</label>
              <Input
                id="settings-google-client-id"
                value={settings.google_client_id ?? ''}
                onChange={(e) =>
                  setSettings({ ...settings, google_client_id: e.target.value || null })
                }
                placeholder="123456789012-abcdefgh.apps.googleusercontent.com"
                className="w-full"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="settings-google-client-secret">Google OAuth client secret</label>
              <Input
                id="settings-google-client-secret"
                type="password"
                value={googleSecret}
                onChange={(e) => setGoogleSecret(e.target.value)}
                placeholder={
                  settings.google_client_secret_set
                    ? 'Secret saved — leave empty to keep it'
                    : 'Paste the client secret from Google Cloud Console'
                }
                className="w-full"
              />
              {settings.google_client_secret_set && (
                <p className="mt-1 text-xs text-zinc-500">A client secret is stored (never shown again).</p>
              )}
            </div>
            <div>
              <label className={labelCls} htmlFor="settings-google-redirect-uri">Callback URL override (optional)</label>
              <Input
                id="settings-google-redirect-uri"
                value={settings.google_redirect_uri ?? ''}
                onChange={(e) =>
                  setSettings({ ...settings, google_redirect_uri: e.target.value || null })
                }
                placeholder="Empty = default callback URL below"
                className="w-full"
              />
            </div>
            {callbackUri && (
              <div>
                <span className="text-xs text-zinc-500">Callback URL — register exactly this in Google Cloud Console:</span>
                <div className="mt-1 flex items-center gap-1">
                  <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">{callbackUri}</code>
                  <CopyButton text={callbackUri} />
                </div>
              </div>
            )}
            <Button variant="secondary" onClick={saveSettings} disabled={savingSettings}>
              {savingSettings ? 'Saving…' : 'Save Google sign-in settings'}
            </Button>
          </div>
        ) : null}
      </Card>

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Storage settings</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Enforced by the server. The max upload size rejects an oversized single-file
          upload (400) before any bytes are stored; it does not cover resumable
          uploads. The default bucket visibility applies when a bucket is created
          without an explicit <code className="font-mono">public</code> flag.
        </p>
        <ErrorBox error={settingsError} />
        {settingsLoading ? (
          <Spinner label="Loading settings…" />
        ) : settings ? (
          <div className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="settings-max-upload">Max upload size (bytes, empty = no limit)</label>
              <Input
                id="settings-max-upload"
                type="number"
                min={1}
                value={settings.max_upload_bytes ?? ''}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    max_upload_bytes: e.target.value === '' ? null : Number(e.target.value),
                  })
                }
                placeholder="e.g. 5242880 for 5 MB"
                className="w-64"
              />
            </div>
            <label className="flex items-center gap-2 text-sm text-zinc-300">
              <input
                type="checkbox"
                checked={settings.default_bucket_public}
                onChange={(e) => setSettings({ ...settings, default_bucket_public: e.target.checked })}
              />
              New buckets are public by default
            </label>
            <Button variant="secondary" onClick={saveSettings} disabled={savingSettings}>
              {savingSettings ? 'Saving…' : 'Save storage settings'}
            </Button>
          </div>
        ) : null}
      </Card>

      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Log drains</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Every audit entry for this project is POSTed as a JSON batch to each drain URL,
          with an optional secret header. Deliveries are fire-and-forget and never fail
          the original console action. Drain URLs are console-configured, so they may point
          at a private target on purpose (for example a local receiver during
          development) — the same policy as webhook URLs. The secret header value is
          stored server-side and never shown again after creation.
        </p>
        <div className="space-y-3">
          <div>
            <label className={labelCls} htmlFor="drain-url">URL</label>
            <Input id="drain-url" value={drainUrl} onChange={(e) => setDrainUrl(e.target.value)} placeholder="https://example.com/audit-log" className="w-full" />
          </div>
          <div className="flex flex-wrap gap-3">
            <div>
              <label className={labelCls} htmlFor="drain-header-name">Secret header name (optional)</label>
              <Input id="drain-header-name" value={drainHeaderName} onChange={(e) => setDrainHeaderName(e.target.value)} placeholder="X-Drain-Secret" />
            </div>
            <div>
              <label className={labelCls} htmlFor="drain-header-value">Secret header value (optional)</label>
              <Input id="drain-header-value" value={drainHeaderValue} onChange={(e) => setDrainHeaderValue(e.target.value)} placeholder="a random secret" />
            </div>
          </div>
          <ErrorBox error={drainsError} />
          {drainMsg && <p className="text-sm text-emerald-300">{drainMsg}</p>}
          <Button variant="secondary" onClick={createDrain} disabled={creatingDrain || !drainUrl.trim()}>
            {creatingDrain ? 'Creating…' : 'Add log drain'}
          </Button>
        </div>
        <div className="mt-4">
          {drainsLoading ? (
            <Spinner label="Loading log drains…" />
          ) : drains.length === 0 ? (
            <p className="text-sm text-zinc-400">No log drains configured for this project.</p>
          ) : (
            <ul className="space-y-2">
              {drains.map((d) => (
                <li key={d.id} className="rounded-md border border-zinc-800 px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-xs text-zinc-200 break-all">
                      {d.url}
                      {d.has_secret_header && ` · header ${d.secret_header_name ?? ''} set`}
                    </span>
                    <span className="flex gap-2">
                      <Button variant="secondary" disabled={testingId === d.id} onClick={() => testDrain(d.id)}>
                        {testingId === d.id ? 'Testing…' : 'Test send'}
                      </Button>
                      <Button variant="secondary" onClick={() => setSelectedDrain(selectedDrain === d.id ? null : d.id)}>
                        {selectedDrain === d.id ? 'Hide log' : 'Delivery log'}
                      </Button>
                      <Button variant="danger" onClick={() => deleteDrain(d.id)}>Delete</Button>
                    </span>
                  </div>
                  {selectedDrain === d.id && (
                    <ul className="mt-2 space-y-1">
                      {deliveries.length === 0 ? (
                        <li className="text-xs text-zinc-400">No deliveries recorded yet.</li>
                      ) : (
                        deliveries.map((del) => (
                          <li key={del.id} className="font-mono text-xs text-zinc-300">
                            {del.event} · HTTP {del.http_status ?? '—'}
                            {del.error ? ` · ${del.error}` : ''} · {new Date(del.created_at).toLocaleString()}
                          </li>
                        ))
                      )}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
          {testResult !== null && (
            <div className="mt-3">
              <p className="mb-1 text-xs text-zinc-500">Last test-send result:</p>
              <CodeBlock code={JSON.stringify(testResult, null, 2)} lang="json" />
            </div>
          )}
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
