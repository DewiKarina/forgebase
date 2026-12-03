-- ForgeBase migration 028 — realtime_history dedup_key hash
-- (Tim Backend Bugs, 2026-12-04)
--
-- PENYEBAB: dedup_key dulunya JSON mentah isi baris penuh (lihat
-- dedupKey() di backend/src/realtime.ts sebelum perbaikan). Untuk baris
-- besar (mis. chapter dengan teks beberapa KB) kuncinya 4-8 KB, dan
-- Postgres menolak mengindeksnya:
--   "index row size N exceeds btree version 4 maximum 2704 for index
--    realtime_history_dedup_key_uidx"
-- 13.375 kemunculan di app.log. Tiap kegagalan itu non-fatal untuk
-- delivery live (change tetap dikirim ke subscriber, hanya tanpa `seq`),
-- tapi replay/reconnect kehilangan pesan itu: client yang reconnect
-- dengan `since=<seq>` tidak pernah menerima change tersebut dari
-- history. Baris dengan konten sangat berulang (mis. 'X' x 6000)
-- kadang lolos karena kompresi/dedup internal btree — itulah kenapa
-- tidak SEMUA baris besar gagal, hanya yang isinya bervariasi
-- (teks asli chapter) — dan kenapa reproduksi butuh konten realistis.
--
-- PERBAIKAN KODE (menyertai migrasi ini): dedupKey() kini mengembalikan
-- SHA-256 hex (64 char) dari JSON kanonik, dan recordChangeHistory()
-- di realtimeBus.ts meng-hash kunci apa pun yang lebih panjang dari
-- 64 char sebagai pertahanan berlapis. Semantik dedup tidak berubah:
-- change logis yang sama tetap menghasilkan kunci yang sama di jalur
-- REST maupun LISTEN.
--
-- MIGRASI INI: tulis ulang kunci LAMA yang panjang (> 64 char) menjadi
-- SHA-256 hex-nya, supaya:
--   (a) tidak ada lagi nilai yang bisa menggagalkan REINDEX / perawatan
--       index di masa depan, dan
--   (b) seluruh kolom konsisten dengan format baru (<= 64 char).
-- Satu-satunya efek samping: sebuah change yang didedup tepat di
-- seberang restart (jendela dedup live hanya 1,5 detik) bisa tercatat
-- dua kali di history — tidak berpengaruh ke delivery live.
-- Idempotent: WHERE length > 64, jadi jalan ulang = no-op.
-- Tidak ada perubahan skema/index: indeks unik yang sama tetap berlaku.
UPDATE forge.realtime_history
   SET dedup_key = encode(digest(dedup_key, 'sha256'), 'hex')
 WHERE dedup_key IS NOT NULL
   AND length(dedup_key) > 64;
