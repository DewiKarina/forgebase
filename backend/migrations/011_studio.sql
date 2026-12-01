-- ForgeBase migration 011 — Studio polish (Supabase parity priority 8)
-- (8.7 per-project settings)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/011_studio.sql)
-- Idempotent: only ADD COLUMN IF NOT EXISTS.
--
-- 8.7 forge.projects.settings (jsonb): per-project settings enforced by
-- the server, not just shown in the dashboard:
--   allow_signup (bool, default true) — enforced in POST /auth/:ref/signup
--   password_min_length (int, default 8, 8-128) — enforced in signup
--   max_upload_bytes (int|null, default null = no limit) — enforced on
--     POST /storage/v1/:ref/buckets/:bucket/upload via a preHandler hook
--     that rejects an oversized Content-Length before the file is stored
--   default_bucket_public (bool, default false) — applied to buckets
--     created without an explicit `public` flag, via the same hook
-- No new table is needed: settings live on the project row, so a project
-- delete drops them with the project.

ALTER TABLE forge.projects
  ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb;
