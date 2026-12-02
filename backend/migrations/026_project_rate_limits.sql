-- ForgeBase migration 026 — Fase 4 item 1 (rate limit per proyek lintas replica)
-- Run:  npm run migrate   (or: psql "$DATABASE_URL" -f migrations/026_project_rate_limits.sql)
-- Idempotent: only CREATE ... IF NOT EXISTS.
--
-- Rate limit per proyek, store bersama di Postgres (bukan in-memory):
--  * forge.project_rate_limits — satu baris per proyek: window_start_ms
--    (epoch ms saat jendela 60 detik ini dimulai, mengikuti perilaku
--    in-memory lama: jendela mulai dari request pertama, bukan menit
--    kalender) + count (jumlah request dalam jendela itu).
--  * Counter dinaikkan dengan satu statement atomik
--    (INSERT ... ON CONFLICT DO UPDATE) di src/rateLimit.ts, jadi dua
--    proses server / replica yang memakai DB yang sama berbagi ember
--    yang sama — tidak perlu Redis / service baru berbayar.
--  * Satu baris per proyek; baris proyek yang sudah tidak dipakai
--    tidak dihapus otomatis (bounded oleh jumlah proyek).
CREATE TABLE IF NOT EXISTS forge.project_rate_limits (
  project_ref     text PRIMARY KEY,
  window_start_ms bigint NOT NULL,
  count           integer NOT NULL CHECK (count >= 0)
);

COMMENT ON TABLE forge.project_rate_limits IS
  'Rate limit per proyek lintas replica (Fase 4 item 1). Satu baris per proyek: window_start_ms (epoch ms awal jendela 60 detik, dimulai dari request pertama seperti ember in-memory lama) + count. Dinaikkan atomik via INSERT ... ON CONFLICT DO UPDATE di src/rateLimit.ts; bila query DB gagal, server fallback ke ember in-memory (best effort) dan tetap jalan.';
