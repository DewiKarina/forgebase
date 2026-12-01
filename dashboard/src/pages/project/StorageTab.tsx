import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, API_URL, type Bucket, type StorageFile } from '../../lib/api';
import { Button, Card, ErrorBox, Input, Spinner, labelCls } from '../../components/ui';

export default function StorageTab({ ref, apiKey }: { ref: string; apiKey: string | null }) {
  const [buckets, setBuckets] = useState<Bucket[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bucketName, setBucketName] = useState('');
  const [isPublic, setIsPublic] = useState(true);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [files, setFiles] = useState<StorageFile[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadResult, setUploadResult] = useState<unknown>(null);
  const [deletingFile, setDeletingFile] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  async function deleteFile(name: string) {
    if (!selected || !apiKey) return;
    setDeletingFile(name);
    setFilesError(null);
    try {
      await api(`/storage/v1/${ref}/buckets/${selected}/${encodeURIComponent(name)}`, {
        method: 'DELETE',
        apiKey,
        admin: false,
      });
      await loadFiles();
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : 'Failed to delete file');
    } finally {
      setDeletingFile(null);
    }
  }

  const loadBuckets = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api<Bucket[]>(`/storage/v1/${ref}/buckets`);
      setBuckets(list);
      if (list.length > 0 && !selected) setSelected(list[0].name);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load buckets');
    } finally {
      setLoading(false);
    }
  }, [ref]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadBuckets();
  }, [loadBuckets]);

  const loadFiles = useCallback(async () => {
    if (!selected) return;
    // Verified live: the files-list endpoint accepts ONLY the project API
    // key — an admin JWT is rejected with 401 "invalid api key or token".
    if (!apiKey) {
      setFilesError('A project API key is required to list files (the admin JWT is rejected here). Paste it in the API Docs tab.');
      return;
    }
    setFilesLoading(true);
    setFilesError(null);
    try {
      const list = await api<StorageFile[] | { files: StorageFile[] }>(
        `/storage/v1/${ref}/buckets/${selected}/files`,
        { apiKey, admin: false },
      );
      setFiles(Array.isArray(list) ? list : list.files ?? []);
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : 'Failed to list files');
    } finally {
      setFilesLoading(false);
    }
  }, [ref, selected, apiKey]);

  useEffect(() => {
    if (selected) loadFiles();
  }, [selected, loadFiles]);

  async function createBucket(e: FormEvent) {
    e.preventDefault();
    if (!bucketName.trim()) return;
    setCreating(true);
    setError(null);
    try {
      await api(`/storage/v1/${ref}/buckets`, {
        method: 'POST',
        body: { name: bucketName.trim(), public: isPublic },
      });
      setBucketName('');
      await loadBuckets();
      setSelected(bucketName.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create bucket');
    } finally {
      setCreating(false);
    }
  }

  async function upload(e: FormEvent) {
    e.preventDefault();
    const file = fileInput.current?.files?.[0];
    if (!file || !selected) return;
    if (!apiKey) {
      setFilesError('A project API key is required to upload (SPEC: upload uses the api key). Paste it in the API Docs tab.');
      return;
    }
    const form = new FormData();
    form.append('file', file);
    setUploading(true);
    setFilesError(null);
    setUploadResult(null);
    try {
      const res = await api<{ path: string; url: string }>(
        `/storage/v1/${ref}/buckets/${selected}/upload`,
        { method: 'POST', apiKey, admin: false, body: form, form: true },
      );
      setUploadResult(res);
      await loadFiles();
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-1">
        <Card>
          <h2 className="mb-3 text-sm font-semibold text-zinc-100">Create bucket</h2>
          <form onSubmit={createBucket} className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="bucket-name">Bucket name</label>
              <Input id="bucket-name" value={bucketName} onChange={(e) => setBucketName(e.target.value)} placeholder="e.g. avatars" />
            </div>
            <label className="flex items-center gap-2 text-sm text-zinc-300">
              <input type="checkbox" checked={isPublic} onChange={(e) => setIsPublic(e.target.checked)} />
              Public bucket (download without a key)
            </label>
            <Button type="submit" disabled={creating || !bucketName.trim()}>
              {creating ? 'Creating…' : 'Create bucket'}
            </Button>
          </form>
        </Card>

        <Card>
          <h2 className="mb-3 text-sm font-semibold text-zinc-100">Buckets</h2>
          {loading ? (
            <Spinner label="Loading buckets…" />
          ) : buckets.length === 0 ? (
            <p className="text-sm text-zinc-400">No buckets yet in this project.</p>
          ) : (
            <ul className="space-y-1">
              {buckets.map((b) => (
                <li key={b.name}>
                  <button
                    type="button"
                    onClick={() => setSelected(b.name)}
                    className={`w-full rounded-md px-3 py-2 text-left text-sm ${
                      selected === b.name ? 'bg-emerald-950 text-emerald-200' : 'text-zinc-300 hover:bg-zinc-800'
                    }`}
                  >
                    <span className="font-mono">{b.name}</span>
                    <span className="ml-2 rounded-full bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
                      {b.public ? 'public' : 'private'}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="lg:col-span-2">
        <ErrorBox error={error} />
        {!selected ? (
          <Card>
            <p className="text-sm text-zinc-400">Select a bucket to browse and upload files.</p>
          </Card>
        ) : (
          <div className="space-y-6">
            <Card>
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">
                Upload to <span className="font-mono">{selected}</span>
              </h2>
              {!apiKey && (
                <p className="mb-3 text-sm text-amber-300">
                  A project API key is required to upload. Paste it in the API Docs tab.
                </p>
              )}
              <form onSubmit={upload} className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInput}
                  type="file"
                  className="text-sm text-zinc-300 file:mr-3 file:rounded-md file:border file:border-zinc-700 file:bg-zinc-800 file:px-3 file:py-1.5 file:text-sm file:text-zinc-100"
                />
                <Button type="submit" disabled={uploading || !apiKey}>
                  {uploading ? 'Uploading…' : 'Upload'}
                </Button>
              </form>
              {uploadResult !== null && (
                <pre className="mt-3 overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-200">
                  {JSON.stringify(uploadResult, null, 2)}
                </pre>
              )}
            </Card>

            <Card>
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-zinc-100">
                  Files in <span className="font-mono">{selected}</span>
                </h2>
                <Button variant="secondary" onClick={loadFiles} disabled={filesLoading}>
                  Refresh
                </Button>
              </div>
              <ErrorBox error={filesError} />
              {filesLoading ? (
                <Spinner label="Loading files…" />
              ) : files.length === 0 ? (
                <p className="text-sm text-zinc-400">No files in this bucket yet.</p>
              ) : (
                <ul className="divide-y divide-zinc-800">
                  {files.map((f) => {
                    const name = f.path ?? f.name ?? 'file';
                    const url = `${API_URL}/storage/v1/${ref}/buckets/${selected}/${encodeURIComponent(name)}`;
                    const sizeKb = f.size !== undefined ? (Number(f.size) / 1024).toFixed(1) : null;
                    return (
                      <li key={f.id ?? name} className="flex items-center justify-between gap-3 py-2">
                        <div className="min-w-0">
                          <p className="truncate font-mono text-sm text-zinc-200">{name}</p>
                          <p className="text-xs text-zinc-500">
                            {sizeKb !== null && `${sizeKb} KB`}
                            {sizeKb !== null && f.mime ? ' · ' : ''}
                            {f.mime ?? ''}
                          </p>
                        </div>
                        <a
                          href={url}
                          target="_blank"
                          rel="noreferrer"
                          className="shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-sm text-zinc-100 hover:bg-zinc-700"
                        >
                          Download
                        </a>
                        <Button
                          variant="danger"
                          disabled={deletingFile === name || !apiKey}
                          onClick={() => deleteFile(name)}
                        >
                          Delete
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
              <p className="mt-4 text-xs leading-relaxed text-zinc-500">
                Private buckets require the project API key (or a user JWT) on download; the link
                above works directly for public buckets. Files live on the server disk under
                STORAGE_DIR — on free hosting tiers that disk is ephemeral (see README, Storage
                persistence).
              </p>
            </Card>
          </div>
        )}
      </div>
    </div>
  );
}
