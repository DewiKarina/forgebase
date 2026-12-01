import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, API_URL } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Input, Spinner, labelCls } from '../../components/ui';

interface EndUserRow {
  id: string;
  email: string;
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

  // Admin end-user list (paginated).
  const [users, setUsers] = useState<EndUserRow[]>([]);
  const [usersCount, setUsersCount] = useState(0);
  const [usersLoading, setUsersLoading] = useState(true);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null);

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

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  async function deleteUser(id: string) {
    setDeletingUserId(id);
    setUsersError(null);
    try {
      await api(`/auth/${ref}/users/${id}`, { method: 'DELETE' });
      await loadUsers();
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : 'Failed to delete user');
    } finally {
      setDeletingUserId(null);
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
        admin: false,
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
      const res = await api<{ user: unknown }>(`/auth/${ref}/me`, { admin: false, userToken });
      setMe(res.user ?? res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'GET /me failed');
    } finally {
      setLoading(false);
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
                <li key={u.id} className="flex items-center justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-sm text-zinc-200">{u.email}</p>
                    <p className="text-xs text-zinc-500">
                      {u.created_at ? new Date(u.created_at).toLocaleString() : u.id}
                    </p>
                  </div>
                  <Button
                    variant="danger"
                    disabled={deletingUserId === u.id}
                    onClick={() => deleteUser(u.id)}
                  >
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-zinc-500">
            Admin list via GET /auth/{ref}/users (paginated, no password hashes). Deleting a user
            removes their account; their existing JWT stops working on the next /me check.
          </p>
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
curl -H "Authorization: Bearer <USER_JWT>" ${API_URL}/auth/${ref}/me`}
          />
        </Card>
      </div>
    </div>
  );
}
