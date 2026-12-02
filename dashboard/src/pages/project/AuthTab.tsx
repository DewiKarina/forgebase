import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, API_URL } from '../../lib/api';
import { Button, Card, CodeBlock, CodeEditor, ErrorBox, Input, Select, Spinner, labelCls } from '../../components/ui';

interface EndUserRow {
  id: string;
  email: string;
  created_at?: string;
  banned?: boolean;
  metadata?: Record<string, unknown>;
  last_sign_in_at?: string | null;
}

interface EmailTemplate {
  kind: 'confirm' | 'reset' | 'magic';
  subject: string;
  body: string;
  custom: boolean;
  updated_at?: string;
}

interface AuthHook {
  id: string;
  event: string;
  function_slug: string;
  created_at?: string;
}

interface HookDelivery {
  id: string;
  event: string;
  function_slug: string;
  status: string;
  http_status?: number | null;
  created_at?: string;
}

interface OutboxMail {
  id: string;
  to_email: string;
  subject: string;
  body: string;
  kind: string;
  created_at?: string;
}

export default function AuthTab({ ref }: { ref: string }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [userToken, setUserToken] = useState<string | null>(null);
  const [me, setMe] = useState<unknown>(null);
  const [lastResult, setLastResult] = useState<unknown>(null);

  // Console end-user list (paginated).
  const [users, setUsers] = useState<EndUserRow[]>([]);
  const [usersCount, setUsersCount] = useState(0);
  const [usersLoading, setUsersLoading] = useState(true);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null);
  const [banningUserId, setBanningUserId] = useState<string | null>(null);

  // Per-user management (change password + metadata).
  const [manageUser, setManageUser] = useState<EndUserRow | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [metadataText, setMetadataText] = useState('');
  const [manageError, setManageError] = useState<string | null>(null);
  const [manageDone, setManageDone] = useState<string | null>(null);
  const [manageLoading, setManageLoading] = useState(false);

  // Email templates (2.13).
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [editingKind, setEditingKind] = useState<EmailTemplate['kind']>('reset');
  const [tplSubject, setTplSubject] = useState('');
  const [tplBody, setTplBody] = useState('');
  const [tplSaving, setTplSaving] = useState(false);

  // Auth hooks (2.9) + deliveries.
  const [hooks, setHooks] = useState<AuthHook[]>([]);
  const [deliveries, setDeliveries] = useState<HookDelivery[]>([]);
  const [hooksError, setHooksError] = useState<string | null>(null);
  const [hookEvent, setHookEvent] = useState('signup');
  const [hookSlug, setHookSlug] = useState('');

  // Outbox (dev-mode queued mail).
  const [outbox, setOutbox] = useState<OutboxMail[]>([]);
  const [outboxError, setOutboxError] = useState<string | null>(null);

  const loadUsers = useCallback(async () => {
    setUsersLoading(true);
    setUsersError(null);
    try {
      const res = await api<{ data: EndUserRow[]; count: number }>(
        `/auth/${ref}/users?limit=20&offset=0`,
      );
      setUsers(res.data ?? []);
      setUsersCount(res.count ?? 0);
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : 'Failed to load users');
    } finally {
      setUsersLoading(false);
    }
  }, [ref]);

  const loadTemplates = useCallback(async () => {
    setTemplatesError(null);
    try {
      const res = await api<EmailTemplate[]>(`/api/v1/${ref}/email-templates`);
      setTemplates(res);
      const current = res.find((t) => t.kind === editingKind) ?? res[0];
      if (current) {
        setEditingKind(current.kind);
        setTplSubject(current.subject);
        setTplBody(current.body);
      }
    } catch (err) {
      setTemplatesError(err instanceof Error ? err.message : 'Failed to load templates');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref]);

  const loadHooks = useCallback(async () => {
    setHooksError(null);
    try {
      const [h, d] = await Promise.all([
        api<AuthHook[]>(`/api/v1/${ref}/auth-hooks`),
        api<HookDelivery[]>(`/api/v1/${ref}/auth-hook-deliveries?limit=20`),
      ]);
      setHooks(h);
      setDeliveries(d);
    } catch (err) {
      setHooksError(err instanceof Error ? err.message : 'Failed to load auth hooks');
    }
  }, [ref]);

  const loadOutbox = useCallback(async () => {
    setOutboxError(null);
    try {
      setOutbox(await api<OutboxMail[]>(`/api/v1/${ref}/outbox?limit=20`));
    } catch (err) {
      setOutboxError(err instanceof Error ? err.message : 'Failed to load outbox');
    }
  }, [ref]);

  useEffect(() => {
    loadUsers();
    loadTemplates();
    loadHooks();
    loadOutbox();
  }, [loadUsers, loadTemplates, loadHooks, loadOutbox]);

  async function deleteUser(id: string) {
    setDeletingUserId(id);
    setUsersError(null);
    try {
      await api(`/auth/${ref}/users/${id}`, { method: 'DELETE' });
      if (manageUser?.id === id) setManageUser(null);
      await loadUsers();
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : 'Failed to delete user');
    } finally {
      setDeletingUserId(null);
    }
  }

  async function setBanned(user: EndUserRow, banned: boolean) {
    setBanningUserId(user.id);
    setUsersError(null);
    try {
      await api(`/auth/${ref}/users/${user.id}`, { method: 'PATCH', body: { banned } });
      await loadUsers();
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : 'Failed to update user');
    } finally {
      setBanningUserId(null);
    }
  }

  function openManage(user: EndUserRow) {
    setManageUser(user);
    setNewPassword('');
    setMetadataText(JSON.stringify(user.metadata ?? {}, null, 2));
    setManageError(null);
    setManageDone(null);
  }

  async function saveManage(e: FormEvent) {
    e.preventDefault();
    if (!manageUser) return;
    setManageError(null);
    setManageDone(null);
    setManageLoading(true);
    try {
      const body: Record<string, unknown> = {};
      if (newPassword) body.password = newPassword;
      if (metadataText.trim()) {
        try {
          body.metadata = JSON.parse(metadataText);
        } catch {
          throw new Error('Metadata must be valid JSON');
        }
      }
      if (Object.keys(body).length === 0) throw new Error('Enter a new password or metadata to save');
      const updated = await api<EndUserRow>(`/auth/${ref}/users/${manageUser.id}`, {
        method: 'PATCH',
        body,
      });
      setManageDone(`Saved for ${updated.email}.`);
      setNewPassword('');
      await loadUsers();
    } catch (err) {
      setManageError(err instanceof Error ? err.message : 'Failed to update user');
    } finally {
      setManageLoading(false);
    }
  }

  async function submit(e: FormEvent, mode: 'signup' | 'login') {
    e.preventDefault();
    setError(null);
    setLoading(true);
    setMe(null);
    try {
      const res = await api<{ user: unknown; token: string }>(`/auth/${ref}/${mode}`, {
        method: 'POST',
        console: false,
        body: { email, password },
      });
      setUserToken(res.token);
      setLastResult(res.user);
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : `${mode} failed`);
    } finally {
      setLoading(false);
    }
  }

  async function checkMe() {
    if (!userToken) return;
    setError(null);
    setLoading(true);
    try {
      const res = await api<{ user: unknown }>(`/auth/${ref}/me`, { console: false, userToken });
      setMe(res.user ?? res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'GET /me failed');
    } finally {
      setLoading(false);
    }
  }

  function selectTemplate(kind: EmailTemplate['kind']) {
    const tpl = templates.find((t) => t.kind === kind);
    if (!tpl) return;
    setEditingKind(kind);
    setTplSubject(tpl.subject);
    setTplBody(tpl.body);
  }

  async function saveTemplate(e: FormEvent) {
    e.preventDefault();
    setTemplatesError(null);
    setTplSaving(true);
    try {
      await api(`/api/v1/${ref}/email-templates`, {
        method: 'POST',
        body: { kind: editingKind, subject: tplSubject, body: tplBody },
      });
      await loadTemplates();
    } catch (err) {
      setTemplatesError(err instanceof Error ? err.message : 'Failed to save template');
    } finally {
      setTplSaving(false);
    }
  }

  async function resetTemplate() {
    setTemplatesError(null);
    try {
      await api(`/api/v1/${ref}/email-templates/${editingKind}`, { method: 'DELETE' });
      await loadTemplates();
    } catch (err) {
      setTemplatesError(err instanceof Error ? err.message : 'Failed to reset template');
    }
  }

  async function addHook(e: FormEvent) {
    e.preventDefault();
    setHooksError(null);
    try {
      await api(`/api/v1/${ref}/auth-hooks`, {
        method: 'POST',
        body: { event: hookEvent, function_slug: hookSlug.trim() },
      });
      setHookSlug('');
      await loadHooks();
    } catch (err) {
      setHooksError(err instanceof Error ? err.message : 'Failed to add hook');
    }
  }

  async function deleteHook(id: string) {
    setHooksError(null);
    try {
      await api(`/api/v1/${ref}/auth-hooks/${id}`, { method: 'DELETE' });
      await loadHooks();
    } catch (err) {
      setHooksError(err instanceof Error ? err.message : 'Failed to delete hook');
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">End-user auth test</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Creates / signs in an end-user of this project (per-project JWT, signed with the
          project secret). Use it to verify the project's auth flow end to end.
        </p>
        <form className="space-y-3">
          <div>
            <label className={labelCls} htmlFor="auth-email">Email</label>
            <Input id="auth-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="user@example.com" />
          </div>
          <div>
            <label className={labelCls} htmlFor="auth-password">Password</label>
            <Input id="auth-password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" />
          </div>
          <ErrorBox error={error} />
          <div className="flex gap-2">
            <Button type="submit" disabled={loading} onClick={(e) => submit(e, 'signup')}>
              {loading ? 'Please wait…' : 'Sign up user'}
            </Button>
            <Button type="submit" variant="secondary" disabled={loading} onClick={(e) => submit(e, 'login')}>
              Log in user
            </Button>
          </div>
        </form>

        {userToken && (
          <div className="mt-4 space-y-2">
            <p className="text-xs text-emerald-300">End-user JWT received.</p>
            <CodeBlock code={userToken} />
            <Button variant="secondary" onClick={checkMe} disabled={loading}>
              Check GET /auth/{ref}/me
            </Button>
          </div>
        )}
        {me !== null && (
          <div className="mt-4">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">GET /me response</h3>
            <CodeBlock code={JSON.stringify(me, null, 2)} lang="json" />
          </div>
        )}
        {lastResult !== null && me === null && (
          <div className="mt-4">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">User</h3>
            <CodeBlock code={JSON.stringify(lastResult, null, 2)} lang="json" />
          </div>
        )}
        <div className="mt-6 border-t border-zinc-800 pt-4">
          <h3 className="mb-1 text-sm font-semibold text-zinc-100">Password recovery &amp; magic links</h3>
          <p className="text-xs leading-relaxed text-zinc-500">
            <code className="font-mono text-zinc-400">POST /auth/{ref}/recover</code> emails a
            one-hour reset link and <code className="font-mono text-zinc-400">POST /auth/{ref}/magic-link</code> emails
            a one-time sign-in link. Both always answer 200, even for unknown emails. Without an
            SMTP server configured, the mail is queued in the outbox below instead of sent.
          </p>
          <CodeBlock
            code={`# Request a password reset (always 200)
curl -X POST -H "Content-Type: application/json" \\
  -d '{"email":"user@example.com"}' \\
  ${API_URL}/auth/${ref}/recover

# Reset with the token from the email / outbox
curl -X POST -H "Content-Type: application/json" \\
  -d '{"token":"<token>","password":"new-password"}' \\
  ${API_URL}/auth/${ref}/reset-password

# Magic link, then verify the token to a JWT
curl -X POST -H "Content-Type: application/json" \\
  -d '{"email":"user@example.com"}' \\
  ${API_URL}/auth/${ref}/magic-link
curl -X POST -H "Content-Type: application/json" \\
  -d '{"token":"<token>"}' \\
  ${API_URL}/auth/${ref}/magic-link/verify`}
          />
        </div>
        <div className="mt-6 border-t border-zinc-800 pt-4">
          <h3 className="mb-1 text-sm font-semibold text-zinc-100">MFA (TOTP)</h3>
          <p className="text-xs leading-relaxed text-zinc-500">
            Enroll with a user JWT, type the returned secret into an authenticator app, then
            verify a 6-digit code. After that, login answers{' '}
            <code className="font-mono text-zinc-400">{'{mfa_required: true, mfa_token}'}</code>{' '}
            and the code is exchanged at{' '}
            <code className="font-mono text-zinc-400">POST /auth/{ref}/mfa/challenge</code>.
          </p>
          <CodeBlock
            code={`curl -X POST -H "Authorization: Bearer <USER_JWT>" ${API_URL}/auth/${ref}/mfa/enroll
curl -X POST -H "Authorization: Bearer <USER_JWT>" -H "Content-Type: application/json" \\
  -d '{"code":"123456"}' ${API_URL}/auth/${ref}/mfa/verify`}
          />
        </div>
      </Card>

      <div className="space-y-6">
        <Card>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">
              Users <span className="ml-1 text-xs font-normal text-zinc-500">{usersCount} total</span>
            </h2>
            <Button variant="secondary" onClick={loadUsers} disabled={usersLoading}>
              Refresh
            </Button>
          </div>
          <ErrorBox error={usersError} />
          {usersLoading ? (
            <Spinner label="Loading users…" />
          ) : users.length === 0 ? (
            <p className="text-sm text-zinc-400">No end-users yet in this project.</p>
          ) : (
            <ul className="divide-y divide-zinc-800">
              {users.map((u) => (
                <li key={u.id} className="flex items-start justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-sm text-zinc-200">
                      {u.email}
                      {u.banned && (
                        <span className="ml-2 rounded bg-red-900/60 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-red-300">banned</span>
                      )}
                    </p>
                    <p className="text-xs text-zinc-500">
                      created {u.created_at ? new Date(u.created_at).toLocaleString() : u.id}
                    </p>
                    <p className="text-xs text-zinc-500">
                      last sign-in:{' '}
                      {u.last_sign_in_at ? new Date(u.last_sign_in_at).toLocaleString() : 'never'}
                    </p>
                    {u.metadata && Object.keys(u.metadata).length > 0 && (
                      <p className="truncate font-mono text-xs text-zinc-500">
                        {JSON.stringify(u.metadata)}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-col gap-1">
                    <Button variant="secondary" onClick={() => openManage(u)}>
                      Manage
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={banningUserId === u.id}
                      onClick={() => setBanned(u, !u.banned)}
                    >
                      {u.banned ? 'Unban' : 'Ban'}
                    </Button>
                    <Button
                      variant="danger"
                      disabled={deletingUserId === u.id}
                      onClick={() => deleteUser(u.id)}
                    >
                      Delete
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-zinc-500">
            Console list via GET /auth/{ref}/users (paginated, no password hashes). Banned users
            cannot log in (401). Deleting a user removes their account and sessions; their
            existing JWT stops working on the next /me check.
          </p>
        </Card>

        {manageUser && (
          <Card>
            <h2 className="mb-1 text-sm font-semibold text-zinc-100">
              Manage {manageUser.email}
            </h2>
            <form onSubmit={saveManage} className="space-y-3">
              <div>
                <label className={labelCls} htmlFor="manage-password">New password (min 8 chars)</label>
                <Input
                  id="manage-password"
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="leave empty to keep the current password"
                />
              </div>
              <div>
                <label className={labelCls} htmlFor="manage-metadata">Metadata (JSON object, merged)</label>
                <CodeEditor
                  id="manage-metadata"
                  rows={4}
                  lang="json"
                  value={metadataText}
                  onChange={setMetadataText}
                />
              </div>
              <ErrorBox error={manageError} />
              {manageDone && <p className="text-xs text-emerald-300">{manageDone}</p>}
              <div className="flex gap-2">
                <Button type="submit" disabled={manageLoading}>
                  {manageLoading ? 'Saving…' : 'Save changes'}
                </Button>
                <Button variant="secondary" onClick={() => setManageUser(null)}>
                  Close
                </Button>
              </div>
            </form>
          </Card>
        )}

        <Card>
          <h2 className="mb-1 text-sm font-semibold text-zinc-100">Email templates</h2>
          <p className="mb-3 text-xs leading-relaxed text-zinc-500">
            Custom templates for the confirm, reset and magic-link emails. Use{' '}
            <code className="font-mono text-zinc-400">{'{{link}}'}</code> and{' '}
            <code className="font-mono text-zinc-400">{'{{email}}'}</code> placeholders. No custom
            template means the built-in default is used.
          </p>
          <ErrorBox error={templatesError} />
          <div className="mb-3 flex gap-2">
            {templates.map((t) => (
              <Button
                key={t.kind}
                variant={editingKind === t.kind ? 'primary' : 'secondary'}
                onClick={() => selectTemplate(t.kind)}
              >
                {t.kind}
                {t.custom ? ' *' : ''}
              </Button>
            ))}
          </div>
          <form onSubmit={saveTemplate} className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="tpl-subject">Subject</label>
              <Input id="tpl-subject" value={tplSubject} onChange={(e) => setTplSubject(e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="tpl-body">Body</label>
              <CodeEditor id="tpl-body" rows={6} lang="html" value={tplBody} onChange={setTplBody} />
            </div>
            <div className="flex gap-2">
              <Button type="submit" disabled={tplSaving}>
                {tplSaving ? 'Saving…' : 'Save template'}
              </Button>
              <Button variant="secondary" onClick={resetTemplate}>
                Reset to default
              </Button>
            </div>
          </form>
        </Card>

        <Card>
          <h2 className="mb-1 text-sm font-semibold text-zinc-100">Auth hooks</h2>
          <p className="mb-3 text-xs leading-relaxed text-zinc-500">
            Call a deployed edge function when an auth event happens (signup, login or
            password reset). The function receives{' '}
            <code className="font-mono text-zinc-400">{'{event, user: {id, email}, project}'}</code>.
            Every delivery is logged below.
          </p>
          <ErrorBox error={hooksError} />
          <form onSubmit={addHook} className="mb-3 flex gap-2">
            <Select value={hookEvent} onChange={(e) => setHookEvent(e.target.value)} aria-label="Event">
              <option value="signup">signup</option>
              <option value="login">login</option>
              <option value="password_reset">password_reset</option>
            </Select>
            <Input
              value={hookSlug}
              onChange={(e) => setHookSlug(e.target.value)}
              placeholder="function slug"
              required
            />
            <Button type="submit">Add hook</Button>
          </form>
          {hooks.length === 0 ? (
            <p className="text-sm text-zinc-400">No auth hooks yet.</p>
          ) : (
            <ul className="divide-y divide-zinc-800">
              {hooks.map((h) => (
                <li key={h.id} className="flex items-center justify-between gap-3 py-2">
                  <p className="font-mono text-sm text-zinc-200">
                    {h.event} → {h.function_slug}
                  </p>
                  <Button variant="danger" onClick={() => deleteHook(h.id)}>
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {deliveries.length > 0 && (
            <div className="mt-3">
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
                Recent deliveries
              </h3>
              <ul className="space-y-1">
                {deliveries.map((d) => (
                  <li key={d.id} className="font-mono text-xs text-zinc-400">
                    {d.event} → {d.function_slug} — {d.status}
                    {d.http_status != null ? ` (HTTP ${d.http_status})` : ''}{' '}
                    {d.created_at ? new Date(d.created_at).toLocaleString() : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>

        <Card>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Email outbox</h2>
            <Button variant="secondary" onClick={loadOutbox}>
              Refresh
            </Button>
          </div>
          <p className="mb-3 text-xs leading-relaxed text-zinc-500">
            When no SMTP server is configured, auth emails are queued here instead of sent
            (development mode). With SMTP configured this stays empty.
          </p>
          <ErrorBox error={outboxError} />
          {outbox.length === 0 ? (
            <p className="text-sm text-zinc-400">Outbox is empty.</p>
          ) : (
            <ul className="divide-y divide-zinc-800">
              {outbox.map((m) => (
                <li key={m.id} className="py-2">
                  <p className="font-mono text-sm text-zinc-200">
                    {m.kind} → {m.to_email}
                  </p>
                  <p className="text-xs text-zinc-500">{m.subject}</p>
                  <p className="mt-1 whitespace-pre-wrap break-words text-xs text-zinc-400">{m.body}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <h2 className="mb-2 text-sm font-semibold text-zinc-100">API reference</h2>
          <CodeBlock
            code={`# End-user signup (per project)
curl -X POST -H "Content-Type: application/json" \\
  -d '{"email":"user@example.com","password":"secret"}' \\
  ${API_URL}/auth/${ref}/signup

# End-user login
curl -X POST -H "Content-Type: application/json" \\
  -d '{"email":"user@example.com","password":"secret"}' \\
  ${API_URL}/auth/${ref}/login

# Current user (end-user JWT)
curl -H "Authorization: Bearer <USER_JWT>" ${API_URL}/auth/${ref}/me

# Ban / change password / merge metadata (console)
curl -X PATCH -H "Authorization: Bearer <CONSOLE_JWT>" \\
  -H "Content-Type: application/json" \\
  -d '{"banned":true}' ${API_URL}/auth/${ref}/users/<user-id>

# Sessions (user JWT: own; console: ?user_id= for any user)
curl -H "Authorization: Bearer <USER_JWT>" ${API_URL}/auth/${ref}/sessions
curl -X DELETE -H "Authorization: Bearer <USER_JWT>" \\
  ${API_URL}/auth/${ref}/sessions/<session-id>`}
          />
        </Card>
      </div>
    </div>
  );
}
