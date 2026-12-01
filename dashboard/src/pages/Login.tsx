import { useState, type FormEvent } from 'react';
import { api, setAdminSession, type AdminAuthResponse, API_URL } from '../lib/api';
import { Button, Card, ErrorBox, Input, labelCls } from '../components/ui';

export default function Login({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const path = mode === 'login' ? '/auth/admin/login' : '/auth/admin/signup';
      const res = await api<AdminAuthResponse>(path, {
        method: 'POST',
        admin: false,
        body: { email, password },
      });
      setAdminSession(res.token, res.refreshToken, res.user?.email ?? email);
      onLoggedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-md">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-emerald-600 text-xl font-bold text-white">
            F
          </div>
          <h1 className="text-2xl font-semibold text-zinc-50">ForgeBase</h1>
          <p className="mt-1 text-sm text-zinc-400">Self-hosted Backend-as-a-Service — admin console</p>
          <p className="mt-1 text-xs text-zinc-500">
            API: <span className="font-mono">{API_URL}</span>
          </p>
        </div>

        <Card>
          <div className="mb-4 flex rounded-md border border-zinc-800 bg-zinc-950 p-1">
            <button
              type="button"
              onClick={() => setMode('login')}
              className={`flex-1 rounded px-3 py-1.5 text-sm font-medium ${
                mode === 'login' ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Log in
            </button>
            <button
              type="button"
              onClick={() => setMode('signup')}
              className={`flex-1 rounded px-3 py-1.5 text-sm font-medium ${
                mode === 'signup' ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Sign up
            </button>
          </div>

          <form onSubmit={submit} className="space-y-4">
            <div>
              <label className={labelCls} htmlFor="email">
                Email
              </label>
              <Input
                id="email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@example.com"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="password">
                Password
              </label>
              <Input
                id="password"
                type="password"
                required
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
              />
            </div>
            <ErrorBox error={error} />
            <Button type="submit" variant="primary" className="w-full" disabled={loading}>
              {loading ? 'Please wait…' : mode === 'login' ? 'Log in' : 'Create admin account'}
            </Button>
          </form>
          <p className="mt-4 text-xs leading-relaxed text-zinc-500">
            {mode === 'signup'
              ? 'Creates the admin account for this ForgeBase instance (POST /auth/admin/signup).'
              : 'Signs in with the admin account (POST /auth/admin/login). The JWT is stored in localStorage and sent as Authorization: Bearer on admin requests.'}
          </p>
        </Card>
      </div>
    </div>
  );
}
