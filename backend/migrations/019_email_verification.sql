-- ForgeBase migration 019 — Email verification on signup (Fase 2 item 8)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/019_email_verification.sql)
-- Idempotent: only ADD COLUMN IF NOT EXISTS / DROP+ADD the kind check.
--
-- Decision (documented, see authExtras.ts): verification is MARK-ONLY.
-- Signup and login keep working exactly as in Fase 1 (a session JWT is
-- still issued at signup); the only change is that the user now carries
-- email_verified, a confirmation email is sent at signup, and the flag
-- flips to true once the confirm link is used. Blocking login before
-- verification would silently change Fase 1 behaviour for existing
-- clients, so it is deliberately NOT done here.

-- 8.1 Verification flag on end-users. Existing rows default to false
-- (unverified); users who signed in via Google already had their inbox
-- verified by Google, so they are backfilled below.
ALTER TABLE forge.users ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT false;
ALTER TABLE forge.users ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;

-- Google-linked accounts (metadata.google_sub) proved inbox ownership
-- via Google, which itself requires a verified email (see googleAuth.ts).
UPDATE forge.users
   SET email_verified = true, email_verified_at = COALESCE(email_verified_at, now())
 WHERE metadata ? 'google_sub' AND NOT email_verified;

-- 8.2 Confirm tokens reuse forge.auth_tokens (only the SHA-256 hash is
-- stored; the raw token is emailed once, never returned by the API).
-- Extend the kind check to allow 'confirm' (24 h TTL, single use — the
-- same create/consume helpers as reset/magic in authExtras.ts).
ALTER TABLE forge.auth_tokens DROP CONSTRAINT IF EXISTS auth_tokens_kind_check;
ALTER TABLE forge.auth_tokens ADD CONSTRAINT auth_tokens_kind_check
  CHECK (kind IN ('reset', 'magic', 'confirm'));
