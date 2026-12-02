-- ForgeBase migration 015 — row-level policies: default DENY + caller-identity placeholders
--
-- BREAKING CHANGE (diputuskan Fase 1 item 2, 2026-12-02):
--   Sebelum migrasi ini, tabel TANPA policy = TERBUKA untuk anon dan
--   authenticated ("no policy = open", perilaku v0.1). Mulai migrasi ini,
--   tabel tanpa policy = TERTUTUP (403) untuk anon/authenticated.
--   Service key (project API key / console JWT) tetap bypass seperti
--   sebelumnya — tidak ada perubahan untuk akses server-side.
--
-- KEPUTUSAN TRANSISI — grandfathering eksplisit, BUKAN masa transisi
-- per-project dan BUKAN flag:
--   Migrasi ini menyisipkan policy eksplisit `allowed = true` (tanpa
--   filter) untuk SEMUA kombinasi (role x operation) dari setiap tabel
--   yang SUDAH ADA di forge.project_tables saat migrasi berjalan.
--   Alasan:
--     * Perilaku aplikasi yang sudah live tidak berubah sedikit pun —
--       akses lama dipertahankan oleh policy eksplisit, bukan oleh
--       default terbuka yang implisit.
--     * Tidak ada flag per-project yang harus diingat/dimatikan nanti
--       dan tidak ada jendela waktu di mana keamanan bergantung pada
--       tanggal deploy.
--     * Default baru hanya berlaku untuk tabel yang dibuat SETELAH
--       migrasi ini: pemilik project harus menambahkan policy eksplisit
--       (console: POST /api/v1/:ref/tables/:table/policies) sebelum
--       anon/authenticated bisa membaca/menulis tabel baru itu.
--     * Pemilik yang mau menutup tabel lama tinggal menghapus policy
--       hasil seed ini lewat console (DELETE .../policies/:id) — satu
--       aksi per policy, tanpa migrasi baru.
--   Seed ini idempotent (ON CONFLICT DO NOTHING): migrate.ts menjalankan
--   ulang semua file di setiap deploy, dan policy yang sudah diubah
--   pemilik (mis. deny, atau filter $auth.uid) TIDAK PERNAH ditimpa.
--
-- PLACEHOLDER IDENTITAS PEMANGGIL (dukungan di backend/src/routes/policies.ts):
--   filter_value boleh berisi `$auth.uid` atau `$auth.email` (nilai utuh,
--   bukan bagian dari string). Backend me-resolve-nya dari JWT end-user
--   yang sudah terverifikasi (requireProjectAccess) dan meneruskannya ke
--   Postgres sebagai parameter terikat ($n) — TIDAK PERNAH diinterpolasi
--   ke string SQL. Anon tidak punya identitas, jadi policy ber-placeholder
--   menolak anon (403). Nilai filter_value yang diawali `$` tapi bukan
--   placeholder yang dikenal ditolak 400 saat policy dibuat.
--
-- Idempotent: aman dijalankan ulang (seed memakai ON CONFLICT DO NOTHING).

INSERT INTO forge.table_policies
  (project_ref, table_name, role, operation, allowed, filter_column, filter_value)
SELECT pt.project_ref, pt.table_name, r.role, o.operation, TRUE, NULL, NULL
  FROM forge.project_tables pt
 CROSS JOIN (VALUES ('anon'), ('authenticated')) AS r(role)
 CROSS JOIN (VALUES ('select'), ('insert'), ('update'), ('delete')) AS o(operation)
    ON CONFLICT (project_ref, table_name, role, operation) DO NOTHING;
