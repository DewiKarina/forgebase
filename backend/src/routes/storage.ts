import type { FastifyInstance, FastifyRequest } from "fastify";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import { pipeline } from "stream/promises";
import { Transform } from "stream";
import sharp from "sharp";
import { pool } from "../db";
import {
  requireConsoleUser,
  requireConsoleProject,
  requireProjectAccess,
  getProjectByRef,
  type ProjectIdentity,
  type ProjectRole,
} from "../auth";
import { badRequest, notFound, unauthorized, ApiError } from "../util";
import { config, assertStorageReady } from "../env";

export function bucketDir(ref: string, bucket: string): string {
  return path.join(config.storageDir, ref, bucket);
}

// ---- Storage drivers (Fase 1 item 4) ----
// Two backends behind one interface; routes never touch fs/http for
// objects directly, so switching STORAGE_DRIVER=disk|s3 changes where
// bytes live without touching any route. Metadata (forge.files) stays
// in Postgres for both drivers, so listing/filtering is identical.
//   disk: files under STORAGE_DIR/<ref>/<bucket>/<path> (see env.ts
//     assertStorageReady(): production refuses to start unless the
//     dir is declared a persistent volume).
//   s3:   objects at s3://<S3_BUCKET>/<ref>/<bucket>/<path> via raw
//     HTTPS + AWS Signature V4 (Node crypto only — no new dependency).
//     Works with AWS S3, MinIO, Cloudflare R2 and any S3-compatible
//     endpoint. Upload/download/delete/list are covered; multipart
//     upload is NOT implemented (single PUT, same 50 MiB cap as the
//     multipart route).

export interface StoredObject {
  stream: NodeJS.ReadableStream;
  size: number;
  etag?: string;
}

export interface StorageDriver {
  put(
    ref: string,
    bucket: string,
    relPath: string,
    body: Buffer | NodeJS.ReadableStream,
    mime: string,
  ): Promise<number>;
  get(ref: string, bucket: string, relPath: string): Promise<StoredObject | null>;
  getBuffer(ref: string, bucket: string, relPath: string): Promise<Buffer | null>;
  exists(ref: string, bucket: string, relPath: string): Promise<boolean>;
  remove(ref: string, bucket: string, relPath: string): Promise<void>;
  list(
    ref: string,
    bucket: string,
    prefix: string,
  ): Promise<Array<{ key: string; size: number }>>;
}

/** S3 object key for a stored file. */
export function s3Key(ref: string, bucket: string, relPath: string): string {
  return `${ref}/${bucket}/${relPath}`;
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const diskDriver: StorageDriver = {
  async put(ref, bucket, relPath, body, _mime) {
    const target = path.join(bucketDir(ref, bucket), relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (Buffer.isBuffer(body)) {
      fs.writeFileSync(target, body);
    } else {
      await pipeline(body, fs.createWriteStream(target));
    }
    return fs.statSync(target).size;
  },
  async get(ref, bucket, relPath) {
    const abs = path.join(bucketDir(ref, bucket), relPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    const stat = fs.statSync(abs);
    return {
      stream: fs.createReadStream(abs),
      size: stat.size,
      etag: `"${stat.size}-${Math.floor(stat.mtimeMs)}"`,
    };
  },
  async getBuffer(ref, bucket, relPath) {
    const abs = path.join(bucketDir(ref, bucket), relPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    return fs.readFileSync(abs);
  },
  async exists(ref, bucket, relPath) {
    const abs = path.join(bucketDir(ref, bucket), relPath);
    return fs.existsSync(abs) && fs.statSync(abs).isFile();
  },
  async remove(ref, bucket, relPath) {
    const abs = path.join(bucketDir(ref, bucket), relPath);
    if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
  },
  async list(ref, bucket, prefix) {
    const dir = bucketDir(ref, bucket);
    const out: Array<{ key: string; size: number }> = [];
    const walk = (d: string, rel: string): void => {
      if (!fs.existsSync(d)) return;
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(path.join(d, entry.name), childRel);
        else if (entry.isFile() && childRel.startsWith(prefix)) {
          out.push({ key: childRel, size: fs.statSync(path.join(d, entry.name)).size });
        }
      }
    };
    walk(dir, "");
    return out.sort((a, b) => (a.key < b.key ? -1 : 1));
  },
};

// ---- Minimal S3-compatible client (outgoing) ----

function s3ObjectUrl(key: string): string {
  const endpoint = new URL(config.s3Endpoint);
  const encodedKey = key
    .split("/")
    .map((seg) =>
      encodeURIComponent(seg).replace(/[!'()*]/g, (c) =>
        `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
  if (config.s3ForcePathStyle) {
    return `${config.s3Endpoint}/${config.s3Bucket}/${encodedKey}`;
  }
  return `${endpoint.protocol}//${config.s3Bucket}.${endpoint.host}/${encodedKey}`;
}

function s3BucketUrl(query = ""): string {
  const endpoint = new URL(config.s3Endpoint);
  if (config.s3ForcePathStyle) {
    return `${config.s3Endpoint}/${config.s3Bucket}${query}`;
  }
  return `${endpoint.protocol}//${config.s3Bucket}.${endpoint.host}/${query ? query.slice(1) : ""}`;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

/**
 * Sign + send one S3 request. Resolves with the raw response (body NOT
 * consumed) so callers can stream downloads. Throws on transport
 * errors; HTTP error statuses are the caller's job to check.
 */
function s3RawRequest(
  method: string,
  url: string,
  body?: Buffer,
  contentType?: string,
): Promise<http.IncomingMessage> {
  const parsed = new URL(url);
  const payloadHash = crypto
    .createHash("sha256")
    .update(body || Buffer.alloc(0))
    .digest("hex");
  const now = new Date();
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host: parsed.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (contentType) headers["content-type"] = contentType;
  if (body) headers["content-length"] = String(body.length);
  const signedHeaders = Object.keys(headers).sort();
  const canonicalUri = parsed.pathname
    .split("/")
    .map((seg) =>
      encodeURIComponent(decodeURIComponent(seg)).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
  const params = new URLSearchParams(parsed.search);
  const pairs: Array<[string, string]> = [];
  params.forEach((v, k) => pairs.push([k, v]));
  pairs.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
  );
  const enc = (s: string) =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) =>
      `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const canonicalQuery = pairs.map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const canonicalHeaders =
    signedHeaders.map((h) => `${h}:${headers[h].trim().replace(/\s+/g, " ")}`).join("\n") +
    "\n";
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${config.s3Region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    crypto.createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");
  const kSigning = hmacSha256(
    hmacSha256(
      hmacSha256(hmacSha256(`AWS4${config.s3SecretKey}`, dateStamp), config.s3Region),
      "s3",
    ),
    "aws4_request",
  );
  const signature = crypto
    .createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");
  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${config.s3AccessKey}/${scope}, ` +
    `SignedHeaders=${signedHeaders.join(";")}, Signature=${signature}`;

  const isHttps = parsed.protocol === "https:";
  const requestFn = isHttps ? https.request : http.request;
  return new Promise((resolve, reject) => {
    const req = requestFn(
      {
        method,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        headers,
      },
      (res) => resolve(res),
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function s3ErrorText(res: http.IncomingMessage): Promise<string> {
  const body = await streamToBuffer(res);
  return body.toString("utf8").slice(0, 500);
}

const s3Driver: StorageDriver = {
  async put(ref, bucket, relPath, body, mime) {
    const data = Buffer.isBuffer(body) ? body : await streamToBuffer(body);
    const res = await s3RawRequest(
      "PUT",
      s3ObjectUrl(s3Key(ref, bucket, relPath)),
      data,
      mime,
    );
    if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
      await streamToBuffer(res);
      return data.length;
    }
    throw new Error(
      `S3 PutObject failed (${res.statusCode}): ${await s3ErrorText(res)}`,
    );
  },
  async get(ref, bucket, relPath) {
    const res = await s3RawRequest("GET", s3ObjectUrl(s3Key(ref, bucket, relPath)));
    if (res.statusCode === 404) {
      await streamToBuffer(res);
      return null;
    }
    if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(
        `S3 GetObject failed (${res.statusCode}): ${await s3ErrorText(res)}`,
      );
    }
    const etag = res.headers.etag;
    return {
      stream: res,
      size: Number(res.headers["content-length"] || 0),
      etag: typeof etag === "string" ? etag : undefined,
    };
  },
  async getBuffer(ref, bucket, relPath) {
    const obj = await this.get(ref, bucket, relPath);
    if (!obj) return null;
    return streamToBuffer(obj.stream);
  },
  async exists(ref, bucket, relPath) {
    const res = await s3RawRequest("HEAD", s3ObjectUrl(s3Key(ref, bucket, relPath)));
    await streamToBuffer(res);
    if (res.statusCode === 404) return false;
    if (res.statusCode === 200) return true;
    throw new Error(`S3 HeadObject failed (${res.statusCode})`);
  },
  async remove(ref, bucket, relPath) {
    const res = await s3RawRequest("DELETE", s3ObjectUrl(s3Key(ref, bucket, relPath)));
    await streamToBuffer(res);
    if (
      res.statusCode === 200 ||
      res.statusCode === 204 ||
      res.statusCode === 404
    ) {
      return;
    }
    throw new Error(`S3 DeleteObject failed (${res.statusCode})`);
  },
  async list(ref, bucket, prefix) {
    const query =
      `?list-type=2&prefix=${encodeURIComponent(`${ref}/${bucket}/${prefix}`)}&max-keys=1000`;
    const res = await s3RawRequest("GET", s3BucketUrl(query));
    const body = (await streamToBuffer(res)).toString("utf8");
    if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`S3 ListObjectsV2 failed (${res.statusCode}): ${body.slice(0, 500)}`);
    }
    const out: Array<{ key: string; size: number }> = [];
    const re = /<Contents>[\s\S]*?<Key>([^<]*)<\/Key>[\s\S]*?<Size>(\d+)<\/Size>/g;
    let m: RegExpExecArray | null;
    const base = `${ref}/${bucket}/`;
    while ((m = re.exec(body)) !== null) {
      const fullKey = decodeURIComponent(m[1]);
      if (fullKey.startsWith(base)) {
        out.push({ key: fullKey.slice(base.length), size: Number(m[2]) });
      }
    }
    return out;
  },
};

/** The active storage backend, selected by STORAGE_DRIVER / S3_BUCKET. */
export const storage: StorageDriver =
  config.storageDriver === "s3" ? s3Driver : diskDriver;

/**
 * Image-transform cache dir. It is a cache (regenerable), so with the
 * S3 driver it lives in the OS temp dir, not in STORAGE_DIR.
 */
export function transformCacheDir(ref: string): string {
  if (config.storageDriver === "s3") {
    return path.join(os.tmpdir(), "forgebase-transform-cache", ref);
  }
  return path.join(config.storageDir, ref, ".transform-cache");
}

/** Sanitize an uploaded filename / path: no traversal, no absolute paths. */
export function safeRelPath(input: string): string {
  const parts = input.split("/").filter((p) => p && p !== "." && p !== "..");
  if (parts.length === 0) throw badRequest("invalid file path");
  for (const p of parts) {
    if (p.includes("\0")) throw badRequest("invalid file path");
  }
  return parts.join("/");
}

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".txt": "text/plain",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};
export function mimeFor(filename: string): string {
  return MIME[path.extname(filename).toLowerCase()] || "application/octet-stream";
}

export function forbidden(msg = "forbidden"): ApiError {
  return new ApiError(403, msg);
}

// ---- Upload size limits + overwrite (Fase 2 item 12) ----
// One effective limit per bucket, enforced on EVERY upload path
// (single multipart upload, resumable init/complete, S3 PutObject).
// Resolution order — bucket column, then project setting, then default:
//   bucket.max_upload_bytes (migration 018): 0 = unlimited (explicit),
//     N > 0 = at most N bytes for this bucket, null = inherit.
//   project settings max_upload_bytes (migration 011, jsonb on
//     forge.projects): same 0 = unlimited semantics, null = inherit.
//   neither set: DEFAULT_MAX_UPLOAD_BYTES (50 MiB — the same ceiling
//     as the multipart plugin's fileSize cap in src/index.ts).
// Null therefore means "inherit / default", NEVER "unlimited": a
// bucket is unbounded only when someone explicitly stores 0.
// Infinity is the in-code representation of "unlimited".

/** Default ceiling when neither bucket nor project sets a limit. */
export const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** Largest limit a bucket or project may set (10 GiB). */
export const MAX_UPLOAD_BYTES_CAP = 10 * 1024 * 1024 * 1024;

/**
 * Resolve the effective limit from a bucket value and a project
 * value (each: number|null|undefined). Returns bytes, or Infinity
 * when either level explicitly opts into unlimited (0).
 */
export function resolveUploadLimit(
  bucketMax: number | null | undefined,
  projectMax: number | null | undefined,
): number {
  if (bucketMax === 0 || projectMax === 0) return Number.POSITIVE_INFINITY;
  if (typeof bucketMax === "number" && bucketMax > 0) return bucketMax;
  if (typeof projectMax === "number" && projectMax > 0) return projectMax;
  return DEFAULT_MAX_UPLOAD_BYTES;
}

/**
 * Effective upload limit for one bucket (bytes, or Infinity for an
 * explicitly unlimited bucket/project). Never throws: a missing
 * bucket row or a pre-018 database falls back to the default.
 */
export async function getBucketUploadLimit(
  ref: string,
  bucket: string,
): Promise<number> {
  try {
    const { rows } = await pool.query(
      `SELECT b.max_upload_bytes AS bucket_max,
              (p.settings ->> 'max_upload_bytes')::bigint AS project_max
         FROM forge.buckets b
         LEFT JOIN forge.projects p ON p.ref = b.project_ref
        WHERE b.project_ref = $1 AND b.name = $2`,
      [ref, bucket],
    );
    if (rows.length === 0) return DEFAULT_MAX_UPLOAD_BYTES;
    return resolveUploadLimit(
      rows[0].bucket_max === null ? null : Number(rows[0].bucket_max),
      rows[0].project_max === null ? null : Number(rows[0].project_max),
    );
  } catch {
    return DEFAULT_MAX_UPLOAD_BYTES;
  }
}

/** 400 error for an upload that exceeds the effective bucket limit.
 * (Fase 1 contract: oversize was 400; Fase 2 keeps 400 — only the
 * enforcement coverage changed, not the status.) */
export function uploadSizeError(limit: number, actual: number): ApiError {
  return new ApiError(
    400,
    `upload of ${actual} bytes exceeds the max upload size of ${limit} bytes for this bucket`,
  );
}

/**
 * Validate a max_upload_bytes value from a bucket create / PATCH /
 * project-settings body: null (inherit/default), 0 (explicitly
 * unlimited), or an integer 1..MAX_UPLOAD_BYTES_CAP. Throws 400.
 */
export function validateMaxUploadBytes(value: unknown): number | null {
  if (value === null) return null;
  if (
    !Number.isInteger(value) ||
    (value as number) < 0 ||
    (value as number) > MAX_UPLOAD_BYTES_CAP
  ) {
    throw badRequest(
      `max_upload_bytes must be null (inherit), 0 (unlimited) or an integer between 1 and ${MAX_UPLOAD_BYTES_CAP}`,
    );
  }
  return value as number;
}

/**
 * No-clobber name resolution (shared by the single-upload route and
 * resumable completion): returns `filename` when free, otherwise the
 * first free `base-2.ext`, `base-3.ext`, ... — driver-agnostic, so it
 * works on disk and on S3 alike.
 */
export async function resolveFreePath(
  ref: string,
  bucket: string,
  filename: string,
): Promise<string> {
  let rel = filename;
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let n = 2;
  while (await storage.exists(ref, bucket, rel)) {
    rel = `${base}-${n++}${ext}`;
  }
  return rel;
}

/**
 * Wrap a readable upload stream so it errors (400) as soon as more
 * than `limit` bytes have been read — the bytes already streamed to
 * the driver are a partial file the caller must delete (the routes
 * do), but nothing is ever committed as a complete file above the
 * limit. With an unlimited limit the source is passed through
 * untouched. The source is destroyed on oversize so a multipart
 * upload stops reading from the client.
 */
export function cappedStream(
  source: NodeJS.ReadableStream,
  limit: number,
  label: string,
): NodeJS.ReadableStream {
  if (!Number.isFinite(limit)) return source;
  let seen = 0;
  const cap = new Transform({
    transform(chunk: Buffer, _enc: string, cb: (err?: Error | null, data?: Buffer) => void) {
      seen += chunk.length;
      if (seen > limit) {
        const err = uploadSizeError(limit, seen);
        (source as NodeJS.ReadStream).destroy?.();
        cb(err);
        return;
      }
      cb(null, chunk);
    },
  });
  return (source as NodeJS.ReadStream).pipe(cap);
}

// ---- 3.2 Storage policies (shared with storageExtras.ts) ----

export interface StoragePolicyRow {
  id: string;
  role: string;
  can_read: boolean;
  can_write: boolean;
}

export async function getStoragePolicy(
  ref: string,
  bucket: string,
  role: string,
): Promise<StoragePolicyRow | null> {
  const { rows } = await pool.query(
    `SELECT id, role, can_read, can_write FROM forge.storage_policies
      WHERE project_ref = $1 AND bucket = $2 AND role = $3`,
    [ref, bucket, role],
  );
  return rows[0] || null;
}

/**
 * Resolve the caller's project role without throwing when no credentials
 * are sent (role "anon"). When credentials ARE sent but invalid, the
 * 401 from requireProjectAccess is rethrown — an invalid key must not
 * silently degrade to anon.
 */
export async function resolveRoleOptional(
  req: FastifyRequest,
  ref: string,
): Promise<{ project: ProjectIdentity; role: ProjectRole }> {
  const hasAuth =
    Boolean(req.headers["apikey"]) || Boolean(req.headers.authorization);
  if (!hasAuth) {
    return { project: await getProjectByRef(ref), role: "anon" };
  }
  return requireProjectAccess(req, ref);
}

// ---- 3.7 Signed URLs (shared with storageExtras.ts) ----
// Token = HMAC-SHA256 over "ref\nbucket\npath\nexpires", keyed with the
// project's per-project JWT secret. The key is never returned by any API.

export function signSignedUrl(
  project: ProjectIdentity,
  bucket: string,
  filePath: string,
  expires: number,
): string {
  return crypto
    .createHmac("sha256", project.jwtSecret)
    .update(`${project.ref}\n${bucket}\n${filePath}\n${expires}`, "utf8")
    .digest("hex");
}

export function verifySignedUrl(
  project: ProjectIdentity,
  bucket: string,
  filePath: string,
  token: string,
  expires: number,
): boolean {
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  if (Math.floor(Date.now() / 1000) > expires) return false;
  const expected = signSignedUrl(project, bucket, filePath, expires);
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- 3.3 Image transformations ----

const TRANSFORMABLE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml",
]);
const TRANSFORM_FORMATS: Record<string, string> = {
  webp: "image/webp",
  jpeg: "image/jpeg",
  png: "image/png",
};

interface TransformParams {
  width?: number;
  height?: number;
  format?: keyof typeof TRANSFORM_FORMATS;
}

function parseTransformParams(query: Record<string, unknown>): TransformParams | null {
  const hasAny =
    query.width !== undefined || query.height !== undefined || query.format !== undefined;
  if (!hasAny) return null;
  const params: TransformParams = {};
  if (query.width !== undefined) {
    const w = Number(query.width);
    if (!Number.isInteger(w) || w < 1 || w > 4096) {
      throw badRequest("width must be an integer between 1 and 4096");
    }
    params.width = w;
  }
  if (query.height !== undefined) {
    const h = Number(query.height);
    if (!Number.isInteger(h) || h < 1 || h > 4096) {
      throw badRequest("height must be an integer between 1 and 4096");
    }
    params.height = h;
  }
  if (query.format !== undefined) {
    const f = String(query.format).toLowerCase();
    if (!(f in TRANSFORM_FORMATS)) {
      throw badRequest("format must be webp, jpeg or png");
    }
    params.format = f as keyof typeof TRANSFORM_FORMATS;
  }
  return params;
}

export function registerStorageRoutes(app: FastifyInstance): void {
  // Startup storage check (Fase 1 item 4): proves STORAGE_DIR is
  // writable and, in production with the disk driver, refuses to start
  // unless the dir is declared a persistent volume. Throws here abort
  // main() before the server listens. See env.ts assertStorageReady().
  assertStorageReady();

  // POST /storage/v1/:ref/buckets (console) {name, public, max_upload_bytes?} — create bucket
  // max_upload_bytes (Fase 2 item 12): null = inherit the project
  // setting / 50 MiB default, 0 = explicitly unlimited, N > 0 = at most
  // N bytes for this bucket on every upload path.
  app.post("/storage/v1/:ref/buckets", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isValidIdent(body.name)) throw badRequest("invalid bucket name (only [a-z0-9_])");
    const name = body.name as string;
    const isPublic = body.public === true;
    const maxUploadBytes =
      body.max_upload_bytes === undefined
        ? null
        : validateMaxUploadBytes(body.max_upload_bytes);
    const { rows } = await pool.query(
      "SELECT 1 FROM forge.buckets WHERE project_ref = $1 AND name = $2",
      [ref, name],
    );
    if (rows.length > 0) throw badRequest(`bucket already exists: ${name}`);
    const created = await pool.query(
      "INSERT INTO forge.buckets (project_ref, name, public, max_upload_bytes) VALUES ($1,$2,$3,$4) RETURNING id, project_ref, name, public, max_upload_bytes, created_at",
      [ref, name, isPublic, maxUploadBytes],
    );
    // Disk driver only: the S3 driver needs no local directory (the
    // bucket already exists on the S3 side, configured via S3_BUCKET).
    if (config.storageDriver === "disk") {
      fs.mkdirSync(bucketDir(ref, name), { recursive: true });
    }
    return reply.code(201).send(created.rows[0]);
  });

  // GET /storage/v1/:ref/buckets (console) — list buckets
  app.get("/storage/v1/:ref/buckets", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT id, project_ref, name, public, max_upload_bytes, created_at FROM forge.buckets WHERE project_ref = $1 ORDER BY created_at",
      [ref],
    );
    return rows;
  });

  // PATCH /storage/v1/:ref/buckets/:bucket (console)
  // {public?, max_upload_bytes?} — partial update; max_upload_bytes
  // null reverts the bucket to inherit (project setting / 50 MiB
  // default), 0 makes it explicitly unlimited. A lowered limit applies
  // to uploads started after the change; a resumable upload already
  // in flight is re-checked against the new limit at completion.
  app.patch("/storage/v1/:ref/buckets/:bucket", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const sets: string[] = [];
    const values: unknown[] = [ref, bucket];
    if (body.public !== undefined) {
      if (typeof body.public !== "boolean") throw badRequest("public must be a boolean");
      values.push(body.public);
      sets.push(`public = $${values.length}`);
    }
    if (body.max_upload_bytes !== undefined) {
      values.push(validateMaxUploadBytes(body.max_upload_bytes));
      sets.push(`max_upload_bytes = $${values.length}`);
    }
    if (sets.length === 0) throw badRequest("no known fields in request body");
    const { rows } = await pool.query(
      `UPDATE forge.buckets SET ${sets.join(", ")} WHERE project_ref = $1 AND name = $2
       RETURNING id, project_ref, name, public, max_upload_bytes, created_at`,
      values,
    );
    if (rows.length === 0) throw notFound(`bucket not found: ${bucket}`);
    return reply.send(rows[0]);
  });

  // POST /storage/v1/:ref/buckets/:bucket/upload (api key, multipart field `file`)
  // ?overwrite=true — replace an existing file of the same name instead
  // of the default no-clobber behaviour (hello.txt, hello-2.txt, ...).
  // Size limit (Fase 2 item 12): the bucket's effective limit
  // (bucket max_upload_bytes -> project setting -> 50 MiB default;
  // 0 = explicitly unlimited). Enforced on the file stream itself
  // (cappedStream below), NOT on the request Content-Length: the
  // upload is multipart, so Content-Length measures the whole
  // envelope (headers + boundaries), not the file. An oversized
  // upload answers 400 and no complete file is stored (a partial
  // file left behind by the aborted stream is deleted).
  app.post("/storage/v1/:ref/buckets/:bucket/upload", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    const access = await requireProjectAccess(req, ref);
    const b = await pool.query(
      "SELECT 1 FROM forge.buckets WHERE project_ref = $1 AND name = $2",
      [ref, bucket],
    );
    if (b.rows.length === 0) throw notFound(`bucket not found: ${bucket}`);
    // 3.2: a storage policy can deny writes for anon / authenticated roles.
    if (access.role !== "service") {
      const policy = await getStoragePolicy(ref, bucket, access.role);
      if (policy && !policy.can_write) {
        throw forbidden(`storage policy denies ${access.role} writes to bucket ${bucket}`);
      }
    }
    const limit = await getBucketUploadLimit(ref, bucket);
    const data = await req.file();
    if (!data) throw badRequest("multipart field 'file' required");
    const filename = safeRelPath(path.basename(data.filename || "file"));
    const query = req.query as Record<string, string | undefined>;
    const overwrite = query.overwrite === "true";
    // Overwrite off (default): resolve a free name (hello.txt ->
    // hello-2.txt). Overwrite on: the same path, the old bytes are
    // replaced by storage.put + the files upsert below.
    const rel = overwrite
      ? filename
      : await resolveFreePath(ref, bucket, filename);
    const mime = data.mimetype || mimeFor(filename);
    let size: number;
    try {
      size = await storage.put(
        ref,
        bucket,
        rel,
        cappedStream(data.file, limit, filename),
        mime,
      );
    } catch (err) {
      // An aborted (oversized) stream can leave a partial file behind
      // in the driver; it must never look like a completed upload.
      await storage.remove(ref, bucket, rel).catch(() => undefined);
      throw err;
    }
    await pool.query(
      `INSERT INTO forge.files (project_ref, bucket, path, size, mime)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (project_ref, bucket, path) DO UPDATE SET size = EXCLUDED.size, mime = EXCLUDED.mime`,
      [ref, bucket, rel, size, mime],
    );
    return reply.code(201).send({
      path: rel,
      url: `/storage/v1/${ref}/buckets/${bucket}/${encodeURIComponent(rel)}`,
      size,
      mime,
    });
  });

  // GET /storage/v1/:ref/buckets/:bucket/files (api key) — list files
  // 3.8 filters: ?search= (substring on path), ?mime=, ?min_size=, ?max_size=
  app.get("/storage/v1/:ref/buckets/:bucket/files", async (req) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    const access = await requireProjectAccess(req, ref);
    const query = req.query as Record<string, string | undefined>;
    // 3.2: a storage policy can deny reads for anon / authenticated roles.
    if (access.role !== "service") {
      const policy = await getStoragePolicy(ref, bucket, access.role);
      if (policy && !policy.can_read) {
        throw forbidden(`storage policy denies ${access.role} reads on bucket ${bucket}`);
      }
    }
    const conditions: string[] = ["project_ref = $1", "bucket = $2"];
    const values: unknown[] = [ref, bucket];
    if (query.search) {
      values.push(`%${query.search}%`);
      conditions.push(`path ILIKE $${values.length}`);
    }
    if (query.mime) {
      values.push(query.mime);
      conditions.push(`mime = $${values.length}`);
    }
    if (query.min_size !== undefined) {
      const n = Number(query.min_size);
      if (!Number.isInteger(n) || n < 0) throw badRequest("min_size must be a non-negative integer");
      values.push(n);
      conditions.push(`size >= $${values.length}`);
    }
    if (query.max_size !== undefined) {
      const n = Number(query.max_size);
      if (!Number.isInteger(n) || n < 0) throw badRequest("max_size must be a non-negative integer");
      values.push(n);
      conditions.push(`size <= $${values.length}`);
    }
    const { rows } = await pool.query(
      `SELECT id, path, size, mime, created_at FROM forge.files
        WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`,
      values,
    );
    return rows;
  });

  // GET /storage/v1/:ref/buckets/:bucket/* — download
  // (public = open; private = requires project api key or end-user JWT;
  //  a signed URL (?token=&expires=) grants access with no auth headers
  //  until expiry; storage policies override the bucket default per role)
  app.get("/storage/v1/:ref/buckets/:bucket/*", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string; "*": string };
    const filePath = safeRelPath((req.params as { "*": string })["*"] || "");
    const query = req.query as Record<string, string | undefined>;
    const b = await pool.query(
      "SELECT public FROM forge.buckets WHERE project_ref = $1 AND name = $2",
      [ref, bucket],
    );
    if (b.rows.length === 0) throw notFound(`bucket not found: ${bucket}`);
    const project = await getProjectByRef(ref);

    // 3.7 Signed URL: valid token + unexpired grants access with no auth.
    let signed = false;
    if (query.token !== undefined || query.expires !== undefined) {
      const expires = Number(query.expires);
      if (!query.token || !Number.isInteger(expires)) {
        throw forbidden("invalid signed URL");
      }
      if (!verifySignedUrl(project, bucket, filePath, query.token, expires)) {
        throw forbidden("signed URL is invalid or expired");
      }
      signed = true;
    }

    if (!signed) {
      const { role } = await resolveRoleOptional(req, ref);
      if (role !== "service") {
        // 3.2: an explicit policy for this role wins over the bucket default.
        const policy = await getStoragePolicy(ref, bucket, role);
        if (policy) {
          if (!policy.can_read) {
            throw forbidden(`storage policy denies ${role} reads on bucket ${bucket}`);
          }
        } else if (!b.rows[0].public) {
          // No policy: private buckets still require a key or user JWT.
          await requireProjectAccess(req, ref); // throws 401 without key/JWT
        }
      }
    }

    const meta = await pool.query(
      "SELECT mime, size FROM forge.files WHERE project_ref = $1 AND bucket = $2 AND path = $3",
      [ref, bucket, filePath],
    );
    const mime = meta.rows[0]?.mime || mimeFor(filePath);

    // 3.3 Image transformations (?width=&height=&format=webp|jpeg|png).
    const transform = parseTransformParams(query as Record<string, unknown>);
    if (transform) {
      if (!TRANSFORMABLE_MIMES.has(mime)) {
        throw badRequest(`image transformation is only supported for images, not ${mime}`);
      }
      // Cache key from the DB size (not mtime — the S3 driver has no
      // mtime). A same-size re-upload of different bytes can serve a
      // stale transform until the cache entry is evicted; the cache is
      // regenerable scratch, never the source of truth.
      const cacheKey = crypto
        .createHash("sha256")
        .update(
          `${ref}/${bucket}/${filePath}:${meta.rows[0]?.size || ""}:${transform.width || ""}x${transform.height || ""}:${transform.format || ""}`,
        )
        .digest("hex");
      const outFormat = transform.format || (mime === "image/jpeg" ? "jpeg" : mime === "image/webp" ? "webp" : "png");
      const cacheDir = transformCacheDir(ref);
      fs.mkdirSync(cacheDir, { recursive: true });
      const cached = path.join(cacheDir, `${cacheKey}.${outFormat}`);
      if (!fs.existsSync(cached)) {
        const input = await storage.getBuffer(ref, bucket, filePath);
        if (!input) throw notFound("file not found");
        let pipe = sharp(input).resize(transform.width, transform.height, {
          fit: "inside",
          withoutEnlargement: false,
        });
        if (outFormat === "webp") pipe = pipe.webp();
        else if (outFormat === "jpeg") pipe = pipe.jpeg();
        else pipe = pipe.png();
        await pipe.toFile(cached);
      }
      reply.header("Content-Type", TRANSFORM_FORMATS[outFormat]);
      reply.header("Content-Length", fs.statSync(cached).size);
      reply.header("X-ForgeBase-Transform", "sharp");
      return reply.send(fs.createReadStream(cached));
    }

    const obj = await storage.get(ref, bucket, filePath);
    if (!obj) throw notFound("file not found");
    reply.header("Content-Type", mime);
    reply.header("Content-Length", obj.size);
    return reply.send(obj.stream);
  });

  // DELETE /storage/v1/:ref/buckets/:bucket/* (api key) — delete a file
  app.delete("/storage/v1/:ref/buckets/:bucket/*", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    const access = await requireProjectAccess(req, ref);
    const filePath = safeRelPath((req.params as { "*": string })["*"] || "");
    if (access.role !== "service") {
      const policy = await getStoragePolicy(ref, bucket, access.role);
      if (policy && !policy.can_write) {
        throw forbidden(`storage policy denies ${access.role} writes to bucket ${bucket}`);
      }
    }
    await storage.remove(ref, bucket, filePath);
    await pool.query(
      "DELETE FROM forge.files WHERE project_ref = $1 AND bucket = $2 AND path = $3",
      [ref, bucket, filePath],
    );
    return reply.code(204).send();
  });
}

function isValidIdent(name: unknown): name is string {
  return typeof name === "string" && /^[a-z0-9_]+$/.test(name) && name.length <= 63;
}
