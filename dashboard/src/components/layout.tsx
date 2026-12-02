// App shell: left sidebar navigation + top header, Supabase-console style.
// Global pages get the global nav; project pages get the project nav
// underneath, with a project switcher at the top of the sidebar.
//
// Project nav is grouped (Supabase-style): top-level items plus
// collapsible groups (Basis Data, Edge Functions, API & Pengaturan).
// Collapse state persists in localStorage; the group holding the active
// page always opens automatically. On mobile the sidebar is a drawer
// that closes when a nav link is tapped.

import { useEffect, useState, type ReactNode } from 'react';
import { navigate, projectUrl, type ProjectPage, type Route } from '../lib/router';
import { getConsoleEmail } from '../lib/api';
import { Button } from './ui';

// ---------------------------------------------------------------- icons
// Small inline stroke icons (16px, currentColor). No emoji as icons.

function Icon({ name, className }: { name: string; className?: string }) {
  const paths: Record<string, ReactNode> = {
    home: (
      <path d="M3 10.5 12 3l9 7.5M5 9.5V21h14V9.5M9 21v-6h6v6" />
    ),
    grid: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </>
    ),
    building: (
      <>
        <rect x="4" y="3" width="16" height="18" rx="1" />
        <path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2M10 21v-3h4v3" />
      </>
    ),
    scroll: (
      <>
        <path d="M8 3h11a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H8" />
        <path d="M8 3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2M8 3v18" />
        <path d="M12 8h5M12 12h5M12 16h3" />
      </>
    ),
    gear: (
      <>
        <circle cx="12" cy="12" r="3.2" />
        <path d="M12 2.8v2.7M12 18.5v2.7M2.8 12h2.7M18.5 12h2.7M5.5 5.5l1.9 1.9M16.6 16.6l1.9 1.9M18.5 5.5l-1.9 1.9M7.4 16.6l-1.9 1.9" />
      </>
    ),
    overview: (
      <>
        <rect x="3" y="3" width="7.5" height="9" rx="1.5" />
        <rect x="13.5" y="3" width="7.5" height="5.5" rx="1.5" />
        <rect x="13.5" y="11.5" width="7.5" height="9.5" rx="1.5" />
        <rect x="3" y="15" width="7.5" height="6" rx="1.5" />
      </>
    ),
    database: (
      <>
        <ellipse cx="12" cy="5.5" rx="8" ry="2.8" />
        <path d="M4 5.5v13c0 1.6 3.6 2.8 8 2.8s8-1.2 8-2.8v-13" />
        <path d="M4 12c0 1.6 3.6 2.8 8 2.8s8-1.2 8-2.8" />
      </>
    ),
    table: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="1.5" />
        <path d="M3 9.5h18M3 15h18M9.5 9.5v10.5M16 9.5v10.5" />
      </>
    ),
    terminal: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="m7 9 3 3-3 3M12.5 15H17" />
      </>
    ),
    function: (
      <path d="M5 4c3 2.5 3 5 0 7.5M5 11.5c3 2.5 3 5 0 7.5M12 5h7M12 19h7M9 12h4" />
    ),
    graphql: (
      <>
        <path d="M12 3l8 5v8l-8 5-8-5V8z" />
        <circle cx="12" cy="12" r="2.5" />
        <path d="M12 3v6.5M20 8l-5.5 2M4 8l5.5 2M20 16l-5.5-2M4 16l5.5-2M12 14.5V21" />
      </>
    ),
    schema: (
      <>
        <rect x="3" y="3" width="6" height="6" rx="1.5" />
        <rect x="15" y="3" width="6" height="6" rx="1.5" />
        <rect x="9" y="15" width="6" height="6" rx="1.5" />
        <path d="M6 9v3a2 2 0 0 0 2 2h1M18 9v3a2 2 0 0 1-2 2h-1M12 15v-1" />
      </>
    ),
    webhook: (
      <>
        <path d="M13 2 4.5 13.5H11L10 22l8.5-11.5H12z" />
      </>
    ),
    puzzle: (
      <>
        <path d="M9 3h6v4a2 2 0 1 0 4 0v6h-4a2 2 0 1 0 0 4v4H9v-4a2 2 0 1 0-4 0V11h4a2 2 0 1 0 0-4z" />
      </>
    ),
    shield: (
      <>
        <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6z" />
        <path d="m9 11.5 2.2 2.2L15.5 9.5" />
      </>
    ),
    lockUser: (
      <>
        <circle cx="10" cy="8" r="3.5" />
        <path d="M3.5 20c.8-3.2 3.4-5 6.5-5 1.5 0 2.9.4 4 1.2" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
        <path d="M15.8 14v-1.8a1.7 1.7 0 0 1 3.4 0V14" />
      </>
    ),
    folder: (
      <>
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      </>
    ),
    bolt: (
      <path d="M13 2 4.5 13.5H11L10 22l8.5-11.5H12z" />
    ),
    key: (
      <>
        <circle cx="8" cy="15.5" r="4.5" />
        <path d="m11.2 12.3 8.3-8.3M16 7.5l2.5 2.5M13.5 10l2 2" />
      </>
    ),
    activity: (
      <path d="M3 12h4l2.5-6 4 12L16 12h5" />
    ),
    bulb: (
      <>
        <path d="M9.5 18h5M10.5 21h3" />
        <path d="M12 3a6 6 0 0 0-3.6 10.8c.8.6 1.1 1.3 1.1 2.2h5c0-.9.3-1.6 1.1-2.2A6 6 0 0 0 12 3z" />
      </>
    ),
    chart: (
      <>
        <path d="M4 4v16h16" />
        <path d="M8 16v-5M12 16V8M16 16v-3" />
      </>
    ),
    list: (
      <>
        <path d="M8.5 6h12M8.5 12h12M8.5 18h12" />
        <path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" />
      </>
    ),
    archive: (
      <>
        <rect x="3" y="4" width="18" height="4.5" rx="1" />
        <path d="M5 8.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8.5M10 12.5h4" />
      </>
    ),
    book: (
      <>
        <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z" />
        <path d="M4 20.5V5.5M20 18v3H6.5" />
        <path d="M9 7.5h6M9 11h4" />
      </>
    ),
    chevron: (
      <path d="m6 9 6 6 6-6" />
    ),
  };
  const d = paths[name];
  if (!d) return null;
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={className}
    >
      {d}
    </svg>
  );
}

// ------------------------------------------------------------- nav model

export interface NavItem {
  label: string;
  href: string;
  active: boolean;
  icon: string;
}

export type NavEntry =
  | { kind: 'item'; item: NavItem }
  | { kind: 'group'; id: string; label: string; icon: string; items: NavItem[] };

const item = (label: string, href: string, active: boolean, icon: string): NavItem => ({
  label,
  href,
  active,
  icon,
});

export const GLOBAL_NAV: (route: Route) => NavItem[] = (route) => [
  item('Home', '#/', route.name === 'home', 'home'),
  item('Projects', '#/projects', route.name === 'projects', 'grid'),
  item('Organizations', '#/organizations', route.name === 'organizations', 'building'),
  item('Audit Logs', '#/audit', route.name === 'audit', 'scroll'),
  item('Settings', '#/settings', route.name === 'settings', 'gear'),
];

// Route 'keys' belum ada di ProjectPage (router.ts, dibuat Worker 3):
// tautan Kunci API dirender sebagai href biasa dan status aktifnya
// dibaca dari hash, bukan dari route.page.
export const PROJECT_NAV: (ref: string, page: ProjectPage, hash?: string) => NavEntry[] = (
  ref,
  page,
  hash = '',
) => {
  const keysActive = hash.includes(`#/project/${encodeURIComponent(ref)}/keys`);
  const keysHref = `#/project/${encodeURIComponent(ref)}/keys`;
  return [
    { kind: 'item', item: item('Gambaran Umum', projectUrl(ref, 'overview'), page === 'overview', 'overview') },
    {
      kind: 'group',
      id: 'db',
      label: 'Basis Data',
      icon: 'database',
      items: [
        item('Editor Tabel', projectUrl(ref, 'tables'), page === 'tables', 'table'),
        item('Editor SQL', projectUrl(ref, 'sql'), page === 'sql', 'terminal'),
        item('Fungsi Basis Data', projectUrl(ref, 'rpc'), page === 'rpc', 'function'),
        item('GraphQL', projectUrl(ref, 'graphql'), page === 'graphql', 'graphql'),
        item('Skema', projectUrl(ref, 'schema'), page === 'schema', 'schema'),
        item('Webhooks', projectUrl(ref, 'webhooks'), page === 'webhooks', 'webhook'),
        item('Ekstensi', projectUrl(ref, 'extensions'), page === 'extensions', 'puzzle'),
        item('Peran', projectUrl(ref, 'roles'), page === 'roles', 'shield'),
      ],
    },
    { kind: 'item', item: item('Otentikasi', projectUrl(ref, 'auth'), page === 'auth', 'lockUser') },
    { kind: 'item', item: item('Storage', projectUrl(ref, 'storage'), page === 'storage', 'folder') },
    {
      kind: 'group',
      id: 'edge',
      label: 'Edge Functions',
      icon: 'bolt',
      items: [
        item('Fungsi', projectUrl(ref, 'functions'), page === 'functions', 'bolt'),
        item('Secrets', projectUrl(ref, 'secrets'), page === 'secrets', 'key'),
      ],
    },
    { kind: 'item', item: item('Realtime', projectUrl(ref, 'realtime'), page === 'realtime', 'activity') },
    { kind: 'item', item: item('Penasihat', projectUrl(ref, 'advisors'), page === 'advisors', 'bulb') },
    { kind: 'item', item: item('Penggunaan', projectUrl(ref, 'usage'), page === 'usage', 'chart') },
    { kind: 'item', item: item('Log', projectUrl(ref, 'logs'), page === 'logs', 'list') },
    { kind: 'item', item: item('Cadangan', projectUrl(ref, 'backups'), page === 'backups', 'archive') },
    {
      kind: 'group',
      id: 'api',
      label: 'API & Pengaturan',
      icon: 'book',
      items: [
        item('Dokumen API', projectUrl(ref, 'api'), page === 'api', 'book'),
        item('Kunci API', keysHref, keysActive, 'key'),
        item('Pengaturan Proyek', projectUrl(ref, 'settings'), page === 'settings', 'gear'),
      ],
    },
  ];
};

const GROUP_IDS = ['db', 'edge', 'api'] as const;
const STORAGE_KEY = 'forgebase:sidebar-groups';

function loadGroupOpen(): Record<string, boolean> {
  const fallback: Record<string, boolean> = { db: true, edge: true, api: true };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out = { ...fallback };
    for (const id of GROUP_IDS) {
      if (typeof parsed[id] === 'boolean') out[id] = parsed[id] as boolean;
    }
    return out;
  } catch {
    return fallback;
  }
}

function NavLink({ navItem, onNavigate }: { navItem: NavItem; onNavigate?: () => void }) {
  return (
    <a
      href={navItem.href}
      onClick={onNavigate}
      className={`flex items-center gap-2.5 rounded-md px-3 py-2 text-sm ${
        navItem.active
          ? 'bg-emerald-950 font-medium text-emerald-200'
          : 'text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100'
      }`}
    >
      <span className={navItem.active ? 'text-emerald-300' : 'text-zinc-400'}>
        <Icon name={navItem.icon} />
      </span>
      <span className="truncate">{navItem.label}</span>
    </a>
  );
}

function NavGroup({
  id,
  label,
  icon,
  items,
  open,
  onToggle,
  onNavigate,
}: {
  id: string;
  label: string;
  icon: string;
  items: NavItem[];
  open: boolean;
  onToggle: (id: string) => void;
  onNavigate?: () => void;
}) {
  const hasActive = items.some((i) => i.active);
  return (
    <li>
      <button
        type="button"
        onClick={() => onToggle(id)}
        aria-expanded={open}
        className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-sm ${
          hasActive && !open
            ? 'font-medium text-emerald-200'
            : 'text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100'
        }`}
      >
        <span className={hasActive ? 'text-emerald-300' : 'text-zinc-400'}>
          <Icon name={icon} />
        </span>
        <span className="flex-1 truncate text-left">{label}</span>
        <span
          className={`text-zinc-500 transition-transform duration-200 ${open ? '' : '-rotate-90'}`}
        >
          <Icon name="chevron" />
        </span>
      </button>
      <div className={`sidebar-group ${open ? 'sidebar-group-open' : ''}`}>
        <ul className="mt-0.5 space-y-0.5 border-l border-zinc-800 pl-3 ml-[21px]">
          {items.map((sub) => (
            <li key={sub.href}>
              <NavLink navItem={sub} onNavigate={onNavigate} />
            </li>
          ))}
        </ul>
      </div>
    </li>
  );
}

function NavSection({
  title,
  items,
  onNavigate,
}: {
  title: string;
  items: NavItem[];
  onNavigate?: () => void;
}) {
  return (
    <div className="mt-6 first:mt-0">
      <p className="px-3 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
        {title}
      </p>
      <ul className="mt-2 space-y-0.5">
        {items.map((navItem) => (
          <li key={navItem.href}>
            <NavLink navItem={navItem} onNavigate={onNavigate} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function ProjectNavSection({
  entries,
  onNavigate,
}: {
  entries: NavEntry[];
  onNavigate?: () => void;
}) {
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(loadGroupOpen);

  // Grup yang berisi halaman aktif selalu terbuka, meski tersimpan tertutup.
  const activeGroupId = entries.find(
    (e): e is Extract<NavEntry, { kind: 'group' }> =>
      e.kind === 'group' && e.items.some((i) => i.active),
  )?.id;
  useEffect(() => {
    if (!activeGroupId) return;
    setOpenGroups((prev) => {
      if (prev[activeGroupId]) return prev;
      const next = { ...prev, [activeGroupId]: true };
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* abaikan: storage tidak tersedia */
      }
      return next;
    });
  }, [activeGroupId]);

  const toggleGroup = (id: string) => {
    setOpenGroups((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* abaikan: storage tidak tersedia */
      }
      return next;
    });
  };

  return (
    <ul className="mt-2 space-y-0.5">
      {entries.map((entry) =>
        entry.kind === 'item' ? (
          <li key={entry.item.href}>
            <NavLink navItem={entry.item} onNavigate={onNavigate} />
          </li>
        ) : (
          <NavGroup
            key={entry.id}
            id={entry.id}
            label={entry.label}
            icon={entry.icon}
            items={entry.items}
            open={openGroups[entry.id] ?? true}
            onToggle={toggleGroup}
            onNavigate={onNavigate}
          />
        ),
      )}
    </ul>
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
  const email = getConsoleEmail();
  const inProject = route.name === 'project';
  const closeMenu = () => setMenuOpen(false);

  const sidebar = (onNavigate?: () => void) => (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 px-3 py-4">
        <a href="#/" onClick={onNavigate} className="flex min-w-0 flex-1 items-center gap-2">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-emerald-600 text-sm font-bold text-white">
            F
          </span>
          <span className="text-base font-semibold text-zinc-50">ForgeBase</span>
          <span className="text-xs text-zinc-500">console</span>
        </a>
        {onNavigate && (
          <button
            type="button"
            onClick={closeMenu}
            aria-label="Tutup menu navigasi"
            className="rounded-md px-2 py-1 text-lg leading-none text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            ✕
          </button>
        )}
      </div>

      <nav className="sidebar-scroll flex-1 overflow-y-auto px-2 pb-4">
        <NavSection title="Console" items={GLOBAL_NAV(route)} onNavigate={onNavigate} />
        {inProject && projectRef && (
          <div className="mt-6">
            <p className="px-3 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              {projectName ?? projectRef}
            </p>
            <ProjectNavSection
              entries={PROJECT_NAV(
                projectRef,
                route.page,
                typeof window !== 'undefined' ? window.location.hash : '',
              )}
              onNavigate={onNavigate}
            />
          </div>
        )}
        {inProject && (
          <div className="mt-6 px-3">
            <button
              type="button"
              onClick={() => {
                onNavigate?.();
                navigate('#/projects');
              }}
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
        {sidebar()}
      </aside>
      {/* Mobile sidebar (drawer) */}
      {menuOpen && (
        <div className="fixed inset-0 z-40 md:hidden">
          <div
            className="absolute inset-0 bg-black/60"
            onClick={closeMenu}
            aria-hidden
          />
          <aside className="absolute inset-y-0 left-0 w-60 border-r border-zinc-800 bg-zinc-950">
            {sidebar(closeMenu)}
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
