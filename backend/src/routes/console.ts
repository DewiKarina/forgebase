import type { FastifyInstance, FastifyRequest } from "fastify";
import * as crypto from "crypto";
import * as nodemailer from "nodemailer";
import { pool } from "../db";
import {
  hashPassword,
  checkPassword,
  signConsoleToken,
  createRefreshToken,
  rotateRefreshToken,
  requireConsoleUser,
  requireConsoleProject,
  type ConsoleUser,
} from "../auth";
import {
  badRequest,
  conflict,
  notFound,
  randomKey,
  slugify,
  isValidRef,
  ApiError,
} from "../util";
import * as fs from "fs";
import * as path from "path";
import { config, smtpConfigured, publicBaseUrl } from "../env";
import { logAudit } from "./audit";

/** Requests/minute allowed on auth routes (0 in env = effectively off). */
const AUTH_LIMIT = config.rateLimitAuth > 0 ? config.rateLimitAuth : 1000000;

/* ------------------------------------------------------------------ */
/* Item 14 — ban + reset password untuk console user.                  */
/*                                                                     */
/* MODEL BAN (jujur, karena ForgeBase produk publik tanpa admin        */
/* global — lihat migrasi 018): tidak ada endpoint untuk mem-ban      */
/* console user LAIN; tidak ada pihak yang sah melakukannya. Yang     */
/* ada: (1) pemilik menonaktifkan akunnya sendiri                     */
/* (POST /auth/account/disable); (2) ban oleh operator/sistem lewat   */
/* flag `banned` di DB — trigger di migrasi 018 otomatis mencabut    */
/* semua refresh token saat flag berubah false -> true. Akun yang     */
/* di-ban: login ditolak, refresh ditolak, dan route console di file  */
/* ini menolak access token-nya via requireConsoleUserLive. Access    */
/* token JWT console itu stateless (15 menit, hanya diverifikasi      */
/* dari secret di auth.ts), jadi token yang sudah terbit masih lolos  */
/* di route lain sampai kedaluwarsa — refresh-nya sudah mati, jadi    */
/* setelah max 15 menit akun terkunci penuh.                           */
/*                                                                     */
/* RESET PASSWORD mengikuti pola reset end-user (authExtras.ts):      */
/* token mentah 32 byte, hanya hash SHA-256 yang disimpan, TTL 1 jam, */
/* sekali pakai; setelah berhasil, semua refresh token dicabut.       */
/* ------------------------------------------------------------------ */

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

/** Cabut semua sesi console (refresh token) milik satu akun. */
async function revokeConsoleSessions(consoleUserId: string): Promise<void> {
  await pool.query("DELETE FROM forge.refresh_tokens WHERE console_user_id = $1", [
    consoleUserId,
  ]);
}

/**
 * Verifikasi console JWT SEKALIGUS status ban di DB. requireConsoleUser
 * (auth.ts) hanya memverifikasi signature — akun yang di-ban setelah
 * token terbit tetap lolos di sana sampai token kedaluwarsa (15 menit).
 * Route console di file ini memakai helper ini supaya token lama akun
 * yang di-ban langsung ditolak. Route di file lain belum memeriksa
 * ban — itu tindak lanjut untuk pemilik auth.ts.
 */
async function requireConsoleUserLive(req: FastifyRequest): Promise<ConsoleUser> {
  const user = requireConsoleUser(req);
  const { rows } = await pool.query(
    "SELECT banned FROM forge.console_users WHERE id = $1",
    [user.id],
  );
  if (rows.length === 0 || rows[0].banned)
    throw new ApiError(401, "account is disabled");
  return user;
}

let consoleTransporter: nodemailer.Transporter | null = null;

function getConsoleTransporter(): nodemailer.Transporter {
  if (!consoleTransporter) {
    consoleTransporter = nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      auth:
        config.smtpUser || config.smtpPass
          ? { user: config.smtpUser, pass: config.smtpPass }
          : undefined,
    });
  }
  return consoleTransporter;
}

/**
 * Kirim email reset password konsol. Bila SMTP dikonfigurasi, kirim
 * via nodemailer; bila tidak, antrekan ke forge.console_outbox (dev
 * mode, pola yang sama dengan forge.outbox end-user — bedanya tanpa
 * project_ref karena akun konsol tidak punya project).
 */
async function sendConsoleResetEmail(toEmail: string, link: string): Promise<void> {
  const subject = "Reset your ForgeBase console password";
  const body =
    `Hello ${toEmail},\n\nYou asked to reset your ForgeBase console password. ` +
    `Use this link within 1 hour:\n\n${link}\n\nIf you did not ask for this, ignore this email.`;
  if (smtpConfigured) {
    try {
      await getConsoleTransporter().sendMail({
        from: config.smtpFrom || config.smtpUser || "ForgeBase <noreply@localhost>",
        to: toEmail,
        subject,
        text: body,
      });
      return;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[mailer] console SMTP send failed, queueing to outbox:", (err as Error).message);
    }
  }
  await pool.query(
    "INSERT INTO forge.console_outbox (to_email, subject, body, kind) VALUES ($1,$2,$3,'reset')",
    [toEmail, subject, body],
  );
}

/** Buat token reset sekali pakai (TTL 1 jam); token lama yang belum
 * dipakai ikut digugurkan. Mengembalikan token mentah (hanya hash
 * yang disimpan). */
async function createConsoleResetToken(consoleUserId: string): Promise<string> {
  const raw = crypto.randomBytes(32).toString("base64url");
  await pool.query(
    "DELETE FROM forge.console_password_resets WHERE console_user_id = $1 AND used_at IS NULL",
    [consoleUserId],
  );
  await pool.query(
    `INSERT INTO forge.console_password_resets (console_user_id, token_hash, expires_at)
     VALUES ($1,$2,$3)`,
    [consoleUserId, hashToken(raw), new Date(Date.now() + 60 * 60 * 1000)],
  );
  return raw;
}

/** Cari token reset yang masih berlaku (tanpa mengonsumsinya). */
async function findConsoleResetToken(
  raw: string,
): Promise<{ userId: string; email: string } | null> {
  const { rows } = await pool.query(
    `SELECT t.console_user_id AS user_id, t.expires_at, t.used_at, u.email
       FROM forge.console_password_resets t
       JOIN forge.console_users u ON u.id = t.console_user_id
      WHERE t.token_hash = $1`,
    [hashToken(raw)],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  if (row.used_at) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  return { userId: row.user_id as string, email: row.email as string };
}

/** Konsumsi token reset (sekali pakai); 400 bila hilang, terpakai,
 * atau kedaluwarsa. */
async function consumeConsoleResetToken(
  raw: string,
): Promise<{ userId: string; email: string }> {
  const found = await findConsoleResetToken(raw);
  if (!found) throw badRequest("invalid or expired token");
  await pool.query(
    "UPDATE forge.console_password_resets SET used_at = now() WHERE token_hash = $1",
    [hashToken(raw)],
  );
  return found;
}

function isEmail(s: unknown): s is string {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

export function registerConsoleRoutes(app: FastifyInstance): void {
  /**
   * Create a console account. Every account is a plain console user —
   * there is no privileged role and no first-account promotion: the
   * instance has no owner, only users. Returns the created row.
   */
  async function createConsoleAccount(
    email: string,
    password: string,
  ): Promise<{ id: string; email: string; created_at: string }> {
    const existing = await pool.query("SELECT id FROM forge.console_users WHERE email = $1", [email]);
    if (existing.rows.length > 0) throw conflict("account already exists");
    const hash = await hashPassword(password);
    const { rows } = await pool.query(
      "INSERT INTO forge.console_users (email, password_hash) VALUES ($1,$2) RETURNING id, email, created_at",
      [email, hash],
    );
    return rows[0];
  }

  // POST /auth/signup {email,password} -> {token, refreshToken, user}
  // Public signup, like Supabase: anyone can create an account and use
  // the console. New accounts only see and manage their own projects
  // (plus org projects they belong to). Passwords need 12+ chars.
  app.post("/auth/signup", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isEmail(body.email)) throw badRequest("valid email required");
    if (typeof body.password !== "string" || body.password.length < 12)
      throw badRequest("password must be at least 12 characters");
    const account = await createConsoleAccount(body.email as string, body.password as string);
    const token = signConsoleToken({ id: account.id, email: account.email });
    const refreshToken = await createRefreshToken(account.id);
    return reply.code(201).send({
      token,
      refreshToken,
      user: { id: account.id, email: account.email, created_at: account.created_at },
    });
  });

  // POST /auth/login {email,password} -> {token, refreshToken, user}
  // The one shared console login for everyone (email + password).
  // Google / GitHub OAuth is the alternative (see googleAuth.ts).
  app.post("/auth/login", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isEmail(body.email) || typeof body.password !== "string")
      throw badRequest("email and password required");
    const { rows } = await pool.query(
      "SELECT id, email, password_hash, banned FROM forge.console_users WHERE email = $1",
      [body.email],
    );
    if (rows.length === 0) throw new ApiError(401, "invalid credentials");
    const user = rows[0];
    // Item 14: akun console yang di-ban (self-deactivate atau flag DB
    // operator) tidak bisa login — pesan dibedakan seperti end-user
    // ("user is banned" di projectAuth.ts).
    if (user.banned) throw new ApiError(401, "account is disabled");
    if (!(await checkPassword(body.password, user.password_hash)))
      throw new ApiError(401, "invalid credentials");
    const token = signConsoleToken({ id: user.id, email: user.email });
    const refreshToken = await createRefreshToken(user.id);
    return reply.send({
      token,
      refreshToken,
      user: { id: user.id, email: user.email },
    });
  });

  // POST /auth/refresh {refreshToken} -> {token, refreshToken}
  // The refresh token is ROTATED: the old one is deleted server-side
  // and the new one is returned here. Callers must store the new
  // refreshToken — the old one will not work a second time.
  app.post("/auth/refresh", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.refreshToken !== "string") throw badRequest("refreshToken required");
    // Item 14: refresh token milik akun yang di-ban tidak bisa dipakai
    // lagi — dan langsung dihapus (rotateRefreshToken di auth.ts tidak
    // memeriksa ban, jadi cek di sini sebelum rotasi).
    const tokenHash = crypto.createHash("sha256").update(body.refreshToken).digest("hex");
    const owner = await pool.query(
      `SELECT u.banned FROM forge.refresh_tokens rt
         JOIN forge.console_users u ON u.id = rt.console_user_id
        WHERE rt.token_hash = $1`,
      [tokenHash],
    );
    if (owner.rows.length > 0 && owner.rows[0].banned) {
      await pool.query("DELETE FROM forge.refresh_tokens WHERE token_hash = $1", [tokenHash]);
      throw new ApiError(401, "account is disabled");
    }
    const { token, refreshToken } = await rotateRefreshToken(body.refreshToken);
    return reply.send({ token, refreshToken });
  });

  // ---- Item 14: forgot / reset password konsol -------------------
  // POST /auth/forgot-password {email} — selalu 200, walau email
  // tidak ada (tanpa enumerasi user), mengikuti POST /auth/:ref/recover
  // end-user. Akun yang di-ban tidak dikirimi email reset.
  app.post("/auth/forgot-password", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (isEmail(body.email)) {
      const { rows } = await pool.query(
        "SELECT id, email, banned FROM forge.console_users WHERE email = $1",
        [body.email],
      );
      if (rows.length > 0 && !rows[0].banned) {
        const raw = await createConsoleResetToken(rows[0].id);
        const link = `${publicBaseUrl()}/auth/reset-password?token=${raw}`;
        await sendConsoleResetEmail(rows[0].email, link);
      }
    }
    return { ok: true };
  });

  // GET /auth/reset-password?token=… — cek token dari link email.
  // Mengembalikan {valid, email}; 400 bila tidak valid.
  app.get("/auth/reset-password", async (req) => {
    const q = req.query as Record<string, string | undefined>;
    if (!q.token) throw badRequest("token required");
    const found = await findConsoleResetToken(q.token);
    if (!found) throw badRequest("invalid or expired token");
    return { valid: true, email: found.email };
  });

  // POST /auth/reset-password {token, password} — set password baru,
  // cabut semua sesi lama (refresh token). Password minimal 12 karakter,
  // sama seperti signup konsol (bukan 8 seperti end-user).
  app.post("/auth/reset-password", { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } }, async (req) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.token !== "string" || !body.token) throw badRequest("token required");
    if (typeof body.password !== "string" || body.password.length < 12)
      throw badRequest("password must be at least 12 characters");
    const { userId, email } = await consumeConsoleResetToken(body.token);
    const hash = await hashPassword(body.password);
    await pool.query("UPDATE forge.console_users SET password_hash = $1 WHERE id = $2", [hash, userId]);
    await revokeConsoleSessions(userId);
    await logAudit(email, "password.reset", null, { console_user_id: userId });
    return { ok: true };
  });

  // ---- Item 14: nonaktifkan akun sendiri (self-deactivate) --------
  // POST /auth/account/disable — pemilik akun menonaktifkan akunnya
  // sendiri. Ini satu-satunya tindakan ban yang tersedia di produk:
  // tanpa admin global, tidak ada pihak yang sah mem-ban console user
  // lain lewat API (ban operator dilakukan langsung di DB — lihat
  // migrasi 018). Efeknya: banned=true + semua refresh token dicabut
  // (juga oleh trigger DB); login/refresh ditolak; access token yang
  // sudah terbit mati max 15 menit kemudian. Tidak bisa dibatalkan
  // lewat API — pemilik harus minta operator membuka flag di DB.
  app.post("/auth/account/disable", async (req) => {
    const user = await requireConsoleUserLive(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const reason =
      typeof body.reason === "string" && body.reason.trim()
        ? body.reason.trim().slice(0, 200)
        : "self-deactivated";
    await pool.query(
      `UPDATE forge.console_users
          SET banned = true, banned_at = now(), banned_reason = $2
        WHERE id = $1`,
      [user.id, reason],
    );
    // Trigger trg_console_ban_revoke_sessions sudah mencabut refresh
    // token; panggil eksplisit juga supaya tetap tercabut walau
    // trigger suatu saat dimatikan.
    await revokeConsoleSessions(user.id);
    await logAudit(user.email, "account.disable", null, { reason });
    return { ok: true, disabled: true };
  });
}

export function registerProjectRoutes(app: FastifyInstance): void {
  // POST /projects (console) {name} -> {id, ref, name, apiKey, anonKey}
  app.post("/projects", async (req, reply) => {
    // Item 14: tolak access token akun yang di-ban (lihat helper di atas).
    const user = await requireConsoleUserLive(req);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.name !== "string" || !body.name.trim())
      throw badRequest("name required");
    // slugify() allows up to 80 chars, but Postgres identifiers are capped
    // at 63 bytes and the project schema is named p_<ref>, so the ref
    // itself is capped at 61 characters.
    const baseRef = slugify(body.name).slice(0, 61).replace(/-+$/, "");
    if (!isValidRef(baseRef)) throw badRequest("name must produce a valid slug");
    let ref = baseRef;
    let n = 2;
    while (true) {
      const { rows } = await pool.query("SELECT 1 FROM forge.projects WHERE ref = $1", [ref]);
      if (rows.length === 0) break;
      ref = `${baseRef}-${n++}`;
      if (ref.length > 63) throw badRequest("could not allocate a unique project ref");
    }
    const apiKey = randomKey("fbk_");
    const anonKey = randomKey("fba_");
    const jwtSecret = randomKey("fbs_", 32);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO forge.projects (ref, name, api_key, anon_key, jwt_secret, owner_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, ref, name, created_at`,
        [ref, body.name.trim(), apiKey, anonKey, jwtSecret, user.id],
      );
      await client.query("SELECT forge.create_project_schema($1)", [ref]);
      await client.query("COMMIT");
      const p = rows[0];
      return reply.code(201).send({
        id: p.id,
        ref: p.ref,
        name: p.name,
        apiKey,
        anonKey,
        created_at: p.created_at,
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  // GET /projects (console) -> [{id,ref,name,created_at}]
  // A user sees only their own projects plus org projects they belong
  // to. Nobody sees every project — there is no instance owner.
  app.get("/projects", async (req) => {
    const user = await requireConsoleUserLive(req);
    const { rows } = await pool.query(
      `SELECT id, ref, name, created_at FROM forge.projects
        WHERE owner_id = $1
           OR org_id IN (SELECT org_id FROM forge.org_members WHERE console_user_id = $1)
        ORDER BY created_at DESC`,
      [user.id],
    );
    return rows;
  });

  // GET /projects/:ref (console) -> project incl. keys (dashboard API docs page)
  // Own project or an org project the caller belongs to (viewers
  // included); otherwise 404.
  app.get("/projects/:ref", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleUserLive(req);
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT id, ref, name, api_key, anon_key, created_at FROM forge.projects WHERE ref = $1",
      [ref],
    );
    if (rows.length === 0) throw notFound("project not found");
    const p = rows[0];
    return {
      id: p.id,
      ref: p.ref,
      name: p.name,
      apiKey: p.api_key,
      anonKey: p.anon_key,
      created_at: p.created_at,
    };
  });

  // GET /projects/:ref/keys (console) -> {apiKey, anonKey}
  // Keys are retrievable by anyone with access to the project (unlike
  // v0.1, where they were shown only once at creation).
  app.get("/projects/:ref/keys", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleUserLive(req);
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT api_key, anon_key FROM forge.projects WHERE ref = $1",
      [ref],
    );
    if (rows.length === 0) throw notFound("project not found");
    return { apiKey: rows[0].api_key, anonKey: rows[0].anon_key };
  });

  // POST /projects/:ref/keys/rotate (console) -> {apiKey, anonKey}
  // Regenerates both keys AND the per-project JWT secret. Old keys and
  // old end-user JWTs stop working immediately. Writes: org viewers
  // get 403, non-members 404.
  app.post("/projects/:ref/keys/rotate", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleUserLive(req);
    const { user } = await requireConsoleProject(req, ref, true);
    const apiKey = randomKey("fbk_");
    const anonKey = randomKey("fba_");
    const jwtSecret = randomKey("fbs_", 32);
    const { rows } = await pool.query(
      `UPDATE forge.projects
          SET api_key = $1, anon_key = $2, jwt_secret = $3
        WHERE ref = $4
        RETURNING ref`,
      [apiKey, anonKey, jwtSecret, ref],
    );
    if (rows.length === 0) throw notFound("project not found");
    await logAudit(user.email, "key.rotate", ref, {});
    return reply.send({ apiKey, anonKey });
  });

  // DELETE /projects/:ref (console) — project owner only, like
  // transfer. Org members who are not the owner get 404.
  app.delete("/projects/:ref", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleUserLive(req);
    const { access } = await requireConsoleProject(req, ref, true);
    if (access !== "owner")
      throw notFound("project not found");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        "DELETE FROM forge.projects WHERE ref = $1 RETURNING ref",
        [ref],
      );
      if (rows.length === 0) {
        await client.query("ROLLBACK");
        throw notFound("project not found");
      }
      await client.query("SELECT forge.drop_project_schema($1)", [ref]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    // Remove storage dir for the project (best effort).
    const dir = path.join(config.storageDir, ref);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return reply.code(204).send();
  });
}
