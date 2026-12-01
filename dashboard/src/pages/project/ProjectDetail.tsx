import { useEffect, useState } from 'react';
import { getProjectKeys, type Project } from '../../lib/api';
import { Button, PageHeader } from '../../components/ui';
import TablesTab from './TablesTab';
import AuthTab from './AuthTab';
import StorageTab from './StorageTab';
import FunctionsTab from './FunctionsTab';
import ApiDocsTab from './ApiDocsTab';
import SqlTab from './SqlTab';

type Tab = 'tables' | 'auth' | 'storage' | 'functions' | 'api' | 'sql';

const TABS: { id: Tab; label: string }[] = [
  { id: 'tables', label: 'Tables' },
  { id: 'auth', label: 'Auth' },
  { id: 'storage', label: 'Storage' },
  { id: 'functions', label: 'Edge Functions' },
  { id: 'sql', label: 'SQL Editor' },
  { id: 'api', label: 'API Docs' },
];

export default function ProjectDetail({
  project,
  onBack,
}: {
  project: Project;
  onBack: () => void;
}) {
  const [tab, setTab] = useState<Tab>('tables');
  const [keysVersion, setKeysVersion] = useState(0);
  // keysVersion only forces a re-render after the ApiDocs tab saves a pasted key.
  void keysVersion;
  const storedKeys = getProjectKeys(project.ref);

  useEffect(() => {
    setTab('tables');
  }, [project.ref]);

  // Re-read keys when the ApiDocs tab saves a pasted key.
  const apiKey = storedKeys?.apiKey ?? null;
  const anonKey = storedKeys?.anonKey ?? null;

  return (
    <div>
      <PageHeader
        title={project.name}
        subtitle={`ref: ${project.ref}${project.created_at ? ` · created ${new Date(project.created_at).toLocaleString()}` : ''}`}
        actions={<Button variant="secondary" onClick={onBack}>← All projects</Button>}
      />

      <div className="mb-6 flex flex-wrap gap-1 border-b border-zinc-800">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`rounded-t-md px-4 py-2 text-sm font-medium ${
              tab === t.id
                ? 'border-b-2 border-emerald-500 bg-zinc-900 text-zinc-50'
                : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {!apiKey && tab !== 'api' && (
        <div className="mb-4 rounded-md border border-amber-900 bg-amber-950/50 px-3 py-2 text-sm text-amber-300">
          No project API key saved in this browser for <span className="font-mono">{project.ref}</span>.
          Row reads, inserts, uploads and function invokes need it — paste it in the{' '}
          <button type="button" className="underline" onClick={() => setTab('api')}>
            API Docs
          </button>{' '}
          tab. Table creation and listing use your admin JWT and still work.
        </div>
      )}

      {tab === 'tables' && <TablesTab ref={project.ref} apiKey={apiKey} />}
      {tab === 'auth' && <AuthTab ref={project.ref} />}
      {tab === 'storage' && <StorageTab ref={project.ref} apiKey={apiKey} />}
      {tab === 'functions' && <FunctionsTab ref={project.ref} apiKey={apiKey} />}
      {tab === 'sql' && <SqlTab ref={project.ref} />}
      {tab === 'api' && (
        <ApiDocsTab
          project={project}
          apiKey={apiKey}
          anonKey={anonKey}
          onKeysSaved={() => setKeysVersion((v) => v + 1)}
        />
      )}
    </div>
  );
}
