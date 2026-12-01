import type { FastifyInstance } from "fastify";
import * as fs from "fs";
import * as path from "path";
import { pipeline } from "stream/promises";
import { pool } from "../db";
import { requireAdmin, requireProjectAccess, getProjectByRef } from "../auth";
import { badRequest, notFound, isValidIdent } from "../util";
import { config } from "../env";

function bucketDir(ref: string, bucket: string): string {
  return path.join(config.storageDir, ref, bucket);
}

/** Sanitize an uploaded filename / path: no traversal, no absolute paths. */
function safeRelPath(input: string): string {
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

export function registerStorageRoutes(app: FastifyInstance): void {
  // POST /storage/v1/:ref/buckets (admin) {name, public} — create bucket
  app.post("/storage/v1/:ref/buckets", async (req, reply) => {
    requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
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

  // GET /storage/v1/:ref/buckets (admin) — list buckets
  app.get("/storage/v1/:ref/buckets", async (req) => {
    requireAdmin(req);
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
    const { rows } = await pool.query(
      "SELECT id, project_ref, name, public, created_at FROM forge.buckets WHERE project_ref = $1 ORDER BY created_at",
      [ref],
    );
    return rows;
  });

  // POST /storage/v1/:ref/buckets/:bucket/upload (api key, multipart field `file`)
  app.post("/storage/v1/:ref/buckets/:bucket/upload", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    await requireProjectAccess(req, ref);
    const b = await pool.query(
      "SELECT 1 FROM forge.buckets WHERE project_ref = $1 AND name = $2",
      [ref, bucket],
    );
    if (b.rows.length === 0) throw notFound(`bucket not found: ${bucket}`);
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
  app.get("/storage/v1/:ref/buckets/:bucket/files", async (req) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    await requireProjectAccess(req, ref);
    const { rows } = await pool.query(
      "SELECT id, path, size, mime, created_at FROM forge.files WHERE project_ref = $1 AND bucket = $2 ORDER BY created_at DESC",
      [ref, bucket],
    );
    return rows;
  });

  // GET /storage/v1/:ref/buckets/:bucket/* — download
  // (public = open; private = requires project api key or end-user JWT)
  app.get("/storage/v1/:ref/buckets/:bucket/*", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string; "*": string };
    const filePath = safeRelPath((req.params as { "*": string })["*"] || "");
    const b = await pool.query(
      "SELECT public FROM forge.buckets WHERE project_ref = $1 AND name = $2",
      [ref, bucket],
    );
    if (b.rows.length === 0) throw notFound(`bucket not found: ${bucket}`);
    if (!b.rows[0].public) {
      await requireProjectAccess(req, ref); // throws 401 without key/JWT
    }
    const meta = await pool.query(
      "SELECT mime, size FROM forge.files WHERE project_ref = $1 AND bucket = $2 AND path = $3",
      [ref, bucket, filePath],
    );
    const abs = path.join(bucketDir(ref, bucket), filePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw notFound("file not found");
    const mime = meta.rows[0]?.mime || mimeFor(filePath);
    reply.header("Content-Type", mime);
    reply.header("Content-Length", fs.statSync(abs).size);
    return reply.send(fs.createReadStream(abs));
  });

  // DELETE /storage/v1/:ref/buckets/:bucket/* (api key) — delete a file
  app.delete("/storage/v1/:ref/buckets/:bucket/*", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    await requireProjectAccess(req, ref);
    const filePath = safeRelPath((req.params as { "*": string })["*"] || "");
    const abs = path.join(bucketDir(ref, bucket), filePath);
    if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
    await pool.query(
      "DELETE FROM forge.files WHERE project_ref = $1 AND bucket = $2 AND path = $3",
      [ref, bucket, filePath],
    );
    return reply.code(204).send();
  });
}
