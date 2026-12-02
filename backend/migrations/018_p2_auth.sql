-- ForgeBase migration 018 — Fase 2 item 7 + 16 (auth/sesi)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/018_p2_auth.sql)
-- Idempotent: only CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT EXISTS.
--
-- Item 7 — ban menghentikan sesi: tidak ada perubahan skema di sini
-- (penegakannya di auth.ts assertSessionLive + pencabutan sesi di
-- projectAuth.ts PATCH ban). Tabel user_refresh_tokens di bawah ikut
-- dicabut saat ban, jadi token refresh lama juga mati.
--
-- Item 16 — secret per fungsi + refresh token end-user:
--  * forge.functions.secret_keys — kunci secret yang boleh diterima
--    fungsi ini di ctx.secrets. Default '{}' (KOSONG): fungsi yang
--    tidak menetapkan secret TIDAK menerima secret apa pun — secret
--    project lain tidak bocor ke fungsi ini. Sebelum 018, semua secret
--    project disuntik ke semua fungsi (all-or-nothing).
--  * forge.user_refresh_tokens — satu baris per refresh token end-user
--    (30 hari). Hanya hash SHA-256 yang disimpan; token mentah hanya
--    diberikan sekali saat login/signup/refresh. Setiap refresh token
--    terikat ke satu sesi (session_id): rotasi mencabut sesi lama dan
--    menerbitkan sesi + refresh token baru; revoke menandai
--    revoked_at sehingga refresh berikutnya ditolak 401.

-- Item 16: refresh token end-user (30 hari, bisa dicabut, kedaluwarsa).
CREATE TABLE IF NOT EXISTS forge.user_refresh_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES forge.users(id) ON DELETE CASCADE,
  session_id  uuid REFERENCES forge.user_sessions(id) ON DELETE CASCADE,
  token_hash  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  user_agent  text,
  ip          text
);
CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_hash
  ON forge.user_refresh_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_user
  ON forge.user_refresh_tokens(user_id, created_at DESC);

-- Item 16: secret per fungsi (default kosong = tidak ada secret).
ALTER TABLE forge.functions
  ADD COLUMN IF NOT EXISTS secret_keys text[] NOT NULL DEFAULT '{}'::text[];

COMMENT ON COLUMN forge.functions.secret_keys IS
  'Secret keys this function may receive in ctx.secrets. Empty (default) means the function receives NO secrets; a function never sees secrets assigned to another function.';
COMMENT ON TABLE forge.user_refresh_tokens IS
  'End-user refresh tokens (30 days). Only the SHA-256 hash is stored. Rotating a token revokes its session and issues a new session + refresh token; revoking sets revoked_at.';
