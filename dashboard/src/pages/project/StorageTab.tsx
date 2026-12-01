import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, API_URL, type Bucket, type SignedUrl, type StorageFile, type StoragePolicy } from '../../lib/api';
import { Button, Card, ErrorBox, Input, Spinner, labelCls } from '../../components/ui';

const CHUNKED_THRESHOLD = 1024 * 1024; // files over 1 MB upload via the resumable chunked path
const CHUNK_SIZE = 1024 * 1024; // 1 MB chunks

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
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadResult, setUploadResult] = useState<unknown>(null);
  const [deletingFile, setDeletingFile] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [mimeFilter, setMimeFilter] = useState('');
  const [minSize, setMinSize] = useState('');
  const [maxSize, setMaxSize] = useState('');
  const [policies, setPolicies] = useState<StoragePolicy[]>([]);
  const [policiesError, setPoliciesError] = useState<string | null>(null);
  const [policyRole, setPolicyRole] = useState<'anon' | 'authenticated'>('anon');
  const [policyRead, setPolicyRead] = useState(true);
  const [policyWrite, setPolicyWrite] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [signedUrls, setSignedUrls] = useState<Record<string, SignedUrl>>({});
  const [signingFile, setSigningFile] = useState<string | null>(null);
  const [signedExpiry, setSignedExpiry] = useState('3600');
  const [transformWidth, setTransformWidth] = useState('');
  const [transformFormat, setTransformFormat] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  async function deleteFile(name: string) {
    if (!selected || !apiKey) return;
    setDeletingFile(name);
    setFilesError(null);
    try {
      await api(`/storage/v1/${ref}/buckets/${selected}/${encodeURIComponent(name)}`, {
        method: 'DELETE',
        apiKey,
        console: false,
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
    // key — an console JWT is rejected with 401 "invalid api key or token".
    if (!apiKey) {
      setFilesError('A project API key is required to list files (the console JWT is rejected here). Paste it in the API Docs tab.');
      return;
    }
    setFilesLoading(true);
    setFilesError(null);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('search', search.trim());
      if (mimeFilter.trim()) params.set('mime', mimeFilter.trim());
      if (minSize.trim()) params.set('min_size', minSize.trim());
      if (maxSize.trim()) params.set('max_size', maxSize.trim());
      const qs = params.toString();
      const list = await api<StorageFile[] | { files: StorageFile[] }>(
        `/storage/v1/${ref}/buckets/${selected}/files${qs ? `?${qs}` : ''}`,
        { apiKey, console: false },
      );
      setFiles(Array.isArray(list) ? list : list.files ?? []);
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : 'Failed to list files');
    } finally {
      setFilesLoading(false);
    }
  }, [ref, selected, apiKey, search, mimeFilter, minSize, maxSize]);

  const loadPolicies = useCallback(async () => {
    if (!selected) return;
    setPoliciesError(null);
    try {
      const list = await api<StoragePolicy[]>(`/storage/v1/${ref}/buckets/${selected}/policies`);
      setPolicies(list);
    } catch (err) {
      setPoliciesError(err instanceof Error ? err.message : 'Failed to load storage policies');
    }
  }, [ref, selected]);

  useEffect(() => {
    if (selected) loadPolicies();
  }, [selected, loadPolicies]);

  async function savePolicy(e: FormEvent) {
    e.preventDefault();
    if (!selected) return;
    setSavingPolicy(true);
    setPoliciesError(null);
    try {
      await api(`/storage/v1/${ref}/buckets/${selected}/policies`, {
        method: 'POST',
        body: { role: policyRole, can_read: policyRead, can_write: policyWrite },
      });
      await loadPolicies();
    } catch (err) {
      setPoliciesError(err instanceof Error ? err.message : 'Failed to save policy');
    } finally {
      setSavingPolicy(false);
    }
  }

  async function deletePolicy(id: string) {
    if (!selected) return;
    setPoliciesError(null);
    try {
      await api(`/storage/v1/${ref}/buckets/${selected}/policies/${id}`, { method: 'DELETE' });
      await loadPolicies();
    } catch (err) {
      setPoliciesError(err instanceof Error ? err.message : 'Failed to delete policy');
    }
  }

  async function createSignedUrl(name: string) {
    if (!selected || !apiKey) return;
    setSigningFile(name);
    setFilesError(null);
    try {
      const res = await api<SignedUrl>(
        `/storage/v1/${ref}/buckets/${selected}/signed-url`,
        { method: 'POST', apiKey, console: false, body: { path: name, expires_in: Number(signedExpiry) || 3600 } },
      );
      setSignedUrls((prev) => ({ ...prev, [name]: res }));
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : 'Failed to create signed URL');
    } finally {
      setSigningFile(null);
    }
  }

  /** Chunked (resumable) upload: init, upload each chunk, complete. Progress is real. */
  async function uploadChunked(file: File, bucket: string): Promise<unknown> {
    if (!apiKey) throw new Error('A project API key is required to upload.');
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    const init = await api<{ upload_id: string }>(
      `/storage/v1/${ref}/buckets/${bucket}/resumable/init`,
      {
        method: 'POST',
        apiKey,
        console: false,
        body: { path: file.name, total_size: file.size, total_chunks: totalChunks, chunk_size: CHUNK_SIZE, mime: file.type || undefined },
      },
    );
    const uploadId = init.upload_id;
    // Resume support: ask the server which chunks are already stored.
    const status = await api<{ missing_chunks: number[] }>(
      `/storage/v1/${ref}/buckets/${bucket}/resumable/${uploadId}`,
      { apiKey, console: false },
    );
    const missing = new Set(status.missing_chunks);
    let done = totalChunks - missing.size;
    setUploadProgress(Math.round((done / totalChunks) * 100));
    for (let i = 0; i < totalChunks; i++) {
      if (!missing.has(i)) continue;
      const chunk = file.slice(i * CHUNK_SIZE, Math.min(file.size, (i + 1) * CHUNK_SIZE));
      const res = await fetch(`${API_URL}/storage/v1/${ref}/buckets/${bucket}/resumable/${uploadId}/chunk/${i}`, {
        method: 'POST',
        headers: { apikey: apiKey, 'Content-Type': 'application/octet-stream' },
        body: chunk,
      });
      if (!res.ok) {
        let msg = `Chunk ${i} failed (${res.status})`;
        try {
          const body = await res.json();
          if (body && typeof body.error === 'string') msg = body.error;
        } catch { /* ignore */ }
        throw new Error(msg);
      }
      done += 1;
      setUploadProgress(Math.round((done / totalChunks) * 100));
    }
    const result = await api(
      `/storage/v1/${ref}/buckets/${bucket}/resumable/${uploadId}/complete`,
      { method: 'POST', apiKey, console: false },
    );
    return result;
  }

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
    setUploading(true);
    setUploadProgress(null);
    setFilesError(null);
    setUploadResult(null);
    try {
      let res: unknown;
      if (file.size > CHUNKED_THRESHOLD) {
        // Files over 1 MB go through the resumable chunked path (real
        // per-chunk progress; a failed chunk can be resumed server-side).
        res = await uploadChunked(file, selected);
      } else {
        const form = new FormData();
        form.append('file', file);
        res = await api<{ path: string; url: string }>(
          `/storage/v1/${ref}/buckets/${selected}/upload`,
          { method: 'POST', apiKey, console: false, body: form, form: true },
        );
      }
      setUploadResult(res);
      await loadFiles();
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
      setUploadProgress(null);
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
              {uploadProgress !== null && (
                <div className="mt-3">
                  <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
                    <div className="h-full bg-emerald-500 transition-all" style={{ width: `${uploadProgress}%` }} />
                  </div>
                  <p className="mt-1 text-xs text-zinc-400">Resumable upload: {uploadProgress}% (chunks of 1 MB)</p>
                </div>
              )}
              <p className="mt-3 text-xs leading-relaxed text-zinc-500">
                Files over 1 MB upload through the resumable chunked path (init → chunks →
                complete) with real per-chunk progress; smaller files use a single multipart
                upload.
              </p>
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
              <div className="mb-3 grid grid-cols-2 gap-2 md:grid-cols-4">
                <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by name…" />
                <Input value={mimeFilter} onChange={(e) => setMimeFilter(e.target.value)} placeholder="MIME, e.g. image/png" />
                <Input value={minSize} onChange={(e) => setMinSize(e.target.value)} placeholder="Min size (bytes)" inputMode="numeric" />
                <Input value={maxSize} onChange={(e) => setMaxSize(e.target.value)} placeholder="Max size (bytes)" inputMode="numeric" />
              </div>
              <div className="mb-3 flex flex-wrap items-end gap-2 rounded-md border border-zinc-800 bg-zinc-950 p-3">
                <div>
                  <label className={labelCls} htmlFor="tf-width">Image width (px)</label>
                  <Input id="tf-width" value={transformWidth} onChange={(e) => setTransformWidth(e.target.value)} placeholder="e.g. 200" inputMode="numeric" />
                </div>
                <div>
                  <label className={labelCls} htmlFor="tf-format">Image format</label>
                  <select
                    id="tf-format"
                    value={transformFormat}
                    onChange={(e) => setTransformFormat(e.target.value)}
                    className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-100"
                  >
                    <option value="">Original</option>
                    <option value="webp">webp</option>
                    <option value="jpeg">jpeg</option>
                    <option value="png">png</option>
                  </select>
                </div>
                <div>
                  <label className={labelCls} htmlFor="signed-expiry">Signed URL expiry (seconds)</label>
                  <Input id="signed-expiry" value={signedExpiry} onChange={(e) => setSignedExpiry(e.target.value)} placeholder="3600" inputMode="numeric" />
                </div>
                <p className="text-xs text-zinc-500">
                  Applies to image downloads below (resize via sharp, cached server-side).
                </p>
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
                    const tf = new URLSearchParams();
                    if (transformWidth.trim()) tf.set('width', transformWidth.trim());
                    if (transformFormat) tf.set('format', transformFormat);
                    const tfQs = tf.toString();
                    const url = `${API_URL}/storage/v1/${ref}/buckets/${selected}/${encodeURIComponent(name)}${tfQs ? `?${tfQs}` : ''}`;
                    const sizeKb = f.size !== undefined ? (Number(f.size) / 1024).toFixed(1) : null;
                    const signed = signedUrls[name];
                    return (
                      <li key={f.id ?? name} className="flex flex-col gap-2 py-2">
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="truncate font-mono text-sm text-zinc-200">{name}</p>
                            <p className="text-xs text-zinc-500">
                              {sizeKb !== null && `${sizeKb} KB`}
                              {sizeKb !== null && f.mime ? ' · ' : ''}
                              {f.mime ?? ''}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <a
                              href={url}
                              target="_blank"
                              rel="noreferrer"
                              className="rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-sm text-zinc-100 hover:bg-zinc-700"
                            >
                              Download
                            </a>
                            <Button
                              variant="secondary"
                              disabled={signingFile === name || !apiKey}
                              onClick={() => createSignedUrl(name)}
                            >
                              {signingFile === name ? 'Signing…' : 'Signed URL'}
                            </Button>
                            <Button
                              variant="danger"
                              disabled={deletingFile === name || !apiKey}
                              onClick={() => deleteFile(name)}
                            >
                              Delete
                            </Button>
                          </div>
                        </div>
                        {signed && (
                          <div className="rounded-md border border-zinc-800 bg-zinc-950 p-2">
                            <p className="text-xs text-zinc-400">
                              Signed URL (expires {new Date(signed.expires_at).toLocaleString()}):
                            </p>
                            <a href={`${API_URL}${signed.signed_url}`} target="_blank" rel="noreferrer" className="break-all font-mono text-xs text-emerald-300">
                              {signed.signed_url}
                            </a>
                          </div>
                        )}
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

            <Card>
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">
                Storage policies for <span className="font-mono">{selected}</span>
              </h2>
              <ErrorBox error={policiesError} />
              {policies.length === 0 ? (
                <p className="text-sm text-zinc-400">
                  No policies yet — the bucket default applies (public buckets are readable by
                  anyone, private buckets require a project key or user JWT).
                </p>
              ) : (
                <ul className="mb-3 divide-y divide-zinc-800">
                  {policies.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-3 py-2">
                      <p className="font-mono text-sm text-zinc-200">
                        {p.role}
                        <span className="ml-2 text-xs text-zinc-400">
                          read: {p.can_read ? 'allow' : 'deny'} · write: {p.can_write ? 'allow' : 'deny'}
                        </span>
                      </p>
                      <Button variant="danger" onClick={() => deletePolicy(p.id)}>
                        Delete
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <form onSubmit={savePolicy} className="flex flex-wrap items-end gap-2">
                <div>
                  <label className={labelCls} htmlFor="policy-role">Role</label>
                  <select
                    id="policy-role"
                    value={policyRole}
                    onChange={(e) => setPolicyRole(e.target.value as 'anon' | 'authenticated')}
                    className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-100"
                  >
                    <option value="anon">anon</option>
                    <option value="authenticated">authenticated</option>
                  </select>
                </div>
                <label className="flex items-center gap-2 text-sm text-zinc-300">
                  <input type="checkbox" checked={policyRead} onChange={(e) => setPolicyRead(e.target.checked)} />
                  Can read
                </label>
                <label className="flex items-center gap-2 text-sm text-zinc-300">
                  <input type="checkbox" checked={policyWrite} onChange={(e) => setPolicyWrite(e.target.checked)} />
                  Can write
                </label>
                <Button type="submit" disabled={savingPolicy}>
                  {savingPolicy ? 'Saving…' : 'Save policy'}
                </Button>
              </form>
              <p className="mt-3 text-xs leading-relaxed text-zinc-500">
                A policy overrides the bucket default for that role: deny read blocks even public
                downloads for that role, allow read opens a private bucket to that role. The
                project API key and console JWT always bypass policies.
              </p>
            </Card>
          </div>
        )}
      </div>
    </div>
  );
}
