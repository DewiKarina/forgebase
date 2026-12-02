-- ForgeBase migration 027 — data audit trail: aksi "rpc" (Fase 4 item 5).
-- Idempotent: DROP ... IF EXISTS + ADD CONSTRAINT.
--
-- Migrasi 024 membatasi forge.data_audit_log.action ke
-- ('read','insert','update','delete'). Pemanggilan RPC dicatat sebagai
-- satu baris invokasi dengan action='rpc' dan table_name = nama fungsi
-- (lihat src/dataAudit.ts) — isi fungsi RPC adalah SQL arbitrer, jadi
-- baris tabel yang diubah di dalam fungsi tidak bisa ditentukan dengan
-- pasti dan TIDAK dicatat per baris; yang tercatat hanya invokasinya
-- (fungsi, argumen JSON di kolom filter, aktor, jumlah baris hasil di
-- kolom row_count). Perluasan CHECK ini satu-satunya perubahan skema
-- yang dibutuhkan item 5; tidak ada tabel/kolom baru.
ALTER TABLE IF EXISTS forge.data_audit_log
  DROP CONSTRAINT IF EXISTS data_audit_log_action_check;
ALTER TABLE IF EXISTS forge.data_audit_log
  ADD CONSTRAINT data_audit_log_action_check
  CHECK (action IN ('read', 'insert', 'update', 'delete', 'rpc'));
