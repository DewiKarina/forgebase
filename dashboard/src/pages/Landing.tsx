import { useEffect, useState } from 'react';
import { api, API_URL } from '../lib/api';
import { Button, Card } from '../components/ui';

// Public landing page — shown to every visitor who is not logged in.
// Everything on this page is real: the feature list comes from the
// HAVE rows of SUPABASE-PARITY.md, the status line is a live GET
// /health, and there are no invented testimonials, user counts,
// uptime numbers or prices anywhere.

const REPO_URL = 'https://github.com/sakurabeatmedia-gif/forgebase';

const FEATURES: { title: string; body: string }[] = [
  {
    title: 'Postgres Database',
    body: 'A full Postgres 16 database per project, with a spreadsheet-style Table Editor, ALTER TABLE, foreign keys and indexes.',
  },
  {
    title: 'Auto-generated APIs',
    body: 'REST and GraphQL APIs generated from your tables — filtering, sorting, search and pagination, with no hand-written endpoints.',
  },
  {
    title: 'Authentication',
    body: 'Email and password, magic links, MFA, password recovery, social sign-in, sessions, bans and editable email templates.',
  },
  {
    title: 'Row Level Security',
    body: 'Per-table policies and per-column privileges, enforced by the database on every request.',
  },
  {
    title: 'Storage',
    body: 'Public and private buckets, signed URLs, image transformations, resumable uploads and an S3-compatible endpoint.',
  },
  {
    title: 'Realtime',
    body: 'Postgres changes, Broadcast rooms and Presence over WebSocket — live updates without polling.',
  },
  {
    title: 'Edge Functions',
    body: 'JavaScript functions that call any public API on the internet, with server secrets, logs, cron schedules and versioning.',
  },
  {
    title: 'SQL Editor',
    body: 'Run SQL against your database from the dashboard, with saved queries and guarded writes.',
  },
  {
    title: 'Secrets',
    body: 'Per-project server secrets, never returned over HTTP, available to edge functions as ctx.secrets.',
  },
  {
    title: 'Database Webhooks',
    body: 'Table changes POSTed to any URL with an HMAC signature, retries and a delivery log.',
  },
  {
    title: 'Backups & Advisors',
    body: 'Per-project snapshot backups with restore, plus live security and performance checks.',
  },
  {
    title: 'Organizations & Teams',
    body: 'Group projects under organizations with owner, admin and viewer roles.',
  },
  {
    title: 'CLI & Client Libraries',
    body: 'Manage projects from the terminal with the dependency-free CLI, or build apps with the JavaScript and Python clients.',
  },
];

type HealthState =
  | { status: 'checking' }
  | { status: 'live'; service: string; version: string }
  | { status: 'offline'; message: string };

export default function Landing() {
  const [health, setHealth] = useState<HealthState>({ status: 'checking' });

  useEffect(() => {
    let cancelled = false;
    api<{ ok: boolean; service: string; version: string }>('/health', { admin: false })
      .then((res) => {
        if (!cancelled) setHealth({ status: 'live', service: res.service, version: res.version });
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setHealth({
            status: 'offline',
            message: err instanceof Error ? err.message : 'The server did not answer.',
          });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="min-h-screen bg-[#0b0d10] text-zinc-200">
      <header className="border-b border-zinc-800 bg-zinc-950/80">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3">
          <a href="#/" className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-md bg-emerald-600 text-sm font-bold text-white">
              F
            </span>
            <span className="text-base font-semibold text-zinc-50">ForgeBase</span>
          </a>
          <nav className="flex items-center gap-2 sm:gap-3">
            <a href="#features" className="hidden rounded-md px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800 sm:inline">
              Features
            </a>
            <a
              href={REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="hidden rounded-md px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800 sm:inline"
            >
              GitHub
            </a>
            <a href="#/login">
              <Button variant="primary">Open Admin Console</Button>
            </a>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4">
        <section className="py-16 text-center sm:py-20">
          <h1 className="mx-auto max-w-3xl text-4xl font-bold leading-tight text-zinc-50 sm:text-5xl">
            A complete Backend-as-a-Service you run on your own server
          </h1>
          <p className="mx-auto mt-4 max-w-2xl text-base leading-relaxed text-zinc-400 sm:text-lg">
            Postgres, Auth, Storage, Realtime and Edge Functions — with a web
            dashboard to manage it all. You own the source code, the database
            and the documentation. No seller cloud, no subscription, no vendor
            lock-in.
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <a href="#/login">
              <Button variant="primary" className="px-6 py-2.5 text-base">
                Open Admin Console
              </Button>
            </a>
            <a href={REPO_URL} target="_blank" rel="noreferrer">
              <Button variant="secondary" className="px-6 py-2.5 text-base">
                View source on GitHub
              </Button>
            </a>
          </div>
          <p className="mt-6 text-sm" aria-live="polite">
            {health.status === 'checking' && (
              <span className="text-zinc-500">Checking server status…</span>
            )}
            {health.status === 'live' && (
              <span className="text-emerald-400">
                ● Live — {health.service} v{health.version}
              </span>
            )}
            {health.status === 'offline' && (
              <span className="text-red-400">● Offline — {health.message}</span>
            )}
          </p>
          <p className="mt-2 text-xs text-zinc-500">
            API: <span className="font-mono">{API_URL || window.location.origin}</span>
          </p>
        </section>

        <section id="features" className="pb-16">
          <h2 className="text-center text-2xl font-semibold text-zinc-50">Everything included</h2>
          <p className="mx-auto mt-2 max-w-2xl text-center text-sm leading-relaxed text-zinc-400">
            Every feature below is built into this server and managed from the
            admin console — nothing is a placeholder.
          </p>
          <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map((f) => (
              <Card key={f.title}>
                <h3 className="text-sm font-semibold text-zinc-100">{f.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-zinc-400">{f.body}</p>
              </Card>
            ))}
          </div>
        </section>

        <section className="pb-16">
          <Card>
            <h2 className="text-lg font-semibold text-zinc-50">You own it</h2>
            <p className="mt-2 text-sm leading-relaxed text-zinc-400">
              ForgeBase is sold as source code, not rented as a service. The
              buyer gets the full codebase, the database and the documentation,
              and runs it on their own server — Railway, Render, or a VPS —
              with the deploy files in <span className="font-mono text-zinc-300">deploy/</span>.
              There is no seller cloud to depend on and no monthly fee to keep
              it running. See <span className="font-mono text-zinc-300">TRANSFER.md</span> in
              the repository for the ownership transfer terms.
            </p>
            <p className="mt-3 text-sm leading-relaxed text-zinc-400">
              For developers: the full API reference is in{' '}
              <span className="font-mono text-zinc-300">SPEC.md</span>, setup steps in{' '}
              <span className="font-mono text-zinc-300">README.md</span>, and the complete
              feature list in{' '}
              <span className="font-mono text-zinc-300">SUPABASE-PARITY.md</span> — all in
              the repository.
            </p>
          </Card>
        </section>
      </main>

      <footer className="border-t border-zinc-800 py-6 text-center text-xs text-zinc-600">
        <p>ForgeBase — self-hosted Backend-as-a-Service. No paid services, no third-party components.</p>
        <p className="mt-1">
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="underline hover:text-zinc-400">
            GitHub
          </a>
          {' · '}
          <a href="#/login" className="underline hover:text-zinc-400">
            Admin Console
          </a>
        </p>
      </footer>
    </div>
  );
}
