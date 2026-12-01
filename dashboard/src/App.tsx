import { useState } from 'react';
import Login from './pages/Login';
import Projects from './pages/Projects';
import ProjectDetail from './pages/project/ProjectDetail';
import { clearAdminSession, getAdminEmail, getAdminToken, type Project } from './lib/api';
import { Button } from './components/ui';

export default function App() {
  const [authed, setAuthed] = useState<boolean>(() => getAdminToken() !== null);
  const [project, setProject] = useState<Project | null>(null);
  const email = getAdminEmail();

  function logout() {
    clearAdminSession();
    setProject(null);
    setAuthed(false);
  }

  if (!authed) {
    return <Login onLoggedIn={() => setAuthed(true)} />;
  }

  return (
    <div className="min-h-screen bg-[#0b0d10] text-zinc-200">
      <header className="border-b border-zinc-800 bg-zinc-950/80">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3">
          <button
            type="button"
            onClick={() => setProject(null)}
            className="flex items-center gap-2 text-left"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-md bg-emerald-600 text-sm font-bold text-white">
              F
            </span>
            <span className="text-base font-semibold text-zinc-50">ForgeBase</span>
            <span className="hidden text-xs text-zinc-500 sm:inline">admin console</span>
          </button>
          <div className="flex items-center gap-3">
            {email && <span className="hidden text-sm text-zinc-400 sm:inline">{email}</span>}
            <Button variant="secondary" onClick={logout}>
              Log out
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6">
        {project ? (
          <ProjectDetail project={project} onBack={() => setProject(null)} />
        ) : (
          <Projects onOpen={setProject} />
        )}
      </main>

      <footer className="border-t border-zinc-800 py-4 text-center text-xs text-zinc-600">
        ForgeBase — self-hosted Backend-as-a-Service. No paid services, no third-party components.
      </footer>
    </div>
  );
}
