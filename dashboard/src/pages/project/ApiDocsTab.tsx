import { useState } from 'react';
import { API_URL, saveProjectKeys, type Project } from '../../lib/api';
import { Button, Card, CodeBlock, CopyButton, Input, labelCls } from '../../components/ui';

export default function ApiDocsTab({
  project,
  apiKey,
  anonKey,
  onKeysSaved,
}: {
  project: Project;
  apiKey: string | null;
  anonKey: string | null;
  onKeysSaved: () => void;
}) {
  const [pasteKey, setPasteKey] = useState('');
  const [pasteAnon, setPasteAnon] = useState('');
  const [savedMsg, setSavedMsg] = useState('');

  const exampleTable = 'posts';

  const curlExamples = `# Project ref: ${project.ref}
# Base URL: ${API_URL}

# --- Tables (auto REST) ---
# List rows (project API key)
curl -H "apikey: <PROJECT_API_KEY>" \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}?limit=20&offset=0"

# Filter + order: title equals "Hello", newest first
curl -H "apikey: <PROJECT_API_KEY>" \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}?title=eq.Hello&order=created_at.desc"

# Insert a row
curl -X POST -H "apikey: <PROJECT_API_KEY>" -H "Content-Type: application/json" \\
  -d '{"title":"Hello","body":"First post"}' \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}"

# Update rows (filter in query)
curl -X PATCH -H "apikey: <PROJECT_API_KEY>" -H "Content-Type: application/json" \\
  -d '{"title":"Updated"}' \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}?id=eq.<id>"

# Delete a row
curl -X DELETE -H "apikey: <PROJECT_API_KEY>" \\
  "${API_URL}/api/v1/${project.ref}/tables/${exampleTable}?id=eq.<id>"

# --- End-user auth ---
curl -X POST -H "Content-Type: application/json" \\
  -d '{"email":"user@example.com","password":"secret"}' \\
  "${API_URL}/auth/${project.ref}/signup"

# --- Realtime (WebSocket) ---
# Connect to ${API_URL.replace(/^http/, 'ws')}/realtime/v1 and send:
#   {"type":"subscribe","project":"${project.ref}","table":"${exampleTable}"}
# You will receive {"type":"change","event":"INSERT","table":"...","row":{...}}`;

  function savePasted() {
    if (!pasteKey.trim()) return;
    saveProjectKeys(project.ref, { apiKey: pasteKey.trim(), anonKey: pasteAnon.trim() });
    setSavedMsg('Keys saved in this browser (localStorage).');
    setPasteKey('');
    setPasteAnon('');
    onKeysSaved();
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Project keys</h2>
        <div className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Project ref</span>
            <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-zinc-100">{project.ref}</code>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">API key</span>
            {apiKey ? (
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">{apiKey}</code>
                <CopyButton text={apiKey} />
              </span>
            ) : (
              <span className="text-amber-300">Not saved in this browser</span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-zinc-400">Anon key</span>
            {anonKey ? (
              <span className="flex items-center gap-1">
                <code className="rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 break-all">{anonKey}</code>
                <CopyButton text={anonKey} />
              </span>
            ) : (
              <span className="text-amber-300">Not saved in this browser</span>
            )}
          </div>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-zinc-500">
          The API key and anon key are returned only once, at project creation (SPEC section 4).
          They cannot be retrieved again via the API — if you lost them, create a new project or
          ask the backend to add key rotation. This dashboard keeps the saved copy in your browser
          only.
        </p>
      </Card>

      {!apiKey && (
        <Card>
          <h2 className="mb-1 text-sm font-semibold text-zinc-100">Paste keys for this project</h2>
          <p className="mb-3 text-xs text-zinc-500">
            Created this project elsewhere, or cleared browser storage? Paste the keys here to
            enable the Tables, Storage and Functions tabs.
          </p>
          <div className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="paste-apikey">API key</label>
              <Input id="paste-apikey" value={pasteKey} onChange={(e) => setPasteKey(e.target.value)} placeholder="fbk_…" />
            </div>
            <div>
              <label className={labelCls} htmlFor="paste-anonkey">Anon key (optional)</label>
              <Input id="paste-anonkey" value={pasteAnon} onChange={(e) => setPasteAnon(e.target.value)} placeholder="anon key" />
            </div>
            <Button variant="secondary" onClick={savePasted} disabled={!pasteKey.trim()}>
              Save keys in this browser
            </Button>
            {savedMsg && <p className="text-sm text-emerald-300">{savedMsg}</p>}
          </div>
        </Card>
      )}

      <Card>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-100">API examples</h2>
          <CopyButton text={curlExamples} label="Copy all" />
        </div>
        <CodeBlock code={curlExamples} lang="bash" />
        <p className="mt-3 text-xs text-zinc-500">
          The table examples use <code className="font-mono">posts</code> as a placeholder — replace
          it with one of your project's real tables. Auth header: the project API key can be sent
          as the <code className="font-mono">apikey</code> header or as{' '}
          <code className="font-mono">Authorization: Bearer &lt;api key&gt;</code> (SPEC section 4).
        </p>
      </Card>
    </div>
  );
}
