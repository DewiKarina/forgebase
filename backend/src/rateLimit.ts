import * as jwt from "jsonwebtoken";
import type { FastifyRequest, FastifyReply } from "fastify";
import { config } from "./env";
import { pool } from "./db";
import { getCachedProjectSettings, normalizeOrigin } from "./routes/projectSettings";

/**
 * Fase 2 item 11 — CORS allowlist per proyek + rate limit per proyek.
 *
 * Masalah yang diperbaiki: sebelumnya CORS adalah allow-all global
 * (`origin: true` di index.ts) dan rate limit adalah satu ember global
 * 300/menit/IP untuk semua proyek — satu proyek yang boros (atau satu
 * IP yang menyerang satu proyek) mematikan semua proyek lain.
 *
 * Sekarang:
 *  - CORS: fungsi origin dinamis. Origin diizinkan bila (a) tidak ada
 *    header Origin (bukan browser / same-origin lewat curl), (b) origin
 *    konsol sendiri (PUBLIC_URL / FRONTEND_URL / DOMAIN, same-host,
 *    atau localhost — dashboard konsol tidak pernah diblokir), atau
 *    (c) origin terdaftar di `allowed_origins` proyek yang dituju
 *    (pengaturan proyek, default: tidak ada origin tambahan).
 *    Origin lain TIDAK mendapat header Access-Control-Allow-Origin,
 *    jadi browser memblokir responsnya. Ini penegakan sisi browser;
 *    otorisasi API key / JWT tetap berlaku seperti sebelumnya.
 *  - Rate limit: satu ember per proyek per menit (semua key/pemanggil
 *    proyek itu berbagi satu ember), ditegakkan oleh preHandler hook
 *    hanya pada data-plane (request yang membawa `apikey` atau token
 *    proyek — bukan JWT konsol, jadi manajemen konsol tidak ikut
 *    terhitung). Batasnya dari pengaturan proyek
 *    `rate_limit_per_minute`, atau default instance
 *    RATE_LIMIT_PROJECT_PER_MINUTE (300). Ember global
 *    @fastify/rate-limit tetap ada sebagai pengaman darurat dengan
 *    plafon jauh lebih tinggi (RATE_LIMIT_GLOBAL, default 5000/menit/IP).
 *    Limit auth (RATE_LIMIT_AUTH) tidak berubah.
 *
 * Keterbatasan lama (diperbaiki Fase 4 item 1): ember per proyek ini
 * in-memory per proses (sama seperti default @fastify/rate-limit).
 * Pada deploy multi-proses / multi-instance, tiap proses menegakkan
 * batasnya sendiri — untuk penegakan global yang ketat dibutuhkan
 * store bersama (mis. Redis).
 * Jendela dihitung per menit kalender-bergulir 60 detik per proyek.
 *
 * Fase 4 item 1 — store bersama TANPA service baru berbayar: ember
 * per proyek kini disimpan di Postgres (tabel forge.project_rate_limits,
 * migrasi 026), dinaikkan dengan satu statement atomik
 * (INSERT ... ON CONFLICT DO UPDATE) di checkProjectLimitDb() — dua
 * proses server / replica dengan DB yang sama berbagi counter yang
 * sama. Batas dan jendela SAMA seperti perilaku in-memory lama
 * (fixed window 60 detik, dimulai dari request pertama; batas dari
 * pengaturan proyek `rate_limit_per_minute` atau default instance).
 * Bila query DB gagal (DB down / tabel belum ada), enforceProjectRateLimit
 * fallback ke ember in-memory lama (checkProjectLimit, best effort)
 * dan mencatat error ke log — server TIDAK PERNAH mati karena store
 * rate limit gagal. Catatan: saat fallback aktif, hitungan in-memory
 * dan DB bisa berbeda sementara (fallback tidak menulis ke DB);
 * begitu DB pulih, hitungan DB yang berlaku lagi.
 */

/** Project ref dari path data-plane / console yang memakai :ref. */
export function extractProjectRef(url: string): string | null {
  const path = url.split("?")[0];
  const m =
    path.match(/^\/api\/v1\/([^/]+)\//) ||
    path.match(/^\/auth\/([^/]+)\//) ||
    path.match(/^\/storage\/v1\/([^/]+)\//) ||
    path.match(/^\/functions\/v1\/([^/]+)\//) ||
    path.match(/^\/realtime\/v1\/([^/]+)\//);
  return m ? m[1] : null;
}

/** Origin-origin konsol sendiri: tidak pernah diblokir CORS. */
export function consoleOrigins(): string[] {
  const out: string[] = [];
  for (const raw of [config.publicUrl, config.frontendUrl]) {
    if (raw) {
      try {
        out.push(new URL(raw.replace(/\/$/, "")).origin);
      } catch {
        /* abaikan nilai env yang bukan URL */
      }
    }
  }
  if (config.domain) out.push(`https://${config.domain}`);
  for (const raw of (config.extraConsoleOrigins || "").split(",")) {
    const v = raw.trim();
    if (!v) continue;
    try {
      out.push(new URL(v.replace(/\/$/, "")).origin);
    } catch {
      /* abaikan nilai env yang bukan URL */
    }
  }
  return out;
}

function isLocalhostOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1" ||
      u.hostname === "[::1]" ||
      u.hostname === "::1"
    );
  } catch {
    return false;
  }
}

/**
 * Apakah `origin` boleh memanggil proyek `ref` lewat browser?
 * `host` adalah nilai header Host request (untuk same-origin).
 * Tanpa header Origin -> true (bukan browser). Tanpa ref (rute konsol
 * global seperti /auth/signup) -> hanya origin konsol yang diizinkan.
 */
export async function isOriginAllowed(
  origin: string | undefined,
  ref: string | null,
  host: string | undefined,
): Promise<boolean> {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  if (consoleOrigins().includes(normalized)) return true;
  if (isLocalhostOrigin(normalized)) return true;
  if (host) {
    try {
      if (new URL(normalized).host === host) return true;
    } catch {
      /* origin tidak valid -> tolak di bawah */
    }
  }
  if (!ref) return false;
  try {
    const settings = await getCachedProjectSettings(ref);
    return settings.allowed_origins.map(normalizeOrigin).includes(normalized);
  } catch {
    // Bila settings tidak bisa dibaca, gagal tertutup (fail closed):
    // origin proyek tidak diizinkan, origin konsol di atas sudah lolos.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Per-project rate limit — Postgres store (Fase 4 item 1) + in-memory fallback
// ---------------------------------------------------------------------------

interface Bucket {
  windowStart: number;
  count: number;
}

const buckets = new Map<string, Bucket>();
const WINDOW_MS = 60_000;

/**
 * Cek + catat satu request untuk proyek `ref` di Postgres (store
 * bersama lintas replica). Satu statement atomik: baris dibuat bila
 * belum ada; bila jendela lama sudah lewat 60 detik, jendela baru
 * dimulai (count kembali 1), bila belum, count naik 1. Semantiknya
 * sama persis dengan checkProjectLimit() di bawah — fixed window
 * 60 detik yang dimulai dari request pertama.
 */
export async function checkProjectLimitDb(
  ref: string,
  limit: number,
  now = Date.now(),
): Promise<LimitCheck> {
  const { rows } = await pool.query(
    `INSERT INTO forge.project_rate_limits (project_ref, window_start_ms, count)
     VALUES ($1, $2, 1)
     ON CONFLICT (project_ref) DO UPDATE SET
       window_start_ms = CASE
         WHEN $2 - forge.project_rate_limits.window_start_ms >= $3 THEN $2
         ELSE forge.project_rate_limits.window_start_ms END,
       count = CASE
         WHEN $2 - forge.project_rate_limits.window_start_ms >= $3 THEN 1
         ELSE forge.project_rate_limits.count + 1 END
     RETURNING window_start_ms, count`,
    [ref, now, WINDOW_MS],
  );
  const row = rows[0];
  const windowStart = Number(row.window_start_ms);
  const count = Number(row.count);
  const resetMs = Math.max(0, windowStart + WINDOW_MS - now);
  return {
    allowed: count <= limit,
    limit,
    remaining: Math.max(0, limit - count),
    resetMs,
  };
}

/** Batas per proyek yang berlaku: pengaturan proyek, atau default instance. */
export async function projectRateLimit(ref: string): Promise<number> {
  const settings = await getCachedProjectSettings(ref);
  if (settings.rate_limit_per_minute !== null) return settings.rate_limit_per_minute;
  return config.rateLimitProject > 0 ? config.rateLimitProject : 1000000;
}

export interface LimitCheck {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetMs: number;
}

/** Cek + catat satu request untuk proyek `ref`. Murni fungsi memori (mudah dites). */
export function checkProjectLimit(ref: string, limit: number, now = Date.now()): LimitCheck {
  const bucket = buckets.get(ref);
  if (!bucket || now - bucket.windowStart >= WINDOW_MS) {
    buckets.set(ref, { windowStart: now, count: 1 });
    return { allowed: true, limit, remaining: limit - 1, resetMs: WINDOW_MS };
  }
  if (bucket.count >= limit) {
    return {
      allowed: false,
      limit,
      remaining: 0,
      resetMs: bucket.windowStart + WINDOW_MS - now,
    };
  }
  bucket.count += 1;
  return {
    allowed: true,
    limit,
    remaining: limit - bucket.count,
    resetMs: bucket.windowStart + WINDOW_MS - now,
  };
}

/** Hanya untuk tes: kosongkan semua ember in-memory (fallback). */
export function resetProjectLimits(): void {
  buckets.clear();
}

/**
 * Apakah request ini data-plane proyek (harus ikut ember per proyek)?
 * Ya bila membawa `apikey`, atau Bearer token yang BUKAN JWT konsol
 * (API key proyek sebagai Bearer, atau JWT end-user). JWT konsol yang
 * valid (manajemen lewat dashboard) dikecualikan. OPTIONS (preflight
 * CORS) tidak pernah dihitung.
 */
export function isProjectDataPlaneRequest(req: FastifyRequest): boolean {
  if ((req.method || "GET").toUpperCase() === "OPTIONS") return false;
  if (!extractProjectRef(req.url)) return false;
  if (typeof req.headers["apikey"] === "string" && req.headers["apikey"]) return true;
  const auth = req.headers.authorization || "";
  const m = auth.match(/^Bearer\s+(.+)$/);
  if (!m) return false;
  try {
    jwt.verify(m[1], config.forgeJwtSecret);
    return false; // JWT konsol -> manajemen konsol, bukan data-plane
  } catch {
    return true; // API key / JWT end-user proyek
  }
}

/**
 * preHandler hook (didaftarkan di index.ts): tolak 429 bila ember
 * proyek sudah habis. Header X-RateLimit-* + Retry-After disertakan
 * supaya klien bisa backoff. Gagal baca settings TIDAK PERNAH
 * menggagalkan request (fail open ke default instance) — kecuali
 * bila limitnya sendiri tidak bisa ditentukan, pakai default.
 * Store utama adalah Postgres (checkProjectLimitDb, lintas replica);
 * bila store DB error, fallback ke ember in-memory (best effort)
 * dan request tetap diproses — server tidak mati karena rate limit.
 */
export async function enforceProjectRateLimit(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (!isProjectDataPlaneRequest(req)) return;
  const ref = extractProjectRef(req.url);
  if (!ref) return;
  let limit: number;
  try {
    limit = await projectRateLimit(ref);
  } catch {
    limit = config.rateLimitProject > 0 ? config.rateLimitProject : 1000000;
  }
  let check: LimitCheck;
  try {
    check = await checkProjectLimitDb(ref, limit);
  } catch (err) {
    // Store DB gagal (DB down / tabel belum ada): fallback ke ember
    // in-memory supaya server tetap jalan. Hitungan fallback dan DB
    // bisa berbeda sementara — begitu DB pulih, hitungan DB berlaku.
    // eslint-disable-next-line no-console
    console.error(
      "[forgebase] project rate limit DB store failed, falling back to in-memory:",
      err,
    );
    check = checkProjectLimit(ref, limit);
  }
  reply.header("X-RateLimit-Limit", String(check.limit));
  reply.header("X-RateLimit-Remaining", String(check.remaining));
  reply.header("X-RateLimit-Reset", String(Math.ceil(check.resetMs / 1000)));
  if (!check.allowed) {
    reply.header("Retry-After", String(Math.ceil(check.resetMs / 1000)));
    return reply.code(429).send({
      error:
        `rate limit exceeded for project ${ref} ` +
        `(${check.limit} requests/minute); retry in ${Math.ceil(check.resetMs / 1000)}s`,
    });
  }
}
