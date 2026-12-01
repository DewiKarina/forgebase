import { useState, type FormEvent } from 'react';
import { api, API_URL } from '../../lib/api';
import { Button, Card, CodeBlock, ErrorBox, Input, labelCls } from '../../components/ui';

// SPEC v0.1 defines NO admin endpoint to list end-users of a project
// (no GET /auth/:ref/users). So this tab provides the flows the SPEC does
// define: end-user signup / login / me, as a live test harness.

export default function AuthTab({ ref }: { ref: string }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [userToken, setUserToken] = useState<string | null>(null);
  const [me, setMe] = useState<unknown>(null);
  const [lastResult, setLastResult] = useState<unknown>(null);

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
          <h2 className="mb-2 text-sm font-semibold text-zinc-100">Users list</h2>
          <p className="text-sm leading-relaxed text-zinc-400">
            SPEC v0.1 has <strong className="text-zinc-200">no admin endpoint to list end-users</strong>{' '}
            of a project (there is no <code className="font-mono text-xs">GET /auth/:ref/users</code> in
            the contract). This tab therefore cannot show a user table yet. If the backend adds such
            an endpoint, this tab is where the list belongs.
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
