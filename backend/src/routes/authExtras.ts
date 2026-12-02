import type { FastifyInstance, FastifyRequest } from "fastify";
import * as crypto from "crypto";
import * as jwt from "jsonwebtoken";
import * as nodemailer from "nodemailer";
import { pool } from "../db";
import {
  hashPassword,
  getProjectByRef,
  requireConsoleUser,
  requireConsoleProject,
  requireEndUser,
  issueUserSession,
  issueUserRefreshToken,
  type ProjectIdentity,
} from "../auth";
import { config, smtpConfigured, publicBaseUrl } from "../env";
import { badRequest, unauthorized, notFound, ApiError, isValidIdent } from "../util";
import { logAudit } from "./audit";

/** Requests/minute allowed on auth routes (0 in env = effectively off). */
const AUTH_LIMIT = config.rateLimitAuth > 0 ? config.rateLimitAuth : 1000000;

function isEmail(s: unknown): s is string {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

/* ------------------------------------------------------------------ */
/* Email verification on signup (Fase 2 item 8)                        */
/* ------------------------------------------------------------------ */

/**
 * DECISION — verification is MARK-ONLY, not a login gate.
 *
 * Fase 1 behaviour is preserved exactly: signup still issues a session
 * JWT immediately and login still succeeds before verification. The
 * signup/login/me responses now carry `email_verified` so clients can
 * tell the user to confirm, and a confirmation email is sent at signup.
 * Blocking login before verification would silently change Fase 1
 * behaviour for every existing client (and break the Fase 1 E2E tests
 * that sign up then immediately use the token), so it is deliberately
 * NOT done here. If a project later wants to gate login, that is a
 * separate, explicit product decision (e.g. a per-project setting).
 *
 * Flow: signup -> confirm token (SHA-256 hash in forge.auth_tokens,
 * kind='confirm', 24 h TTL, single use; a new token invalidates any
 * previous unused confirm token for the user) -> email via the
 * 'confirm' template (SMTP when configured, else forge.outbox; the
 * raw token is only ever inside the emailed link, never in an API
 * response) -> GET/POST /auth/:ref/confirm?token=... sets
 * email_verified=true + email_verified_at.
 *
 * Fase 4 item 6 — confirm ikut fail-closed di produksi seperti
 * reset/magic (Fase 3 item 19): di produksi tanpa SMTP, pengiriman
 * email confirm GAGAL 503 dan TIDAK membuat token + TIDAK menulis
 * outbox (lihat assertSmtpForSensitiveEmail + sendEmailConfirmation).
 * Di non-produksi perilaku tetap seperti dulu (outbox-dev). Signup
 * sendiri tetap 201 di produksi tanpa SMTP — pengiriman confirm di
 * signup bersifat best-effort (lihat projectAuth.ts), jadi yang gagal
 * hanya pengiriman emailnya, bukan signup-nya.
 */
export const CONFIRM_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/** Create a confirm token and email it with the 'confirm' template.
 * Fase 4 item 6: gate SMTP dicek SEBELUM token dibuat — di produksi
 * tanpa SMTP ini melempar 503 dan tidak ada token confirm baru maupun
 * baris outbox yang tercipta. Di signup, pemanggil (projectAuth.ts)
 * menangkap error ini supaya signup tetap 201 (best-effort). */
export async function sendEmailConfirmation(
  projectRef: string,
  userId: string,
  email: string,
): Promise<void> {
  assertSmtpForSensitiveEmail("confirm");
  const raw = await createAuthToken(projectRef, userId, "confirm", CONFIRM_TOKEN_TTL_MS);
  const link = `${publicBaseUrl()}/auth/${projectRef}/confirm?token=${raw}`;
  await sendAuthEmail(projectRef, "confirm", email, link);
}

/* ------------------------------------------------------------------ */
/* TOTP (RFC 6238, implemented by hand — no new dependency)            */
/* ------------------------------------------------------------------ */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(secret: string): Buffer {
  const clean = secret.toUpperCase().replace(/[^A-Z2-7]/g, "");
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function hotp(secret: string, counter: number): string {
  const key = base32Decode(secret);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
}

/** Verify a 6-digit TOTP code with ±1 step (30 s) tolerance. */
export function verifyTotp(secret: string, code: string, nowMs = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const step = Math.floor(nowMs / 30000);
  for (let d = -1; d <= 1; d++) {
    if (hotp(secret, step + d) === code) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* CAPTCHA (2.8) — optional Turnstile / hCaptcha on signup + login.    */
/* When neither secret is set, no captcha is required. When one is    */
/* set, the matching provider's verify endpoint is called server-side. */
/* ------------------------------------------------------------------ */

export async function verifyCaptcha(body: Record<string, unknown>): Promise<void> {
  const turnstile = config.turnstileSecretKey;
  const hcaptcha = config.hcaptchaSecretKey;
  if (!turnstile && !hcaptcha) return; // captcha not configured: not required
  const token = body.captcha_token;
  if (typeof token !== "string" || !token) {
    throw badRequest("captcha_token required");
  }
  const url = turnstile
    ? "https://challenges.cloudflare.com/turnstile/v0/siteverify"
    : "https://hcaptcha.com/siteverify";
  const secret = turnstile || hcaptcha;
  let ok = false;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token }),
    });
    const json = (await res.json()) as { success?: boolean };
    ok = json.success === true;
  } catch {
    ok = false;
  }
  if (!ok) throw badRequest("captcha verification failed");
}

/* ------------------------------------------------------------------ */
/* Email (2.13 templates + outbox dev mode)                            */
/* ------------------------------------------------------------------ */

export type TemplateKind = "confirm" | "reset" | "magic";

/* ------------------------------------------------------------------ */
/* SMTP wajib di produksi (Fase 3 item 19)                             */
/* ------------------------------------------------------------------ */

/**
 * "Production" = NODE_ENV=production — the same definition env.ts
 * already uses for the persistent-storage guard
 * (assertStorageReady). Local/dev/test runs never have NODE_ENV set
 * to production, so the outbox dev mode below keeps working there.
 */
export const isProduction: boolean = process.env.NODE_ENV === "production";

/**
 * How an auth email was delivered. "outbox-dev" is only ever returned
 * in non-production: the link was queued in forge.outbox (readable by
 * the project owner in the console) instead of emailed — the response
 * says so explicitly, so no client mistakes it for a real send.
 */
export type EmailDelivery = "smtp" | "outbox-dev";

/** Delivery mode for this server: SMTP when configured, else dev outbox. */
export function emailDelivery(): EmailDelivery {
  return smtpConfigured ? "smtp" : "outbox-dev";
}

/**
 * Fail closed for access-granting / verification email (reset + magic
 * + confirm) in production without SMTP: a reset/magic/confirm link
 * sitting in forge.outbox is readable by the project owner, so in
 * production the request must fail with a clear 503 instead of
 * leaking the link there. Call BEFORE creating the token, so no
 * dangling token is left behind.
 *
 * Fase 3 item 19 memberlakukan ini untuk "reset" dan "magic"; Fase 4
 * item 6 menambahkan "confirm" dengan aturan yang SAMA — confirm
 * memang hanya menandai inbox terverifikasi, tapi link-nya tetap
 * sensitif (siapa pun yang membacanya dari outbox bisa memverifikasi
 * email orang lain), dan konsistensi aturan lebih penting daripada
 * pengecualian. Satu-satunya pengecualian yang tersisa: signup
 * memanggil sendEmailConfirmation secara best-effort — di produksi
 * tanpa SMTP signup tetap 201, hanya email confirm-nya yang tidak
 * terkirim (lihat projectAuth.ts).
 */
export function assertSmtpForSensitiveEmail(kind: "reset" | "magic" | "confirm"): void {
  if (isProduction && !smtpConfigured) {
    throw new ApiError(503, smtpNotConfiguredMessage(kind));
  }
}

/** Pesan 503 yang konsisten untuk ketiga jenis email sensitif. */
function smtpNotConfiguredMessage(kind: "reset" | "magic" | "confirm"): string {
  const label =
    kind === "reset"
      ? "password reset links"
      : kind === "magic"
        ? "magic links"
        : "email confirmation";
  return (
    "email is not configured on this server — " +
    `${label} are unavailable in production without SMTP. Set SMTP_HOST (and ` +
    "SMTP_PORT/SMTP_USER/SMTP_PASS) to enable them."
  );
}

/** Pesan 503 saat pengiriman SMTP gagal di produksi. */
function smtpSendFailedMessage(kind: "reset" | "magic" | "confirm"): string {
  const label =
    kind === "reset"
      ? "password reset links"
      : kind === "magic"
        ? "magic links"
        : "email confirmation";
  return (
    "failed to send email via SMTP — " +
    `${label} are unavailable until the mail server is fixed.`
  );
}

export const DEFAULT_TEMPLATES: Record<TemplateKind, { subject: string; body: string }> = {
  confirm: {
    subject: "Confirm your ForgeBase email",
    body: "Hello {{email}},\n\nConfirm your email with this link:\n\n{{link}}",
  },
  reset: {
    subject: "Reset your ForgeBase password",
    body: "Hello {{email}},\n\nYou asked to reset your password. Use this link within 1 hour:\n\n{{link}}\n\nIf you did not ask for this, ignore this email.",
  },
  magic: {
    subject: "Your ForgeBase sign-in link",
    body: "Hello {{email}},\n\nSign in with this link (valid 1 hour, single use):\n\n{{link}}\n\nIf you did not ask for this, ignore this email.",
  },
};

function renderTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => vars[key] ?? "");
}

let transporter: nodemailer.Transporter | null = null;

function getTransporter(): nodemailer.Transporter {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      auth:
        config.smtpUser || config.smtpPass
          ? { user: config.smtpUser, pass: config.smtpPass }
          : undefined,
    });
  }
  return transporter;
}

/**
 * Send an auth email. The template (custom or built-in default) is
 * rendered with {{link}} and {{email}}. When SMTP is configured the
 * mail is sent via nodemailer; otherwise it is queued into
 * forge.outbox (dev mode) so recovery / magic links still work without
 * a mail server.
 *
 * Fase 3 item 19 + Fase 4 item 6 — production is fail-closed for the
 * sensitive kinds ("reset", "magic", "confirm"): without SMTP the call
 * throws 503 instead of writing the link to the outbox, and a failed
 * SMTP send also throws instead of falling back to the outbox.
 * Returns how the mail was delivered ("smtp" or "outbox-dev").
 */
async function sendAuthEmail(
  projectRef: string,
  kind: TemplateKind,
  toEmail: string,
  link: string,
): Promise<EmailDelivery> {
  const { rows } = await pool.query(
    "SELECT subject, body FROM forge.email_templates WHERE project_ref = $1 AND kind = $2",
    [projectRef, kind],
  );
  const tpl = rows[0] || DEFAULT_TEMPLATES[kind];
  const subject = renderTemplate(tpl.subject, { email: toEmail, link });
  const body = renderTemplate(tpl.body, { email: toEmail, link });
  const sensitive = kind === "reset" || kind === "magic" || kind === "confirm";
  if (smtpConfigured) {
    try {
      await getTransporter().sendMail({
        from: config.smtpFrom || config.smtpUser || "ForgeBase <noreply@localhost>",
        to: toEmail,
        subject,
        text: body,
      });
      return "smtp";
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[mailer] SMTP send failed:", (err as Error).message);
      if (isProduction && sensitive) {
        // Production must never silently downgrade to the outbox:
        // the caller sees a 503 and no link is written anywhere.
        throw new ApiError(503, smtpSendFailedMessage(kind));
      }
      // Dev/test only: a failed SMTP send falls back to the outbox
      // instead of failing the auth request.
    }
  } else if (isProduction && sensitive) {
    // Safety net for callers that forgot the assertSmtpForSensitiveEmail
    // gate: never write a sensitive link to the outbox in prod.
    throw new ApiError(503, smtpNotConfiguredMessage(kind));
  }
  await pool.query(
    "INSERT INTO forge.outbox (project_ref, to_email, subject, body, kind) VALUES ($1,$2,$3,$4,$5)",
    [projectRef, toEmail, subject, body, kind],
  );
  return "outbox-dev";
}

/* ------------------------------------------------------------------ */
/* Auth hooks (2.9)                                                    */
/* ------------------------------------------------------------------ */

export type HookEvent = "signup" | "login" | "password_reset";

/**
 * Fire every hook registered for `event` on this project: POST the
 * project's edge function over local HTTP with the project api key and
 * a JSON payload {event, user:{id,email}, project}. Every delivery is
 * recorded in forge.auth_hook_deliveries. A hook failure never fails
 * the auth request that triggered it.
 */
export async function triggerAuthHooks(
  project: ProjectIdentity,
  event: HookEvent,
  user: { id: string; email: string },
): Promise<void> {
  const { rows } = await pool.query(
    "SELECT function_slug FROM forge.auth_hooks WHERE project_ref = $1 AND event = $2",
    [project.ref, event],
  );
  for (const row of rows) {
    const slug = row.function_slug as string;
    let status: "ok" | "error" = "ok";
    let httpStatus: number | null = null;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10000);
      try {
        const res = await fetch(
          `http://127.0.0.1:${config.port}/functions/v1/${project.ref}/${slug}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", apikey: project.apiKey },
            body: JSON.stringify({ event, user: { id: user.id, email: user.email }, project: project.ref }),
            signal: ctrl.signal,
          },
        );
        httpStatus = res.status;
        if (!res.ok) status = "error";
      } finally {
        clearTimeout(timer);
      }
    } catch {
      status = "error";
    }
    await pool.query(
      `INSERT INTO forge.auth_hook_deliveries (project_ref, event, function_slug, status, http_status)
       VALUES ($1,$2,$3,$4,$5)`,
      [project.ref, event, slug, status, httpStatus],
    ).catch(() => undefined);
  }
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

/** Token kinds stored in forge.auth_tokens (see migration 005 + 018). */
export type AuthTokenKind = "reset" | "magic" | "confirm";

/** Create a single-use token row; any previous unused token of the
 * same kind for the user is invalidated. Returns the raw token (the
 * caller emails it once; only the hash is stored). */
async function createAuthToken(
  projectRef: string,
  userId: string,
  kind: AuthTokenKind,
  ttlMs: number,
): Promise<string> {
  const raw = crypto.randomBytes(32).toString("base64url");
  await pool.query(
    "DELETE FROM forge.auth_tokens WHERE project_ref = $1 AND user_id = $2 AND kind = $3 AND used_at IS NULL",
    [projectRef, userId, kind],
  );
  await pool.query(
    `INSERT INTO forge.auth_tokens (project_ref, user_id, kind, token_hash, expires_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [projectRef, userId, kind, hashToken(raw), new Date(Date.now() + ttlMs)],
  );
  return raw;
}

/** Look up a single-use token; throws 400 when missing, used or expired. */
async function consumeAuthToken(
  projectRef: string,
  raw: string,
  kind: AuthTokenKind,
): Promise<{ userId: string; email: string }> {
  const { rows } = await pool.query(
    `SELECT t.id, t.user_id, t.expires_at, t.used_at, u.email
       FROM forge.auth_tokens t JOIN forge.users u ON u.id = t.user_id
      WHERE t.project_ref = $1 AND t.kind = $2 AND t.token_hash = $3`,
    [projectRef, kind, hashToken(raw)],
  );
  if (rows.length === 0) throw badRequest("invalid or expired token");
  const row = rows[0];
  if (row.used_at) throw badRequest("token already used");
  if (new Date(row.expires_at).getTime() < Date.now())
    throw badRequest("invalid or expired token");
  await pool.query("UPDATE forge.auth_tokens SET used_at = now() WHERE id = $1", [row.id]);
  return { userId: row.user_id as string, email: row.email as string };
}

async function findTokenRow(
  projectRef: string,
  raw: string,
  kind: AuthTokenKind,
): Promise<{ userId: string; email: string } | null> {
  const { rows } = await pool.query(
    `SELECT t.user_id, t.expires_at, t.used_at, u.email
       FROM forge.auth_tokens t JOIN forge.users u ON u.id = t.user_id
      WHERE t.project_ref = $1 AND t.kind = $2 AND t.token_hash = $3`,
    [projectRef, kind, hashToken(raw)],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  if (row.used_at) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  return { userId: row.user_id as string, email: row.email as string };
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function registerAuthExtrasRoutes(app: FastifyInstance): void {
  // ---- 2.2 Password recovery --------------------------------------
  // POST /auth/:ref/recover {email} — always 200, even when the email
  // does not exist (no user enumeration). Fase 3 item 19: in production
  // without SMTP this FAILS 503 (no token is created, no link is
  // written to the outbox) — see assertSmtpForSensitiveEmail. The
  // `delivery` field says how the mail went out ("smtp", or
  // "outbox-dev" in non-production only); it depends on server config,
  // not on whether the email exists, so it leaks nothing.
  app.post(
    "/auth/:ref/recover",
    { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } },
    async (req) => {
      const { ref } = req.params as { ref: string };
      await getProjectByRef(ref);
      assertSmtpForSensitiveEmail("reset");
      const body = (req.body || {}) as Record<string, unknown>;
      if (isEmail(body.email)) {
        const { rows } = await pool.query(
          "SELECT id, email, banned FROM forge.users WHERE project_ref = $1 AND email = $2",
          [ref, body.email],
        );
        if (rows.length > 0 && !rows[0].banned) {
          const raw = await createAuthToken(ref, rows[0].id, "reset", 60 * 60 * 1000);
          const link = `${publicBaseUrl()}/auth/${ref}/reset-password?token=${raw}`;
          await sendAuthEmail(ref, "reset", rows[0].email, link);
        }
      }
      return { ok: true, delivery: emailDelivery() };
    },
  );

  // GET /auth/:ref/reset-password?token=… — checks the token (the link
  // from the reset email). Returns {valid, email}; 400 when invalid.
  app.get("/auth/:ref/reset-password", async (req) => {
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
    const q = req.query as Record<string, string | undefined>;
    if (!q.token) throw badRequest("token required");
    const found = await findTokenRow(ref, q.token, "reset");
    if (!found) throw badRequest("invalid or expired token");
    return { valid: true, email: found.email };
  });

  // POST /auth/:ref/reset-password {token, password} — sets the new
  // password, revokes all existing sessions, fires password_reset hooks.
  app.post(
    "/auth/:ref/reset-password",
    { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } },
    async (req) => {
      const { ref } = req.params as { ref: string };
      const project = await getProjectByRef(ref);
      const body = (req.body || {}) as Record<string, unknown>;
      if (typeof body.token !== "string" || !body.token) throw badRequest("token required");
      if (typeof body.password !== "string" || body.password.length < 8)
        throw badRequest("password must be at least 8 characters");
      const { userId, email } = await consumeAuthToken(ref, body.token, "reset");
      const hash = await hashPassword(body.password);
      await pool.query("UPDATE forge.users SET password_hash = $1 WHERE id = $2", [hash, userId]);
      await pool.query(
        "UPDATE forge.user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
        [userId],
      );
      await triggerAuthHooks(project, "password_reset", { id: userId, email });
      return { ok: true };
    },
  );

  // ---- 2.3 Magic links ---------------------------------------------
  // POST /auth/:ref/magic-link {email} — always 200 (no enumeration).
  // Same production rule as password recovery (Fase 3 item 19): a
  // magic link grants a session, so without SMTP in production this
  // fails 503 and writes nothing to the outbox.
  app.post(
    "/auth/:ref/magic-link",
    { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } },
    async (req) => {
      const { ref } = req.params as { ref: string };
      await getProjectByRef(ref);
      assertSmtpForSensitiveEmail("magic");
      const body = (req.body || {}) as Record<string, unknown>;
      if (isEmail(body.email)) {
        const { rows } = await pool.query(
          "SELECT id, email, banned FROM forge.users WHERE project_ref = $1 AND email = $2",
          [ref, body.email],
        );
        if (rows.length > 0 && !rows[0].banned) {
          const raw = await createAuthToken(ref, rows[0].id, "magic", 60 * 60 * 1000);
          const link = `${publicBaseUrl()}/auth/${ref}/magic-link/verify?token=${raw}`;
          await sendAuthEmail(ref, "magic", rows[0].email, link);
        }
      }
      return { ok: true, delivery: emailDelivery() };
    },
  );

  // POST /auth/:ref/magic-link/verify {token} -> {user, token} (JWT).
  // GET .../verify?token=… does the same — it is the link in the email.
  const verifyMagic = async (req: FastifyRequest, ref: string, raw: string) => {
    const project = await getProjectByRef(ref);
    const { userId, email } = await consumeAuthToken(ref, raw, "magic");
    const { rows } = await pool.query(
      "SELECT id, banned, mfa_enabled FROM forge.users WHERE id = $1 AND project_ref = $2",
      [userId, ref],
    );
    if (rows.length === 0 || rows[0].banned) throw unauthorized("user is banned");
    // A magic link proves ownership of the inbox; MFA (if enabled) is
    // still required — answer with the same mfa_required shape as login.
    if (rows[0].mfa_enabled) {
      const mfaToken = jwt.sign(
        { sub: userId, email, project: ref, type: "mfa" },
        project.jwtSecret,
        { expiresIn: "5m" },
      );
      return { mfa_required: true, mfa_token: mfaToken };
    }
    const { token, sessionId } = await issueUserSession(project, userId, email, req);
    const refreshToken = await issueUserRefreshToken(project, userId, sessionId, req);
    await pool.query("UPDATE forge.users SET last_sign_in_at = now() WHERE id = $1", [userId]);
    await triggerAuthHooks(project, "login", { id: userId, email });
    return { user: { id: userId, email }, token, refresh_token: refreshToken };
  };
  app.post(
    "/auth/:ref/magic-link/verify",
    { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } },
    async (req) => {
      const { ref } = req.params as { ref: string };
      const body = (req.body || {}) as Record<string, unknown>;
      if (typeof body.token !== "string" || !body.token) throw badRequest("token required");
      return verifyMagic(req, ref, body.token);
    },
  );
  app.get("/auth/:ref/magic-link/verify", async (req) => {
    const { ref } = req.params as { ref: string };
    const q = req.query as Record<string, string | undefined>;
    if (!q.token) throw badRequest("token required");
    return verifyMagic(req, ref, q.token);
  });

  // ---- 2.x Email verification on signup (Fase 2 item 8) -------------
  // GET /auth/:ref/confirm?token=… and POST /auth/:ref/confirm {token}
  // — the link from the signup confirmation email. Consumes the
  // single-use token (400 when missing, already used or expired) and
  // sets email_verified=true. The raw token is never returned by the
  // API; only the emailed link carries it.
  const confirmEmail = async (ref: string, raw: string) => {
    await getProjectByRef(ref);
    const { userId, email } = await consumeAuthToken(ref, raw, "confirm");
    const { rows } = await pool.query(
      `UPDATE forge.users
          SET email_verified = true, email_verified_at = COALESCE(email_verified_at, now())
        WHERE id = $1 AND project_ref = $2
        RETURNING id, email, email_verified`,
      [userId, ref],
    );
    if (rows.length === 0) throw badRequest("invalid or expired token");
    return { ok: true, email, email_verified: true };
  };
  app.post(
    "/auth/:ref/confirm",
    { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } },
    async (req) => {
      const { ref } = req.params as { ref: string };
      const body = (req.body || {}) as Record<string, unknown>;
      if (typeof body.token !== "string" || !body.token) throw badRequest("token required");
      return confirmEmail(ref, body.token);
    },
  );
  app.get("/auth/:ref/confirm", async (req) => {
    const { ref } = req.params as { ref: string };
    const q = req.query as Record<string, string | undefined>;
    if (!q.token) throw badRequest("token required");
    return confirmEmail(ref, q.token);
  });

  // POST /auth/:ref/resend-confirmation {email} — always 200 (no user
  // enumeration). Sends a fresh confirm email when the user exists, is
  // not banned and is not verified yet; the new token invalidates any
  // previous unused confirm token for that user. Fase 4 item 6: di
  // produksi tanpa SMTP ini 503 (gate dicek sebelum lookup, seperti
  // recover/magic — bahkan untuk email tak dikenal) dan tidak ada token
  // maupun baris outbox baru yang tercipta.
  app.post(
    "/auth/:ref/resend-confirmation",
    { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } },
    async (req) => {
      const { ref } = req.params as { ref: string };
      await getProjectByRef(ref);
      assertSmtpForSensitiveEmail("confirm");
      const body = (req.body || {}) as Record<string, unknown>;
      if (isEmail(body.email)) {
        const { rows } = await pool.query(
          "SELECT id, email, banned, email_verified FROM forge.users WHERE project_ref = $1 AND email = $2",
          [ref, body.email],
        );
        if (rows.length > 0 && !rows[0].banned && !rows[0].email_verified) {
          await sendEmailConfirmation(ref, rows[0].id, rows[0].email);
        }
      }
      return { ok: true };
    },
  );

  // ---- 2.7 MFA TOTP (end-users) -------------------------------------
  // POST /auth/:ref/mfa/enroll (user JWT) -> {secret, otpauth_url}.
  // No QR image is generated: the user types the secret into their
  // authenticator app (or scans it via any otpauth:// handler).
  app.post("/auth/:ref/mfa/enroll", async (req) => {
    const { ref } = req.params as { ref: string };
    const identity = await requireEndUser(req, ref);
    const secret = base32Encode(crypto.randomBytes(20));
    await pool.query(
      "UPDATE forge.users SET mfa_secret = $1, mfa_enabled = false WHERE id = $2 AND project_ref = $3",
      [secret, identity.userId, ref],
    );
    const label = `ForgeBase:${identity.email}`;
    const otpauthUrl =
      `otpauth://totp/${encodeURIComponent(label)}` +
      `?secret=${secret}&issuer=ForgeBase&algorithm=SHA1&digits=6&period=30`;
    return { secret, otpauth_url: otpauthUrl };
  });

  // POST /auth/:ref/mfa/verify {code} (user JWT) — enables MFA.
  app.post("/auth/:ref/mfa/verify", async (req) => {
    const { ref } = req.params as { ref: string };
    const identity = await requireEndUser(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.code !== "string") throw badRequest("code required");
    const { rows } = await pool.query(
      "SELECT mfa_secret FROM forge.users WHERE id = $1 AND project_ref = $2",
      [identity.userId, ref],
    );
    if (rows.length === 0 || !rows[0].mfa_secret) throw badRequest("enroll first");
    if (!verifyTotp(rows[0].mfa_secret, body.code)) throw new ApiError(401, "invalid code");
    await pool.query("UPDATE forge.users SET mfa_enabled = true WHERE id = $1", [identity.userId]);
    return { ok: true, mfa_enabled: true };
  });

  // POST /auth/:ref/mfa/challenge {mfa_token, code} -> {user, token}.
  app.post(
    "/auth/:ref/mfa/challenge",
    { config: { rateLimit: { max: AUTH_LIMIT, timeWindow: "1 minute" } } },
    async (req) => {
      const { ref } = req.params as { ref: string };
      const project = await getProjectByRef(ref);
      const body = (req.body || {}) as Record<string, unknown>;
      if (typeof body.mfa_token !== "string" || typeof body.code !== "string")
        throw badRequest("mfa_token and code required");
      let payload: jwt.JwtPayload;
      try {
        payload = jwt.verify(body.mfa_token, project.jwtSecret) as jwt.JwtPayload;
      } catch {
        throw unauthorized("invalid or expired mfa_token");
      }
      if (payload.type !== "mfa" || payload.project !== ref || !payload.sub)
        throw unauthorized("invalid mfa_token");
      const { rows } = await pool.query(
        "SELECT id, email, banned, mfa_secret, mfa_enabled FROM forge.users WHERE id = $1 AND project_ref = $2",
        [String(payload.sub), ref],
      );
      if (rows.length === 0 || rows[0].banned) throw unauthorized("invalid user");
      if (!rows[0].mfa_enabled || !rows[0].mfa_secret)
        throw badRequest("MFA is not enabled for this user");
      if (!verifyTotp(rows[0].mfa_secret, body.code)) throw new ApiError(401, "invalid code");
      const { token, sessionId } = await issueUserSession(project, rows[0].id, rows[0].email, req);
      const refreshToken = await issueUserRefreshToken(project, rows[0].id, sessionId, req);
      await pool.query("UPDATE forge.users SET last_sign_in_at = now() WHERE id = $1", [rows[0].id]);
      await triggerAuthHooks(project, "login", { id: rows[0].id, email: rows[0].email });
      return { user: { id: rows[0].id, email: rows[0].email }, token, refresh_token: refreshToken };
    },
  );

  // ---- 2.13 Email templates (console) ---------------------------------
  app.get("/api/v1/:ref/email-templates", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT kind, subject, body, updated_at FROM forge.email_templates WHERE project_ref = $1",
      [ref],
    );
    const custom = new Map(rows.map((r) => [r.kind as string, r]));
    return (Object.keys(DEFAULT_TEMPLATES) as TemplateKind[]).map((kind) => {
      const row = custom.get(kind);
      return row
        ? { kind, subject: row.subject, body: row.body, updated_at: row.updated_at, custom: true }
        : { kind, subject: DEFAULT_TEMPLATES[kind].subject, body: DEFAULT_TEMPLATES[kind].body, custom: false };
    });
  });

  app.post("/api/v1/:ref/email-templates", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const kind = body.kind as string;
    if (kind !== "confirm" && kind !== "reset" && kind !== "magic")
      throw badRequest("kind must be confirm, reset or magic");
    if (typeof body.subject !== "string" || !body.subject.trim())
      throw badRequest("subject required");
    if (typeof body.body !== "string" || !body.body.trim()) throw badRequest("body required");
    const { rows } = await pool.query(
      `INSERT INTO forge.email_templates (project_ref, kind, subject, body)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (project_ref, kind) DO UPDATE
         SET subject = EXCLUDED.subject, body = EXCLUDED.body, updated_at = now()
       RETURNING kind, subject, body, updated_at`,
      [ref, kind, body.subject, body.body],
    );
    await logAudit(user.email, "email-template.set", ref, { kind });
    return reply.code(201).send({ ...rows[0], custom: true });
  });

  app.delete("/api/v1/:ref/email-templates/:kind", async (req, reply) => {
    const { ref, kind } = req.params as { ref: string; kind: string };
    const { user } = await requireConsoleProject(req, ref);
    if (kind !== "confirm" && kind !== "reset" && kind !== "magic")
      throw badRequest("kind must be confirm, reset or magic");
    await pool.query("DELETE FROM forge.email_templates WHERE project_ref = $1 AND kind = $2", [
      ref,
      kind,
    ]);
    await logAudit(user.email, "email-template.delete", ref, { kind });
    return reply.code(204).send();
  });

  // ---- Outbox (console, dev mode) --------------------------------------
  app.get("/api/v1/:ref/outbox", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const q = req.query as Record<string, string | undefined>;
    const limitRaw = Number(q.limit ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 0), 100) : 50;
    const { rows } = await pool.query(
      `SELECT id, to_email, subject, body, kind, created_at FROM forge.outbox
        WHERE project_ref = $1 ORDER BY created_at DESC LIMIT $2`,
      [ref, limit],
    );
    return rows;
  });

  // ---- 2.9 Auth hooks (console) -----------------------------------------
  app.get("/api/v1/:ref/auth-hooks", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "SELECT id, event, function_slug, created_at FROM forge.auth_hooks WHERE project_ref = $1 ORDER BY event, function_slug",
      [ref],
    );
    return rows;
  });

  app.post("/api/v1/:ref/auth-hooks", async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const { user } = await requireConsoleProject(req, ref);
    const body = (req.body || {}) as Record<string, unknown>;
    const event = body.event as string;
    if (event !== "signup" && event !== "login" && event !== "password_reset")
      throw badRequest("event must be signup, login or password_reset");
    if (!isValidIdent(body.function_slug)) throw badRequest("invalid function_slug");
    const fn = await pool.query(
      "SELECT slug FROM forge.functions WHERE project_ref = $1 AND slug = $2",
      [ref, body.function_slug],
    );
    if (fn.rows.length === 0) throw notFound(`function not found: ${body.function_slug}`);
    const { rows } = await pool.query(
      `INSERT INTO forge.auth_hooks (project_ref, event, function_slug)
       VALUES ($1,$2,$3)
       ON CONFLICT (project_ref, event, function_slug) DO NOTHING
       RETURNING id, event, function_slug, created_at`,
      [ref, event, body.function_slug],
    );
    if (rows.length === 0) throw new ApiError(409, "hook already exists");
    await logAudit(user.email, "auth-hook.create", ref, { event, function_slug: body.function_slug });
    return reply.code(201).send(rows[0]);
  });

  app.delete("/api/v1/:ref/auth-hooks/:id", async (req, reply) => {
    const { ref, id } = req.params as { ref: string; id: string };
    const { user } = await requireConsoleProject(req, ref);
    const { rows } = await pool.query(
      "DELETE FROM forge.auth_hooks WHERE id = $1 AND project_ref = $2 RETURNING id",
      [id, ref],
    );
    if (rows.length === 0) throw notFound("hook not found");
    await logAudit(user.email, "auth-hook.delete", ref, { hook_id: id });
    return reply.code(204).send();
  });

  app.get("/api/v1/:ref/auth-hook-deliveries", async (req) => {
    const { ref } = req.params as { ref: string };
    await requireConsoleProject(req, ref);
    const q = req.query as Record<string, string | undefined>;
    const limitRaw = Number(q.limit ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 0), 100) : 50;
    const { rows } = await pool.query(
      `SELECT id, event, function_slug, status, http_status, created_at
         FROM forge.auth_hook_deliveries WHERE project_ref = $1
        ORDER BY created_at DESC LIMIT $2`,
      [ref, limit],
    );
    return rows;
  });

  // ---- 2.12 Sessions ---------------------------------------------------
  // GET /auth/:ref/sessions — end-user JWT: own sessions. Console JWT:
  // any user's sessions via ?user_id=, or all project sessions.
  app.get("/auth/:ref/sessions", async (req) => {
    const { ref } = req.params as { ref: string };
    await getProjectByRef(ref);
    const q = req.query as Record<string, string | undefined>;
    let user: { id: string; email: string } | null = null;
    try {
      user = (await requireConsoleProject(req, ref)).user;
    } catch {
      user = null;
    }
    let where = "project_ref = $1";
    const params: unknown[] = [ref];
    if (user) {
      if (q.user_id) {
        where += " AND user_id = $2";
        params.push(q.user_id);
      }
    } else {
      const identity = await requireEndUser(req, ref);
      where += " AND user_id = $2";
      params.push(identity.userId);
    }
    const { rows } = await pool.query(
      `SELECT id, user_id, created_at, expires_at, revoked_at, user_agent, ip
         FROM forge.user_sessions WHERE ${where} ORDER BY created_at DESC LIMIT 100`,
      params,
    );
    return rows;
  });

  // DELETE /auth/:ref/sessions/:id — revoke a session (own, or any for a project owner).
  app.delete("/auth/:ref/sessions/:id", async (req, reply) => {
    const { ref, id } = req.params as { ref: string; id: string };
    await getProjectByRef(ref);
    let user: { id: string; email: string } | null = null;
    try {
      user = (await requireConsoleProject(req, ref)).user;
    } catch {
      user = null;
    }
    let sql = "UPDATE forge.user_sessions SET revoked_at = now() WHERE id = $1 AND project_ref = $2 AND revoked_at IS NULL";
    const params: unknown[] = [id, ref];
    if (!user) {
      const identity = await requireEndUser(req, ref);
      sql += " AND user_id = $3";
      params.push(identity.userId);
    }
    sql += " RETURNING id";
    const { rows } = await pool.query(sql, params);
    if (rows.length === 0) throw notFound("session not found");
    return reply.code(204).send();
  });
}
