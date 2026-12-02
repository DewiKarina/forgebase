import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pipeline } from "stream/promises";
import { pool } from "../db";
import {
  requireConsoleUser,
  requireConsoleProject,
  requireProjectAccess,
  getProjectByRef,
  type ProjectIdentity,
} from "../auth";
import { badRequest, notFound, unauthorized, ApiError } from "../util";
import { config } from "../env";
import {
  bucketDir,
  safeRelPath,
  mimeFor,
  resolveRoleOptional,
  getStoragePolicy,
  signSignedUrl,
  storage,
  getBucketUploadLimit,
  uploadSizeError,
  resolveFreePath,
} from "./storage";

export function forbidden(msg = "forbidden"): ApiError {
  return new ApiError(403, msg);
}

/** Read a raw request body as a Buffer (for chunk / S3 object uploads). */
async function readRawBody(req: FastifyRequest): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return Buffer.from(req.body);
  const chunks: Buffer[] = [];
  for await (const chunk of req.raw as AsyncIterable<Buffer>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function uploadChunksDir(ref: string, uploadId: string): string {
  return path.join(config.storageDir, ref, ".uploads", uploadId);
}

async function requireBucket(ref: string, bucket: string): Promise<void> {
  const b = await pool.query(
    "SELECT 1 FROM forge.buckets WHERE project_ref = $1 AND name = $2",
    [ref, bucket],
  );
  if (b.rows.length === 0) throw notFound(`bucket not found: ${bucket}`);
}

/** Enforce a storage write policy for a non-service role (403 on deny). */
async function enforceWritePolicy(
  ref: string,
  bucket: string,
  role: string,
): Promise<void> {
  if (role === "service") return;
  if (role !== "anon" && role !== "authenticated") return;
  const policy = await getStoragePolicy(ref, bucket, role);
  if (policy && !policy.can_write) {
    throw forbidden(`storage policy denies ${role} writes to bucket ${bucket}`);
  }
}

export function registerStorageExtrasRoutes(app: FastifyInstance): void {
  // Raw-body parsers for chunked / S3 object uploads. The JSON parser
  // (index.ts) and the multipart plugin keep their exact-type matches;
  // the "*" parser below is only the fallback for content types with no
  // other parser, so it never intercepts JSON or multipart requests.
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );

  // ---- 3.7 Signed URLs ----
  // POST /storage/v1/:ref/buckets/:bucket/signed-url (api key or console)
  // {path, expires_in?} -> {signed_url, url, expires_at, expires_in, bucket, path}
  // The token is a stateless HMAC-SHA256 over ref/bucket/path/expires,
  // keyed with the project's per-project JWT secret (never returned by
  // any API, rotated together with the keys). No key material is ever
  // returned in a response or written to a log.
  app.post("/storage/v1/:ref/buckets/:bucket/signed-url", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    const access = await requireProjectAccess(req, ref);
    if (access.role !== "service") {
      throw forbidden("only the project API key or a console user with access can create signed URLs");
    }
    await requireBucket(ref, bucket);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.path !== "string" || !body.path.trim()) {
      throw badRequest("path is required");
    }
    const filePath = safeRelPath(body.path);
    const expiresIn =
      body.expires_in === undefined ? 3600 : Number(body.expires_in);
    if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 7 * 24 * 3600) {
      throw badRequest("expires_in must be an integer between 1 and 604800 seconds");
    }
    // Existence goes through the storage driver (disk or S3).
    if (!(await storage.exists(ref, bucket, filePath))) {
      throw notFound("file not found");
    }
    const expires = Math.floor(Date.now() / 1000) + expiresIn;
    const token = signSignedUrl(access.project, bucket, filePath, expires);
    const signedUrl =
      `/storage/v1/${ref}/buckets/${bucket}/${filePath
        .split("/")
        .map(encodeURIComponent)
        .join("/")}?token=${token}&expires=${expires}`;
    return reply.code(201).send({
      signed_url: signedUrl,
      url: signedUrl,
      bucket,
      path: filePath,
      expires_in: expiresIn,
      expires_at: new Date(expires * 1000).toISOString(),
    });
  });

  // ---- 3.2 Storage policies ----
  // GET /storage/v1/:ref/policies (console) — all policies for the project
  app.get("/storage/v1/:ref/policies", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      `SELECT id, project_ref, bucket, role, can_read, can_write, created_at
         FROM forge.storage_policies WHERE project_ref = $1 ORDER BY bucket, role`,
      [ref],
    );
    return rows;
  });

  // GET /storage/v1/:ref/buckets/:bucket/policies (console)
  app.get("/storage/v1/:ref/buckets/:bucket/policies", async (req) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    await requireConsoleProject(req, ref);
    await requireBucket(ref, bucket);
    const { rows } = await pool.query(
      `SELECT id, project_ref, bucket, role, can_read, can_write, created_at
         FROM forge.storage_policies WHERE project_ref = $1 AND bucket = $2 ORDER BY role`,
      [ref, bucket],
    );
    return rows;
  });

  // POST /storage/v1/:ref/buckets/:bucket/policies (console)
  // {role: anon|authenticated, can_read?, can_write?} — upsert per (bucket, role)
  app.post("/storage/v1/:ref/buckets/:bucket/policies", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    await requireConsoleProject(req, ref);
    await requireBucket(ref, bucket);
    const body = (req.body || {}) as Record<string, unknown>;
    if (body.role !== "anon" && body.role !== "authenticated") {
      throw badRequest("role must be anon or authenticated");
    }
    const canRead = body.can_read === undefined ? true : body.can_read === true;
    const canWrite = body.can_write === undefined ? false : body.can_write === true;
    const { rows } = await pool.query(
      `INSERT INTO forge.storage_policies (project_ref, bucket, role, can_read, can_write)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (project_ref, bucket, role)
       DO UPDATE SET can_read = EXCLUDED.can_read, can_write = EXCLUDED.can_write
       RETURNING id, project_ref, bucket, role, can_read, can_write, created_at`,
      [ref, bucket, body.role, canRead, canWrite],
    );
    return reply.code(201).send(rows[0]);
  });

  // DELETE /storage/v1/:ref/buckets/:bucket/policies/:id (console)
  app.delete(
    "/storage/v1/:ref/buckets/:bucket/policies/:id",
    async (req, reply) => {
      const { ref, bucket, id } = req.params as {
        ref: string;
        bucket: string;
        id: string;
      };
      await requireConsoleProject(req, ref);
      const { rowCount } = await pool.query(
        "DELETE FROM forge.storage_policies WHERE id = $1 AND project_ref = $2 AND bucket = $3",
        [id, ref, bucket],
      );
      if (rowCount === 0) throw notFound("storage policy not found");
      return reply.code(204).send();
    },
  );

  // ---- 3.4 Resumable uploads ----
  // POST /storage/v1/:ref/buckets/:bucket/resumable/init (api key)
  // {path, total_size, total_chunks, chunk_size, mime?, overwrite?}
  // -> {upload_id, chunk_size, total_chunks}
  // Size limit (Fase 2 item 12): total_size is checked against the
  // bucket's effective limit (bucket max_upload_bytes -> project
  // setting -> 50 MiB default; 0 = explicitly unlimited) HERE, before
  // any chunk is accepted, and re-checked at completion in case the
  // limit was lowered while the upload was in flight. Oversized init
  // answers 400. Per-chunk sizes are already pinned by the init
  // contract (chunk i must be exactly chunk_size, the last exactly
  // total_size - chunk_size * (total_chunks - 1)), so the total can
  // never grow past the declared total_size.
  // Overwrite (Fase 2 item 12): {overwrite: false} stores the
  // assembled file under a free name (hello.txt -> hello-2.txt) at
  // completion, like the single-upload route. Default true PRESERVES
  // the Fase 1 behaviour (completion always overwrote its target).
  app.post(
    "/storage/v1/:ref/buckets/:bucket/resumable/init",
    async (req, reply) => {
      const { ref, bucket } = req.params as { ref: string; bucket: string };
      const access = await requireProjectAccess(req, ref);
      await requireBucket(ref, bucket);
      await enforceWritePolicy(ref, bucket, access.role);
      const body = (req.body || {}) as Record<string, unknown>;
      if (typeof body.path !== "string" || !body.path.trim()) {
        throw badRequest("path is required");
      }
      const filePath = safeRelPath(body.path);
      const totalSize = Number(body.total_size);
      const totalChunks = Number(body.total_chunks);
      const chunkSize = Number(body.chunk_size);
      if (!Number.isInteger(totalSize) || totalSize < 0) {
        throw badRequest("total_size must be a non-negative integer");
      }
      if (!Number.isInteger(totalChunks) || totalChunks < 1) {
        throw badRequest("total_chunks must be a positive integer");
      }
      if (!Number.isInteger(chunkSize) || chunkSize < 1) {
        throw badRequest("chunk_size must be a positive integer");
      }
      if (totalSize > 0 && totalChunks !== Math.ceil(totalSize / chunkSize)) {
        throw badRequest("total_chunks must equal ceil(total_size / chunk_size)");
      }
      if (body.overwrite !== undefined && typeof body.overwrite !== "boolean") {
        throw badRequest("overwrite must be a boolean");
      }
      const overwrite = body.overwrite === undefined ? true : body.overwrite;
      const limit = await getBucketUploadLimit(ref, bucket);
      if (Number.isFinite(limit) && totalSize > limit) {
        throw uploadSizeError(limit, totalSize);
      }
      const mime =
        typeof body.mime === "string" && body.mime ? body.mime : mimeFor(filePath);
      const { rows } = await pool.query(
        `INSERT INTO forge.resumable_uploads
           (project_ref, bucket, path, total_size, total_chunks, chunk_size, mime, overwrite)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, project_ref, bucket, path, total_size, total_chunks, chunk_size, mime, overwrite, status, created_at`,
        [ref, bucket, filePath, totalSize, totalChunks, chunkSize, mime, overwrite],
      );
      const upload = rows[0];
      fs.mkdirSync(uploadChunksDir(ref, upload.id), { recursive: true });
      return reply.code(201).send({
        upload_id: upload.id,
        bucket,
        path: filePath,
        total_size: Number(upload.total_size),
        total_chunks: Number(upload.total_chunks),
        chunk_size: Number(upload.chunk_size),
        mime: upload.mime,
        overwrite: upload.overwrite,
      });
    },
  );

  // GET /storage/v1/:ref/buckets/:bucket/resumable/:id (api key)
  // -> {upload_id, received_chunks, missing_chunks, total_chunks, status}
  app.get(
    "/storage/v1/:ref/buckets/:bucket/resumable/:id",
    async (req) => {
      const { ref, bucket, id } = req.params as {
        ref: string;
        bucket: string;
        id: string;
      };
      await requireProjectAccess(req, ref);
      const { rows } = await pool.query(
        `SELECT id, total_chunks, status FROM forge.resumable_uploads
          WHERE id = $1 AND project_ref = $2 AND bucket = $3`,
        [id, ref, bucket],
      );
      if (rows.length === 0) throw notFound("resumable upload not found");
      const chunks = await pool.query(
        "SELECT chunk_index FROM forge.resumable_chunks WHERE upload_id = $1 ORDER BY chunk_index",
        [id],
      );
      const received = chunks.rows.map((r: { chunk_index: number }) =>
        Number(r.chunk_index),
      );
      const total = Number(rows[0].total_chunks);
      const missing = Array.from({ length: total }, (_, i) => i).filter(
        (i) => !received.includes(i),
      );
      return {
        upload_id: id,
        status: rows[0].status,
        total_chunks: total,
        received_chunks: received,
        missing_chunks: missing,
      };
    },
  );

  // POST /storage/v1/:ref/buckets/:bucket/resumable/:id/chunk/:index (api key)
  // Raw chunk bytes in the body (application/octet-stream).
  app.post(
    "/storage/v1/:ref/buckets/:bucket/resumable/:id/chunk/:index",
    async (req, reply) => {
      const { ref, bucket, id, index } = req.params as {
        ref: string;
        bucket: string;
        id: string;
        index: string;
      };
      const access = await requireProjectAccess(req, ref);
      const chunkIndex = Number(index);
      const { rows } = await pool.query(
        `SELECT id, total_chunks, chunk_size, total_size, status
           FROM forge.resumable_uploads
          WHERE id = $1 AND project_ref = $2 AND bucket = $3`,
        [id, ref, bucket],
      );
      if (rows.length === 0) throw notFound("resumable upload not found");
      const up = rows[0];
      if (up.status === "completed") throw badRequest("upload already completed");
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= Number(up.total_chunks)) {
        throw badRequest("chunk index out of range");
      }
      await enforceWritePolicy(ref, bucket, access.role);
      const data = await readRawBody(req);
      const expected =
        chunkIndex === Number(up.total_chunks) - 1
          ? Number(up.total_size) - Number(up.chunk_size) * (Number(up.total_chunks) - 1)
          : Number(up.chunk_size);
      if (data.length !== expected) {
        throw badRequest(
          `chunk ${chunkIndex} must be ${expected} bytes, got ${data.length}`,
        );
      }
      const dir = uploadChunksDir(ref, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${chunkIndex}.chunk`), data);
      await pool.query(
        `INSERT INTO forge.resumable_chunks (upload_id, chunk_index, size)
         VALUES ($1,$2,$3)
         ON CONFLICT (upload_id, chunk_index) DO UPDATE SET size = EXCLUDED.size`,
        [id, chunkIndex, data.length],
      );
      const count = await pool.query(
        "SELECT COUNT(*)::int AS n FROM forge.resumable_chunks WHERE upload_id = $1",
        [id],
      );
      return reply.send({
        upload_id: id,
        chunk_index: chunkIndex,
        received_bytes: data.length,
        chunks_received: count.rows[0].n,
        total_chunks: Number(up.total_chunks),
        complete: count.rows[0].n === Number(up.total_chunks),
      });
    },
  );

  // POST /storage/v1/:ref/buckets/:bucket/resumable/:id/complete (api key)
  // Assembles the chunks in order and writes the final file.
  app.post(
    "/storage/v1/:ref/buckets/:bucket/resumable/:id/complete",
    async (req, reply) => {
      const { ref, bucket, id } = req.params as {
        ref: string;
        bucket: string;
        id: string;
      };
      const access = await requireProjectAccess(req, ref);
      const { rows } = await pool.query(
        `SELECT id, path, total_size, total_chunks, mime, status, overwrite
           FROM forge.resumable_uploads
          WHERE id = $1 AND project_ref = $2 AND bucket = $3`,
        [id, ref, bucket],
      );
      if (rows.length === 0) throw notFound("resumable upload not found");
      const up = rows[0];
      if (up.status === "completed") throw badRequest("upload already completed");
      await enforceWritePolicy(ref, bucket, access.role);
      const chunks = await pool.query(
        "SELECT chunk_index FROM forge.resumable_chunks WHERE upload_id = $1 ORDER BY chunk_index",
        [id],
      );
      const total = Number(up.total_chunks);
      if (chunks.rows.length !== total) {
        const received = new Set(
          chunks.rows.map((r: { chunk_index: number }) => Number(r.chunk_index)),
        );
        const missing = Array.from({ length: total }, (_, i) => i).filter(
          (i) => !received.has(i),
        );
        throw badRequest(`missing chunks: ${missing.join(",")}`);
      }
      // Assemble the chunks into a local temp file first (chunk staging
      // is always local scratch, even with the S3 driver — an
      // interrupted assembly just leaves temp files behind), then store
      // the result through the active storage driver (disk or S3).
      const tmpTarget = path.join(
        os.tmpdir(),
        `forgebase-assemble-${id}-${Date.now()}`,
      );
      const out = fs.createWriteStream(tmpTarget);
      try {
        for (let i = 0; i < total; i++) {
          const chunkPath = path.join(uploadChunksDir(ref, id), `${i}.chunk`);
          if (!fs.existsSync(chunkPath)) throw badRequest(`missing chunk file: ${i}`);
          await pipeline(fs.createReadStream(chunkPath), out, { end: false });
        }
      } finally {
        out.end();
      }
      await new Promise<void>((resolve, reject) => {
        out.on("finish", resolve);
        out.on("error", reject);
      });
      const size = fs.statSync(tmpTarget).size;
      if (size !== Number(up.total_size)) {
        fs.rmSync(tmpTarget, { force: true });
        throw badRequest(
          `assembled file is ${size} bytes, expected ${up.total_size}`,
        );
      }
      // Size limit re-check (Fase 2 item 12): the limit may have been
      // lowered after init — an assembled file above the CURRENT limit
      // is rejected 400 and never stored.
      const limit = await getBucketUploadLimit(ref, bucket);
      if (Number.isFinite(limit) && size > limit) {
        fs.rmSync(tmpTarget, { force: true });
        throw uploadSizeError(limit, size);
      }
      // Overwrite (Fase 2 item 12): overwrite=true (default, Fase 1
      // behaviour) replaces the target path; overwrite=false stores
      // under the first free name (hello.txt -> hello-2.txt).
      const targetPath = up.overwrite
        ? safeRelPath(up.path)
        : await resolveFreePath(ref, bucket, safeRelPath(up.path));
      await storage.put(
        ref,
        bucket,
        targetPath,
        fs.createReadStream(tmpTarget),
        up.mime,
      );
      fs.rmSync(tmpTarget, { force: true });
      await pool.query(
        `INSERT INTO forge.files (project_ref, bucket, path, size, mime)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (project_ref, bucket, path) DO UPDATE SET size = EXCLUDED.size, mime = EXCLUDED.mime`,
        [ref, bucket, targetPath, size, up.mime],
      );
      await pool.query(
        "UPDATE forge.resumable_uploads SET status = 'completed', updated_at = now() WHERE id = $1",
        [id],
      );
      fs.rmSync(uploadChunksDir(ref, id), { recursive: true, force: true });
      return reply.send({
        path: targetPath,
        url: `/storage/v1/${ref}/buckets/${bucket}/${encodeURIComponent(targetPath)}`,
        size,
        mime: up.mime,
      });
    },
  );

  // ---- 3.5 S3 compatibility (minimal) ----
  // Base: /s3/v1/:ref/
  // Auth: AWS Signature Version 4 (HMAC-SHA256 chain, Node crypto) with
  //   AccessKeyId = the project ref, SecretAccessKey = the project API
  //   key. A plain `apikey: <project api key>` header is also accepted
  //   as a ForgeBase extension for clients that cannot sign requests.
  // Endpoints: ListBuckets, ListObjectsV2, PutObject, GetObject,
  // HeadObject, DeleteObject. Responses are real S3-style XML.
  const s3Error = (reply: FastifyReply, status: number, code: string, message: string) => {
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<Error><Code>${code}</Code><Message>${escapeXml(message)}</Message></Error>`;
    return reply.code(status).header("Content-Type", "application/xml").send(xml);
  };
  const escapeXml = (s: string): string =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const hmac = (key: Buffer | string, data: string): Buffer =>
    crypto.createHmac("sha256", key).update(data, "utf8").digest();

  /** Verify an AWS SigV4 Authorization header against the project API key. */
  async function verifySigV4(
    req: FastifyRequest,
    project: ProjectIdentity,
    body: Buffer,
  ): Promise<boolean> {
    const auth = req.headers.authorization || "";
    const m = auth.match(
      /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/,
    );
    if (!m) return false;
    const [, credential, signedHeadersRaw, signature] = m;
    const credParts = credential.split("/");
    if (credParts.length !== 5) return false;
    const [accessKeyId, dateStamp, region, service, scopeSuffix] = credParts;
    if (accessKeyId !== project.ref) return false;
    if (service !== "s3" || scopeSuffix !== "aws4_request") return false;
    if (!/^\d{8}$/.test(dateStamp)) return false;
    const signedHeaders = signedHeadersRaw.split(";").map((h) => h.toLowerCase());
    // Canonical URI: each path segment RFC 3986-encoded.
    const rawUrl = (req.raw as { url?: string }).url || req.url || "/";
    const [rawPath, rawQuery = ""] = rawUrl.split("?");
    const canonicalUri = rawPath
      .split("/")
      .map((seg) => encodeURIComponent(decodeURIComponent(seg)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
      .join("/");
    // Canonical query string: sorted by key, then value.
    const params = new URLSearchParams(rawQuery);
    const pairs: Array<[string, string]> = [];
    params.forEach((v, k) => pairs.push([k, v]));
    pairs.sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
    );
    const enc = (s: string) =>
      encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const canonicalQuery = pairs.map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
    // Canonical headers: only the signed ones, values trimmed + collapsed.
    const headerLines: string[] = [];
    for (const name of signedHeaders) {
      const value = req.headers[name];
      if (value === undefined) return false;
      const v = (Array.isArray(value) ? value.join(",") : value)
        .trim()
        .replace(/\s+/g, " ");
      headerLines.push(`${name}:${v}`);
    }
    const canonicalHeaders = headerLines.join("\n") + "\n";
    const payloadHash =
      typeof req.headers["x-amz-content-sha256"] === "string"
        ? (req.headers["x-amz-content-sha256"] as string)
        : crypto.createHash("sha256").update(body).digest("hex");
    const canonicalRequest = [
      req.method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders.join(";"),
      payloadHash,
    ].join("\n");
    const amzDate = req.headers["x-amz-date"];
    if (typeof amzDate !== "string" || !/^\d{8}T\d{6}Z$/.test(amzDate)) return false;
    if (!amzDate.startsWith(dateStamp)) return false;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      `${dateStamp}/${region}/s3/aws4_request`,
      crypto.createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
    ].join("\n");
    const kDate = hmac(`AWS4${project.apiKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const expected = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
    const a = Buffer.from(signature, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** S3 auth gate: SigV4, or the ForgeBase `apikey` header fallback. */
  async function requireS3Auth(
    req: FastifyRequest,
    ref: string,
    body: Buffer,
  ): Promise<ProjectIdentity> {
    const project = await getProjectByRef(ref);
    const apiKeyHeader = req.headers["apikey"];
    if (typeof apiKeyHeader === "string" && apiKeyHeader === project.apiKey) {
      return project;
    }
    if (await verifySigV4(req, project, body)) return project;
    throw unauthorized("invalid S3 signature (check AccessKeyId, SecretAccessKey and clock skew)");
  }

  const s3XmlHeader = (reply: FastifyReply) =>
    reply.header("Content-Type", "application/xml");

  // GET /s3/v1/:ref/ — ListBuckets
  app.get("/s3/v1/:ref", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const project = await requireS3Auth(req, ref, Buffer.alloc(0));
    const { rows } = await pool.query(
      "SELECT name, created_at FROM forge.buckets WHERE project_ref = $1 ORDER BY created_at",
      [project.ref],
    );
    const bucketsXml = rows
      .map(
        (b: { name: string; created_at: string }) =>
          `<Bucket><Name>${escapeXml(b.name)}</Name><CreationDate>${new Date(b.created_at).toISOString()}</CreationDate></Bucket>`,
      )
      .join("");
    s3XmlHeader(reply);
    return reply.send(
      `<?xml version="1.0" encoding="UTF-8"?><ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Owner><ID>${escapeXml(project.ref)}</ID></Owner><Buckets>${bucketsXml}</Buckets></ListAllMyBucketsResult>`,
    );
  });

  // GET /s3/v1/:ref/:bucket?list-type=2 — ListObjectsV2
  app.get("/s3/v1/:ref/:bucket", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string };
    const project = await requireS3Auth(req, ref, Buffer.alloc(0));
    const query = req.query as Record<string, string | undefined>;
    const b = await pool.query(
      "SELECT 1 FROM forge.buckets WHERE project_ref = $1 AND name = $2",
      [project.ref, bucket],
    );
    if (b.rows.length === 0) {
      return s3Error(reply, 404, "NoSuchBucket", `bucket not found: ${bucket}`);
    }
    const prefix = query.prefix || "";
    const maxKeys = Math.min(
      Math.max(Number(query["max-keys"] || 1000) || 1000, 1),
      1000,
    );
    const { rows } = await pool.query(
      `SELECT path, size, created_at FROM forge.files
        WHERE project_ref = $1 AND bucket = $2 AND path LIKE $3
        ORDER BY path LIMIT $4`,
      [project.ref, bucket, `${prefix}%`, maxKeys],
    );
    const contents = rows
      .map(
        (r: { path: string; size: number; created_at: string }) =>
          `<Contents><Key>${escapeXml(r.path)}</Key><Size>${Number(r.size)}</Size><LastModified>${new Date(r.created_at).toISOString()}</LastModified></Contents>`,
      )
      .join("");
    s3XmlHeader(reply);
    return reply.send(
      `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>false</IsTruncated><KeyCount>${rows.length}</KeyCount>${contents}</ListBucketResult>`,
    );
  });

  // PUT /s3/v1/:ref/:bucket/* — PutObject
  // Overwrite (Fase 2 item 12): like real S3, PutObject ALWAYS
  // overwrites the same key — there is no no-clobber mode on this
  // path, and no ?overwrite flag (S3 clients expect PUT = replace).
  // Size limit (Fase 2 item 12): the bucket's effective limit
  // (bucket max_upload_bytes -> project setting -> 50 MiB default;
  // 0 = explicitly unlimited) is enforced on the buffered body
  // before anything is stored — an oversized body answers 400
  // EntityTooLarge in S3 XML and the old object is left untouched.
  // (Fastify buffers the raw body before this handler runs, bounded
  // by its 10 MiB bodyLimit, so for this path "before storing" means
  // before storage.put, not before the bytes reach the server
  // process. A Content-Length pre-check would add nothing: the body
  // is already fully buffered when the handler sees it.)
  app.put("/s3/v1/:ref/:bucket/*", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string; "*": string };
    const key = safeRelPath((req.params as { "*": string })["*"] || "");
    const body = await readRawBody(req);
    const project = await requireS3Auth(req, ref, body);
    const b = await pool.query(
      "SELECT 1 FROM forge.buckets WHERE project_ref = $1 AND name = $2",
      [project.ref, bucket],
    );
    if (b.rows.length === 0) {
      return s3Error(reply, 404, "NoSuchBucket", `bucket not found: ${bucket}`);
    }
    const limit = await getBucketUploadLimit(project.ref, bucket);
    if (Number.isFinite(limit) && body.length > limit) {
      return s3Error(reply, 400, "EntityTooLarge", `object of ${body.length} bytes exceeds the max upload size of ${limit} bytes for this bucket`);
    }
    const mime =
      (typeof req.headers["content-type"] === "string" &&
        req.headers["content-type"].split(";")[0]) ||
      mimeFor(key);
    // Stored through the active driver (disk or S3). Like real S3,
    // PutObject always overwrites the same key.
    await storage.put(project.ref, bucket, key, body, mime);
    await pool.query(
      `INSERT INTO forge.files (project_ref, bucket, path, size, mime)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (project_ref, bucket, path) DO UPDATE SET size = EXCLUDED.size, mime = EXCLUDED.mime`,
      [project.ref, bucket, key, body.length, mime],
    );
    const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
    reply.header("ETag", etag);
    return reply.code(200).send("");
  });

  // GET /s3/v1/:ref/:bucket/* — GetObject
  app.get("/s3/v1/:ref/:bucket/*", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string; "*": string };
    const key = safeRelPath((req.params as { "*": string })["*"] || "");
    const project = await requireS3Auth(req, ref, Buffer.alloc(0));
    const meta = await pool.query(
      "SELECT mime, size FROM forge.files WHERE project_ref = $1 AND bucket = $2 AND path = $3",
      [project.ref, bucket, key],
    );
    const obj = await storage.get(project.ref, bucket, key);
    if (!obj) {
      return s3Error(reply, 404, "NoSuchKey", `object not found: ${key}`);
    }
    const mime = meta.rows[0]?.mime || mimeFor(key);
    reply.header("Content-Type", mime);
    reply.header("Content-Length", obj.size);
    if (obj.etag) reply.header("ETag", obj.etag);
    // HeadObject: Fastify auto-registers HEAD for this GET route.
    if (req.method === "HEAD") return reply.code(200).send();
    return reply.send(obj.stream);
  });

  // DELETE /s3/v1/:ref/:bucket/* — DeleteObject
  app.delete("/s3/v1/:ref/:bucket/*", async (req, reply) => {
    const { ref, bucket } = req.params as { ref: string; bucket: string; "*": string };
    const key = safeRelPath((req.params as { "*": string })["*"] || "");
    const project = await requireS3Auth(req, ref, Buffer.alloc(0));
    await storage.remove(project.ref, bucket, key);
    await pool.query(
      "DELETE FROM forge.files WHERE project_ref = $1 AND bucket = $2 AND path = $3",
      [project.ref, bucket, key],
    );
    return reply.code(204).send();
  });

}
