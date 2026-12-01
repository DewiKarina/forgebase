import { useEffect, useState, type FormEvent } from 'react';
import { api, setAdminSession, type AdminAuthResponse, API_URL } from '../lib/api';
import { Button, Card, ErrorBox, Input, labelCls } from '../components/ui';

export default function Login({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [githubConfigured, setGithubConfigured] = useState<boolean | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);
  const [githubLoading, setGithubLoading] = useState(false);

  // Probe GitHub OAuth the same way Settings probes Google: GET
  // /auth/admin/github/url returns 501 when it is not configured, in
  // which case the button stays disabled with an explanation.
  useEffect(() => {
    api<{ url: string }>('/auth/admin/github/url', { admin: false })
      .then(() => setGithubConfigured(true))
      .catch((err: unknown) => {
        const status = err instanceof Error && 'status' in err ? (err as { status: number }).status : 0;
        setGithubConfigured(status === 501 ? false : null);
      });
  }, []);

  // Google OAuth callback lands back here with the admin tokens in the
  // URL fragment (the backend redirects to FRONTEND_URL#admin_token=...).
  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const token = hash.get('admin_token');
    const refreshToken = hash.get('admin_refresh');
    const adminEmail = hash.get('admin_email');
    if (token && adminEmail) {
      setAdminSession(token, refreshToken ?? undefined, adminEmail);
      window.location.hash = '';
      onLoggedIn();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function signInWithGoogle() {
    setGoogleError(null);
    setGoogleLoading(true);
    try {
      const res = await api<{ url: string }>('/auth/admin/google/url', { admin: false });
      window.location.href = res.url;
    } catch (err) {
      // 501 when Google OAuth is not configured on this server.
      setGoogleError(
        err instanceof Error
          ? err.message
          : 'Google sign-in is not configured on this server.',
      );
    } finally {
      setGoogleLoading(false);
    }
  }

  async function signInWithGithub() {
    setGithubError(null);
    setGithubLoading(true);
    try {
      const res = await api<{ url: string }>('/auth/admin/github/url', { admin: false });
      window.location.href = res.url;
    } catch (err) {
      // 501 when GitHub OAuth is not configured on this server.
      setGithubError(
        err instanceof Error
          ? err.message
          : 'GitHub sign-in is not configured on this server.',
      );
    } finally {
      setGithubLoading(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      // Public signup, like Supabase: anyone can create an account.
      // New accounts are regular users, not the instance owner.
      const path = mode === 'login' ? '/auth/admin/login' : '/auth/signup';
      const res = await api<AdminAuthResponse>(path, {
        method: 'POST',
        admin: false,
        body: { email, password },
      });
      setAdminSession(res.token, res.refreshToken, res.user?.email ?? email, res.user?.role);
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
              {loading ? 'Please wait…' : mode === 'login' ? 'Log in' : 'Create account'}
            </Button>
          </form>
          <p className="mt-4 text-xs leading-relaxed text-zinc-500">
            {mode === 'signup'
              ? 'Create an account to use this ForgeBase instance (POST /auth/signup, password 12+ characters). New accounts are regular users — they only see and manage their own projects. The instance owner sees every project.'
              : 'Sign in with your ForgeBase account (POST /auth/admin/login). The JWT is stored in localStorage and sent as Authorization: Bearer on admin requests.'}
          </p>
          {mode === 'login' && (
            <p className="mt-2 text-xs leading-relaxed text-zinc-500">
              No account yet?{' '}
              <button
                type="button"
                className="font-medium text-emerald-400 underline hover:text-emerald-300"
                onClick={() => setMode('signup')}
              >
                Create an account
              </button>
            </p>
          )}

          <div className="my-4 flex items-center gap-3 text-xs text-zinc-500">
            <span className="h-px flex-1 bg-zinc-800" />
            or
            <span className="h-px flex-1 bg-zinc-800" />
          </div>
          <Button
            variant="secondary"
            className="w-full"
            disabled={googleLoading}
            onClick={signInWithGoogle}
          >
            {googleLoading ? 'Please wait…' : 'Sign in with Google'}
          </Button>
          <ErrorBox error={googleError} />
          <p className="mt-2 text-xs leading-relaxed text-zinc-500">
            Google sign-in needs GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI set
            on the server (see README, Google OAuth). If they are not set, the button shows a
            clear "not configured" message instead of a fake login.
          </p>
          <Button
            variant="secondary"
            className="mt-2 w-full"
            disabled={githubLoading || githubConfigured === false}
            onClick={signInWithGithub}
          >
            {githubLoading
              ? 'Please wait…'
              : githubConfigured === false
                ? 'Sign in with GitHub (not configured)'
                : 'Sign in with GitHub'}
          </Button>
          <ErrorBox error={githubError} />
          <p className="mt-2 text-xs leading-relaxed text-zinc-500">
            GitHub sign-in needs GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and GITHUB_REDIRECT_URI set
            on the server (see README). If they are not set, this button is disabled — a login is
            never faked.
          </p>
        </Card>
      </div>
    </div>
  );
}
