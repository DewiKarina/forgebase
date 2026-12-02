-- ForgeBase migration 024 — data audit trail (end-user reads/writes)
-- Fase 3 item 18. Idempotent: CREATE ... IF NOT EXISTS.
--
-- forge.audit_log (003) hanya mencatat aksi console (table create/drop,
-- policy, key, secret, ...). Tabel ini mencatat perubahan DATA end-user
-- lewat auto REST: insert/update/delete per baris (dengan nilai
-- sebelum/sesudah) dan baca (ringkas: jumlah baris + filter, TANPA isi
-- baris — menyimpan isi setiap baca akan membengkak).
--
-- Batas payload: before/after dipotong di 7 KiB (sama seperti batas
-- realtime NOTIFY_TRUNCATE_BYTES); baris yang dipotong menyimpan
-- {"truncated": true} + truncated=true + row_id, supaya barisnya tetap
-- bisa diidentifikasi. Audit write bersifat best-effort (lihat
-- src/dataAudit.ts): gagal tulis audit tidak pernah menggagalkan
-- request data yang memicunya.

CREATE TABLE IF NOT EXISTS forge.data_audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL REFERENCES forge.projects(ref) ON DELETE CASCADE,
  table_name  text NOT NULL,
  action      text NOT NULL CHECK (action IN ('read', 'insert', 'update', 'delete')),
  actor_type  text NOT NULL CHECK (actor_type IN ('anon', 'authenticated', 'service', 'console')),
  actor_id    text,
  actor_email text,
  row_id      text,
  before      jsonb,
  after       jsonb,
  row_count   integer,
  filter      text,
  truncated   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_data_audit_log_project
  ON forge.data_audit_log (project_ref, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_audit_log_table
  ON forge.data_audit_log (project_ref, table_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_audit_log_actor
  ON forge.data_audit_log (project_ref, actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_audit_log_row
  ON forge.data_audit_log (project_ref, table_name, row_id, created_at DESC);
