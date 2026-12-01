-- ForgeBase migration 007 — Storage completeness (Supabase parity priority 5)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/007_storage.sql)
-- Idempotent: only CREATE ... IF NOT EXISTS / DO blocks guarded by to_regclass.
--
-- 3.2 Storage policies: per-bucket read/write grants per role (anon /
-- authenticated). No row = the open default (public bucket readable by
-- anyone, private bucket requires a project key or user JWT). A row with
-- can_read=false denies that role even on a public bucket; a row with
-- can_read=true opens a private bucket to that role. The service role
-- (project API key / console JWT) always bypasses policies.
-- 3.4 Resumable uploads: sessions + per-chunk records. Chunk bytes live
-- on disk under <storage>/<ref>/.uploads/<upload_id>/<index>.chunk and
-- are deleted when the upload completes.
-- 3.7 Signed URLs are stateless HMAC-SHA256 tokens (key = the project's
-- per-project JWT secret, which is never returned by any API), so no
-- table is needed for them.

-- 3.2 Storage policies
CREATE TABLE IF NOT EXISTS forge.storage_policies (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref  text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  bucket       text NOT NULL,
  role         text NOT NULL CHECK (role IN ('anon', 'authenticated')),
  can_read     boolean NOT NULL DEFAULT true,
  can_write    boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_ref, bucket, role)
);
CREATE INDEX IF NOT EXISTS idx_storage_policies_lookup
  ON forge.storage_policies(project_ref, bucket, role);

-- 3.4 Resumable upload sessions
CREATE TABLE IF NOT EXISTS forge.resumable_uploads (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref  text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  bucket       text NOT NULL,
  path         text NOT NULL,
  total_size   bigint NOT NULL CHECK (total_size >= 0),
  total_chunks integer NOT NULL CHECK (total_chunks >= 1),
  chunk_size   integer NOT NULL CHECK (chunk_size >= 1),
  mime         text,
  status       text NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'completed')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_resumable_uploads_lookup
  ON forge.resumable_uploads(project_ref, bucket, status);

CREATE TABLE IF NOT EXISTS forge.resumable_chunks (
  upload_id   uuid NOT NULL REFERENCES forge.resumable_uploads(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  size        bigint NOT NULL CHECK (size >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (upload_id, chunk_index)
);
