// App shell: left sidebar navigation + top header, Supabase-console style.
// Global pages get the global nav; project pages get the project nav
// underneath, with a project switcher at the top of the sidebar.

import { useState, type ReactNode } from 'react';
import { navigate, projectUrl, type ProjectPage, type Route } from '../lib/router';
import { getAdminEmail } from '../lib/api';
import { Button } from './ui';

export interface NavItem {
  label: string;
  href: string;
  active: boolean;
}

export const GLOBAL_NAV: (route: Route) => NavItem[] = (route) => [
  { label: 'Home', href: '#/', active: route.name === 'home' },
  { label: 'Projects', href: '#/projects', active: route.name === 'projects' },
  { label: 'Organizations', href: '#/organizations', active: route.name === 'organizations' },
  { label: 'Audit Logs', href: '#/audit', active: route.name === 'audit' },
  { label: 'Settings', href: '#/settings', active: route.name === 'settings' },
];

export const PROJECT_NAV: (ref: string, page: ProjectPage) => NavItem[] = (ref, page) => [
  { label: 'Overview', href: projectUrl(ref, 'overview'), active: page === 'overview' },
  { label: 'Usage', href: projectUrl(ref, 'usage'), active: page === 'usage' },
  { label: 'Advisors', href: projectUrl(ref, 'advisors'), active: page === 'advisors' },
  { label: 'Logs', href: projectUrl(ref, 'logs'), active: page === 'logs' },
  { label: 'Backups', href: projectUrl(ref, 'backups'), active: page === 'backups' },
  { label: 'Table Editor', href: projectUrl(ref, 'tables'), active: page === 'tables' },
  { label: 'SQL Editor', href: projectUrl(ref, 'sql'), active: page === 'sql' },
  { label: 'Database Functions', href: projectUrl(ref, 'rpc'), active: page === 'rpc' },
  { label: 'GraphQL', href: projectUrl(ref, 'graphql'), active: page === 'graphql' },
  { label: 'Schema', href: projectUrl(ref, 'schema'), active: page === 'schema' },
  { label: 'Webhooks', href: projectUrl(ref, 'webhooks'), active: page === 'webhooks' },
  { label: 'Extensions', href: projectUrl(ref, 'extensions'), active: page === 'extensions' },
  { label: 'Roles', href: projectUrl(ref, 'roles'), active: page === 'roles' },
  { label: 'Authentication', href: projectUrl(ref, 'auth'), active: page === 'auth' },
  { label: 'Storage', href: projectUrl(ref, 'storage'), active: page === 'storage' },
  { label: 'Edge Functions', href: projectUrl(ref, 'functions'), active: page === 'functions' },
  { label: 'Secrets', href: projectUrl(ref, 'secrets'), active: page === 'secrets' },
  { label: 'Realtime', href: projectUrl(ref, 'realtime'), active: page === 'realtime' },
  { label: 'API Docs', href: projectUrl(ref, 'api'), active: page === 'api' },
  { label: 'Project Settings', href: projectUrl(ref, 'settings'), active: page === 'settings' },
];

function NavSection({ title, items }: { title: string; items: NavItem[] }) {
  return (
    <div className="mt-6 first:mt-0">
      <p className="px-3 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
        {title}
      </p>
      <ul className="mt-2 space-y-0.5">
        {items.map((item) => (
          <li key={item.href}>
            <a
              href={item.href}
              className={`block rounded-md px-3 py-2 text-sm ${
                item.active
                  ? 'bg-emerald-950 font-medium text-emerald-200'
                  : 'text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100'
              }`}
            >
              {item.label}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Shell({
  route,
  projectName,
  projectRef,
  title,
  subtitle,
  onLogout,
  children,
}: {
  route: Route;
  projectName?: string;
  projectRef?: string;
  title: string;
  subtitle?: string;
  onLogout: () => void;
  children: ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const email = getAdminEmail();
  const inProject = route.name === 'project';

  const sidebar = (
    <div className="flex h-full flex-col">
      <a href="#/" className="flex items-center gap-2 px-3 py-4">
        <span className="flex h-8 w-8 items-center justify-center rounded-md bg-emerald-600 text-sm font-bold text-white">
          F
        </span>
        <span className="text-base font-semibold text-zinc-50">ForgeBase</span>
        <span className="text-xs text-zinc-500">admin console</span>
      </a>

      <nav className="flex-1 overflow-y-auto px-2 pb-4">
        <NavSection title="Console" items={GLOBAL_NAV(route)} />
        {inProject && projectRef && (
          <NavSection
            title={projectName ?? projectRef}
            items={PROJECT_NAV(projectRef, route.page)}
          />
        )}
        {inProject && (
          <div className="mt-6 px-3">
            <button
              type="button"
              onClick={() => navigate('#/projects')}
              className="text-xs text-zinc-500 underline hover:text-zinc-300"
            >
              Switch project
            </button>
          </div>
        )}
      </nav>

      <div className="border-t border-zinc-800 px-3 py-3">
        {email && (
          <p className="truncate text-xs text-zinc-400" title={email}>
            {email}
          </p>
        )}
        <Button variant="ghost" className="mt-1 px-0" onClick={onLogout}>
          Log out
        </Button>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[#0b0d10] text-zinc-200">
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 hidden w-60 border-r border-zinc-800 bg-zinc-950 md:block">
        {sidebar}
      </aside>
      {/* Mobile sidebar */}
      {menuOpen && (
        <div className="fixed inset-0 z-40 md:hidden">
          <div
            className="absolute inset-0 bg-black/60"
            onClick={() => setMenuOpen(false)}
            aria-hidden
          />
          <aside className="absolute inset-y-0 left-0 w-60 border-r border-zinc-800 bg-zinc-950">
            {sidebar}
          </aside>
        </div>
      )}

      <div className="min-w-0 flex-1 md:ml-60">
        <header className="sticky top-0 z-10 border-b border-zinc-800 bg-[#0b0d10]/95 backdrop-blur">
          <div className="flex items-center gap-3 px-4 py-3 sm:px-6">
            <button
              type="button"
              className="rounded-md border border-zinc-700 px-2 py-1 text-sm text-zinc-300 md:hidden"
              onClick={() => setMenuOpen((v) => !v)}
              aria-label="Toggle navigation menu"
            >
              Menu
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold text-zinc-50">{title}</h1>
              {subtitle && <p className="truncate text-xs text-zinc-500">{subtitle}</p>}
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">{children}</main>

        <footer className="border-t border-zinc-800 py-4 text-center text-xs text-zinc-600">
          ForgeBase — self-hosted Backend-as-a-Service. No paid services, no third-party components.
        </footer>
      </div>
    </div>
  );
}
