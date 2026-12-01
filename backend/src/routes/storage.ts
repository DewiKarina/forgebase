import type { FastifyInstance, FastifyRequest } from "fastify";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { pipeline } from "stream/promises";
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
import { config } from "../env";

export function bucketDir(ref: string, bucket: string): string {
  return path.join(config.storageDir, ref, bucket);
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
  // POST /storage/v1/:ref/buckets (console) {name, public} — create bucket
  app.post("/storage/v1/:ref/buckets", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isValidIdent(body.name)) throw badRequest("invalid bucket name (only [a-z0-9_])");
    const name = body.name as string;
    const isPublic = body.public === true;
    const { rows } = await pool.query(
      "SELECT 1 FROM forge.buckets WHERE project_ref = $1 AND name = $2",
      [ref, name],
    );
    if (rows.length > 0) throw badRequest(`bucket already exists: ${name}`);
    const created = await pool.query(
      "INSERT INTO forge.buckets (project_ref, name, public) VALUES ($1,$2,$3) RETURNING id, project_ref, name, public, created_at",
      [ref, name, isPublic],
    );
    fs.mkdirSync(bucketDir(ref, name), { recursive: true });
    return reply.code(201).send(created.rows[0]);
  });

  // GET /storage/v1/:ref/buckets (console) — list buckets
  app.get("/storage/v1/:ref/buckets", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT id, project_ref, name, public, created_at FROM forge.buckets WHERE project_ref = $1 ORDER BY created_at",
      [ref],
    );
    return rows;
  });

  // POST /storage/v1/:ref/buckets/:bucket/upload (api key, multipart field `file`)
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
    const data = await req.file();
    if (!data) throw badRequest("multipart field 'file' required");
    const filename = safeRelPath(path.basename(data.filename || "file"));
    const dir = bucketDir(ref, bucket);
    fs.mkdirSync(dir, { recursive: true });
    // Avoid clobbering: hello.txt, hello-2.txt, ...
    let target = path.join(dir, filename);
    let n = 2;
    const ext = path.extname(filename);
    const base = path.basename(filename, ext);
    while (fs.existsSync(target)) {
      target = path.join(dir, `${base}-${n++}${ext}`);
    }
    const rel = path.relative(dir, target);
    await pipeline(data.file, fs.createWriteStream(target));
    const size = fs.statSync(target).size;
    const mime = data.mimetype || mimeFor(filename);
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
    const abs = path.join(bucketDir(ref, bucket), filePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw notFound("file not found");
    const mime = meta.rows[0]?.mime || mimeFor(filePath);

    // 3.3 Image transformations (?width=&height=&format=webp|jpeg|png).
    const transform = parseTransformParams(query as Record<string, unknown>);
    if (transform) {
      if (!TRANSFORMABLE_MIMES.has(mime)) {
        throw badRequest(`image transformation is only supported for images, not ${mime}`);
      }
      const stat = fs.statSync(abs);
      const cacheKey = crypto
        .createHash("sha256")
        .update(
          `${ref}/${bucket}/${filePath}:${stat.size}:${stat.mtimeMs}:${transform.width || ""}x${transform.height || ""}:${transform.format || ""}`,
        )
        .digest("hex");
      const outFormat = transform.format || (mime === "image/jpeg" ? "jpeg" : mime === "image/webp" ? "webp" : "png");
      const cacheDir = path.join(config.storageDir, ref, ".transform-cache");
      fs.mkdirSync(cacheDir, { recursive: true });
      const cached = path.join(cacheDir, `${cacheKey}.${outFormat}`);
      if (!fs.existsSync(cached)) {
        let pipe = sharp(abs).resize(transform.width, transform.height, {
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

    reply.header("Content-Type", mime);
    reply.header("Content-Length", fs.statSync(abs).size);
    return reply.send(fs.createReadStream(abs));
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
    const abs = path.join(bucketDir(ref, bucket), filePath);
    if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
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
