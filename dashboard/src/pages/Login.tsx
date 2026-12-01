import { useEffect, useState, type FormEvent } from 'react';
import { api, setConsoleSession, type ConsoleAuthResponse, API_URL } from '../lib/api';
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
  // /auth/github/url returns 501 when it is not configured, in
  // which case the button stays disabled with an explanation.
  useEffect(() => {
    api<{ url: string }>('/auth/github/url', { console: false })
      .then(() => setGithubConfigured(true))
      .catch((err: unknown) => {
        const status = err instanceof Error && 'status' in err ? (err as { status: number }).status : 0;
        setGithubConfigured(status === 501 ? false : null);
      });
  }, []);

  // Google OAuth callback lands back here with the console tokens in the
  // URL fragment (the backend redirects to FRONTEND_URL#console_token=...).
  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const token = hash.get('console_token');
    const refreshToken = hash.get('console_refresh');
    const consoleEmail = hash.get('console_email');
    if (token && consoleEmail) {
      setConsoleSession(token, refreshToken ?? undefined, consoleEmail);
      window.location.hash = '';
      onLoggedIn();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function signInWithGoogle() {
    setGoogleError(null);
    setGoogleLoading(true);
    try {
      const res = await api<{ url: string }>('/auth/google/url', { console: false });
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
      const res = await api<{ url: string }>('/auth/github/url', { console: false });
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
      const path = mode === 'login' ? '/auth/login' : '/auth/signup';
      const res = await api<ConsoleAuthResponse>(path, {
        method: 'POST',
        console: false,
        body: { email, password },
      });
      setConsoleSession(res.token, res.refreshToken, res.user?.email ?? email);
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
          <p className="mt-1 text-sm text-zinc-400">Sign in to your ForgeBase console</p>
          <p className="mt-1 text-xs text-zinc-500">
            API: <span className="font-mono">{API_URL}</span>
          </p>
        </div>

        <Card>
          {/* Google is the main sign-in, like Supabase: a verified Google
              account is a real identity, while anyone can type any name
              into an email field. Email + password stays available below. */}
          <Button
            variant="primary"
            className="w-full"
            disabled={googleLoading}
            onClick={signInWithGoogle}
          >
            {googleLoading ? 'Please wait…' : 'Continue with Google'}
          </Button>
          <ErrorBox error={googleError} />
          <p className="mt-2 text-xs leading-relaxed text-zinc-500">
            Sign in with your Google account — Google verifies the email,
            and new Google users become regular console users. Needs
            GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET set on the server
            (GOOGLE_REDIRECT_URI defaults to this instance's
            /auth/google/callback URL; see README, Google OAuth). If they
            are not set, the button shows a clear "not configured" message
            instead of a fake login.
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
            GitHub sign-in needs GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET
            set on the server (see README). If they are not set, this button
            is disabled — a login is never faked.
          </p>

          <div className="my-4 flex items-center gap-3 text-xs text-zinc-500">
            <span className="h-px flex-1 bg-zinc-800" />
            or sign in with email
            <span className="h-px flex-1 bg-zinc-800" />
          </div>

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
                placeholder="user@example.com"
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
              : 'Sign in with your ForgeBase account (POST /auth/login). The JWT is stored in localStorage and sent as Authorization: Bearer on console requests.'}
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
        </Card>
      </div>
    </div>
  );
}
