-- ForgeBase Fase 2 item 14 — ban + reset password untuk console user.
-- Run:  psql "$DATABASE_URL" -f migrations/020_console_ban_password_reset.sql
--
-- Model ban konsol (tanpa admin global — ForgeBase produk publik):
-- * TIDAK ADA endpoint untuk mem-ban console user lain: tidak ada pihak
--   yang sah untuk melakukannya (tidak ada role admin global, lihat
--   migrasi 013). Yang ada:
--   1. Self-deactivate: pemilik akun menonaktifkan akunnya sendiri
--      (POST /auth/account/disable) — set banned=true + cabut sesi.
--   2. Ban oleh operator/sistem: UPDATE langsung di DB (seed / SQL
--      operator), mis. UPDATE forge.console_users SET banned = true,
--      banned_at = now(), banned_reason = '...' WHERE email = '...';
--      trigger di bawah otomatis mencabut semua refresh token akun itu.
-- * Akun yang di-ban: login ditolak, refresh ditolak, dan route console
--   yang memakai requireConsoleUserLive (routes/console.ts) menolak
--   access token-nya yang masih berlaku. Access token JWT console
--   stateless (15 menit, diverifikasi hanya dari secret di auth.ts —
--   file itu di luar scope item ini), jadi token yang sudah terbit
--   masih lolos di route lain sampai kedaluwarsa; refresh token-nya
--   sudah mati, jadi setelah 15 menit akun terkunci penuh.
-- * Reset password konsol mengikuti pola reset end-user (authExtras.ts):
--   token mentah 32 byte, hanya hash SHA-256 yang disimpan, TTL 1 jam,
--   sekali pakai, dan setelah berhasil semua refresh token dicabut.

-- 14a. Flag ban di console_users.
ALTER TABLE forge.console_users ADD COLUMN IF NOT EXISTS banned boolean NOT NULL DEFAULT false;
ALTER TABLE forge.console_users ADD COLUMN IF NOT EXISTS banned_at timestamptz;
ALTER TABLE forge.console_users ADD COLUMN IF NOT EXISTS banned_reason text;

-- 14b. Token reset password konsol (satu tabel sendiri: reset end-user
-- tinggal di forge.auth_tokens yang terikat project_ref, sedangkan
-- akun konsol tidak punya project).
CREATE TABLE IF NOT EXISTS forge.console_password_resets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  console_user_id uuid NOT NULL REFERENCES forge.console_users(id) ON DELETE CASCADE,
  token_hash      text NOT NULL UNIQUE,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_console_pw_resets_hash ON forge.console_password_resets(token_hash);
CREATE INDEX IF NOT EXISTS idx_console_pw_resets_user ON forge.console_password_resets(console_user_id);

-- 14c. Outbox konsol (dev mode, tanpa project_ref): forge.outbox
-- mewajibkan project_ref (FK ke forge.projects), jadi email reset
-- konsol tidak bisa masuk ke sana. Mirip pola outbox end-user: bila
-- SMTP tidak dikonfigurasi, email reset konsol diantrekan di sini.
CREATE TABLE IF NOT EXISTS forge.console_outbox (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  to_email   text NOT NULL,
  subject    text NOT NULL,
  body       text NOT NULL,
  kind       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_console_outbox_email ON forge.console_outbox(to_email, created_at DESC);

-- 14d. Trigger: begitu banned berubah false -> true, cabut semua
-- refresh token akun itu (sesi berjalan mati; access token JWT yang
-- stateless mati sendiri max 15 menit kemudian).
CREATE OR REPLACE FUNCTION forge.revoke_console_sessions_on_ban()
RETURNS trigger AS $$
BEGIN
  IF NEW.banned IS TRUE AND (OLD.banned IS DISTINCT FROM TRUE) THEN
    DELETE FROM forge.refresh_tokens WHERE console_user_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_console_ban_revoke_sessions ON forge.console_users;
CREATE TRIGGER trg_console_ban_revoke_sessions
  AFTER UPDATE OF banned ON forge.console_users
  FOR EACH ROW EXECUTE FUNCTION forge.revoke_console_sessions_on_ban();
