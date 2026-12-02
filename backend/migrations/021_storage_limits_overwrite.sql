-- ForgeBase migration 021 — Storage limits + resumable overwrite flag
-- (Fase 2 item 12: upload overwrite + enforcement batas ukuran)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/021_storage_limits_overwrite.sql)
-- Idempotent: only ADD COLUMN IF NOT EXISTS.
--
-- forge.buckets.max_upload_bytes (bigint, null = inherit):
--   Per-bucket upload size limit, enforced on EVERY upload path
--   (single multipart upload, resumable init/complete, S3 PutObject).
--   Resolution order (see getBucketUploadLimit in
--   backend/src/routes/storage.ts):
--     1. this column, when set: 0 = unlimited (explicit opt-in),
--        N > 0 = at most N bytes for this bucket;
--     2. the project's max_upload_bytes setting (migration 011,
--        forge.projects.settings): same 0 = unlimited semantics;
--     3. when both are null: DEFAULT_MAX_UPLOAD_BYTES = 50 MiB.
--   So null NO LONGER means "unlimited" — it means "inherit / default".
--   Unlimited exists only as an explicit 0, so a bucket can never be
--   accidentally unbounded. 50 MiB matches the multipart plugin's
--   fileSize cap in src/index.ts, so the single-upload path has one
--   consistent ceiling.
--
-- forge.resumable_uploads.overwrite (boolean, default true):
--   Whether completing this session replaces an existing file of the
--   same path (true) or stores the assembled file under a free name
--   (hello.txt -> hello-2.txt, false) — the same no-clobber rule as the
--   single-upload route. Default true PRESERVES the Fase 1 behaviour
--   (resumable completion always overwrote its target); pass
--   {"overwrite": false} to POST .../resumable/init to opt out.

ALTER TABLE forge.buckets
  ADD COLUMN IF NOT EXISTS max_upload_bytes bigint
    CHECK (max_upload_bytes IS NULL OR max_upload_bytes >= 0);

ALTER TABLE forge.resumable_uploads
  ADD COLUMN IF NOT EXISTS overwrite boolean NOT NULL DEFAULT true;
