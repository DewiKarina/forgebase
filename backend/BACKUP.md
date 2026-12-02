# Backup / export proyek lengkap (portabel)

Tim ForgeBase Base Server, item 3. Implementasi: `src/routes/backup.ts`,
didaftarkan di `src/index.ts` (`registerBackupRoutes`). Tes E2E:
`test-backup-export.sh` (87 cek, port :3103, DB throwaway).

## Yang sudah ada sebelumnya (dipakai, tidak diduplikasi)

| Fitur | Lokasi | Batasan yang membuat export portabel ini perlu |
|---|---|---|
| Schema export/apply SQL | `GET/POST /api/v1/:ref/schema/export\|apply` (`routes/dbExtras.ts`) | Skema saja (tanpa data baris, tanpa storage); SQL mengikat nama skema `p_<ref>` sumber |
| Backup server-side | `POST /api/v1/:ref/backups` + restore/download (`routes/platformExtras.ts`) | `pg_dump` + `registry.sql` + `storage.tar.gz` di disk server; restore hanya ke proyek **yang sama** (baris `forge.backups` ikut terhapus `CASCADE` saat proyek dihapus, jadi backup tidak bisa dipakai lagi sesudah proyek dihapus); tidak ada file export tunggal yang bisa diunduh/diupload ulang |

Keduanya tetap jalan (diuji regresi di `test-backup-export.sh` §12).

## API baru

Semua butuh console JWT + akses proyek (`requireConsoleProject`).
Import butuh akses tulis (org viewer → 403).

### `GET /api/v1/:ref/export`

Satu dokumen JSON portabel (`format: "forgebase-project-export"`,
`version: 1`). Query:

- `?include_data=1|0` (default 1) — sertakan baris data.
- `?include_storage_content=1|0` (default 1) — sertakan isi file
  (base64 + sha256); `0` = manifest saja (daftar file + metadata).
- `?download=1` — `Content-Disposition: attachment`.

Isi dokumen:

- `project`: nama + settings proyek.
- `tables[]`: `{name, columns, indexes, triggers, rows}` — kolom sesuai
  registry `forge.project_tables` (termasuk FK, `vector(n)`,
  `numeric(p,s)`); indeks mandiri saja (indeks PK / penopang constraint
  dibuat ulang oleh `CREATE TABLE`); trigger non-`fb_notify_*`
  (trigger realtime dibuat ulang saat import); **seluruh baris** dengan
  `id` + `created_at` asli (urutan `created_at, id`).
- `rpc_functions[]`: semua fungsi di skema proyek (`pg_get_functiondef`)
  + `allowed_roles`.
- `policies[]`, `column_privileges[]`, `webhooks[]` (termasuk secret —
  perlu untuk perilaku HMAC yang identik; lihat "Keamanan"),
  `functions[]` (edge function + `auth_role`/`methods`/`secret_keys`),
  `function_schedules[]`, `buckets[]` (termasuk `max_upload_bytes`),
  `storage_policies[]`.
- `storage[]`: `{bucket, path, size, mime, sha256, content_base64,
  missing}` — isi dibaca lewat driver storage aktif (disk/S3), jadi
  ikut ter-backup apa pun drivernya. `missing: true` bila bytes tidak
  ditemukan saat export.
- `secrets[]`: **nama secret saja** (`key`, `table_name`) — nilai tidak
  pernah diekspor.

### `POST /api/v1/:ref/import`

Restore dokumen export ke proyek target yang **masih kosong** (0 tabel /
bucket / function / webhook / file / RPC) — kalau tidak kosong → `409`.
Target boleh proyek baru (buat dulu via `POST /projects`).

Body: dokumen JSON langsung, atau `{"backup": {...}}`, atau multipart
dengan field file `backup` berisi file JSON (batas multipart 50 MiB,
di atas batas body JSON 10 MiB — untuk export besar pakai multipart).

Langkah import: (1) tulis file storage dulu via driver (di luar
transaksi DB — bila transaksi DB gagal, target tetap kosong sehingga
import bisa diulang; file yatim akan ditimpa ulang); (2) satu transaksi
DB: settings → buat tabel (urutan topologi FK) + registry → fungsi RPC
→ indeks → trigger → registry (policies, column privileges, webhooks,
edge functions + satu baris `function_versions` v1, jadwal, buckets,
storage policies) → metadata file → baris data (urutan topologi, satu
percobaan ulang untuk siklus FK) — gagal = rollback penuh;
(3) buat ulang trigger realtime `fb_notify_*`.

Nama skema ditulis ulang dari `p_<ref sumber>` ke `p_<ref target>`,
jadi export proyek A bisa hidup di proyek B. Kunci API + `jwt_secret`
target **tidak pernah ditimpa** (proyek hasil restore memakai kuncinya
sendiri). Respons `201`:

```json
{
  "ok": true, "target_ref": "...", "source_ref": "...",
  "imported": {"tables": 2, "rows": 6, "indexes": 2, "triggers": 1,
    "rpc_functions": 2, "policies": 1, "column_privileges": 1,
    "webhooks": 1, "functions": 1, "function_schedules": 1,
    "buckets": 1, "storage_policies": 1, "files": 1, "storage_bytes": 34},
  "warnings": ["secrets are NOT restored ...", "... secret_keys ... cleared ..."]
}
```

Definisi SQL tersimpan (indeks/trigger/fungsi) divalidasi sebelum
dieksekusi: hanya bentuk yang diharapkan, hanya menyentuh skema target,
tanpa kata kunci berbahaya (`CREATE EXTENSION/ROLE/SCHEMA`, `GRANT`,
`COPY`, `forge.`/`vault.`, `SET` selain `search_path` di fungsi).

## CLI

```bash
forgebase backup export --project <ref> --file <export.json>
forgebase backup import --project <ref> --file <export.json>
forgebase backup import --create <nama-proyek> --file <export.json>
```

Import CLI selalu mengirim file sebagai multipart.

## Yang SENGAJA tidak ikut ter-backup

- **Nilai `project_secrets` + `google_client_secret`** (settings): hanya
  nama / penanda "ada" yang diekspor. Sesudah restore: buat ulang
  secret manual, lalu pasang ulang `secret_keys` edge function
  (import membersihkan `secret_keys` dan melaporkannya di `warnings`,
  karena secret-nya belum ada di target).
- **Kunci API proyek + `jwt_secret`**: target memakai kuncinya sendiri.
- **Akun end-user** (`forge.users` + hash sandi), audit trail, usage,
  log/run function, riwayat versi function (hanya kode terbaru yang
  diekspor), realtime history, email template, auth hooks, saved
  queries: state operasional / instance-level, bukan isi proyek.
- **Default kolom** di luar `id`/`created_at`: model `ColumnDef` tidak
  punya field default, jadi default kustom (mis. dari schema/apply)
  hilang saat export/import.
- **File storage yang hilang** saat export (`missing: true`) dilewati
  saat import (dilaporkan di `warnings`).

## Batasan yang diketahui

- Export JSON lewat HTTP: body JSON server dibatasi 10 MiB, multipart
  50 MiB. Proyek dengan file storage besar sebaiknya tetap memakai
  backup server-side lama (`POST /api/v1/:ref/backups`, pg_dump + tar).
- Import menembak `fb_notify_*` trigger per baris (sama seperti insert
  biasa): import ribuan baris = ribuan event realtime `NOTIFY`.
- Webhook secret **ikut** diekspor (perlu untuk restore identik) —
  perlakukan file export sebagai dokumen sensitif (lihat "Keamanan").
- Rollback import tidak menghapus file storage yang sudah ditulis di
  langkah (1) — file yatim tidak terlihat API (tanpa baris
  `forge.files`) dan ditimpa ulang bila import diulang.

## Keamanan

File export berisi: kode edge function, definisi RPC, dan **secret
webhook**. Jangan dibagikan / di-commit; simpan seperti kredensial.
File export TIDAK berisi: nilai `project_secrets`, `google_client_secret`,
kunci API proyek, `jwt_secret`, hash sandi end-user.

## Tes

`./test-backup-export.sh` (dari `backend/`): tsc + server :3103 + DB
throwaway `forgebase_bs_backup`. Alur: proyek sumber (2 tabel FK,
6 baris incl. `numeric`/`date`/`bigint`/`jsonb`/`vector`, 2 indeks,
2 RPC, 1 trigger, policy, column privilege, webhook, edge function +
jadwal cron, secret, settings, bucket + storage policy + 1 file) →
snapshot → export → cek export (tanpa nilai secret / apiKey, dengan
secret webhook) → **hapus proyek sumber** → import ke proyek baru →
bandingkan field-per-field (harus identik) → cek fungsional (baca
dengan api key baru, RPC `add_two(2,3)=5`, insert dengan trigger
aktif) → kasus negatif (409/400/404) → regresi backup lama → CLI
export/import `--create`. Hasil: **87/87 PASS**.
