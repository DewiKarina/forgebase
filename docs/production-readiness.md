# Kesiapan Produksi — SMTP + NODE_ENV=production

> **Tim ForgeBase Base Server — Item 5.** Dokumen ini menyiapkan aktivasi,
> BUKAN mengaktifkannya. Tidak ada variabel live yang diubah, tidak ada
> kredensial yang diminta, tidak ada deploy. Semua nilai contoh di bawah
> ini PLACEHOLDER — ganti dengan nilai asli dari secret manager / panel
> Zoho saat aktivasi.
>
> Repo: `sakurabeatmedia-gif/Forgebase`, main `@ a9181c32`.
> Bukti tes lokal: `backend/test-p3-oauth-smtp.sh` (93/93 PASS) dan
> `backend/test-prodready-smtp.sh` (41/41 PASS, baru — khusus
> production + mock SMTP). Log: `logs-prodready/`, `p3-run.log`.

---

## 1. Ringkasan: apa yang sudah terbukti di kode

| Situasi | Perilaku (terverifikasi lokal) |
|---|---|
| `NODE_ENV=production` **tanpa** SMTP | `POST /auth/:ref/recover`, `POST /auth/:ref/magic-link`, `POST /auth/:ref/resend-confirmation` → **503**, **tanpa** token baru di `forge.auth_tokens`, **tanpa** baris baru di `forge.outbox`. Berlaku juga untuk email tak dikenal (tidak ada enumerasi). |
| `NODE_ENV=production` **tanpa** SMTP, signup | Signup tetap **201** + sesi JWT (confirm bersifat best-effort, lihat `backend/src/routes/projectAuth.ts`). Tidak ada token confirm dan tidak ada baris outbox confirm yang dibuat. |
| `NODE_ENV=production` **+ mock SMTP** | Confirm signup, reset password, magic link, dan resend-confirmation semuanya `delivery=smtp`, link tiba di SMTP, dan **bisa dipakai end-to-end** (confirm → `email_verified=true`; reset → login password baru 200, password lama 401; magic → JWT bisa `GET /me`; token sekali pakai — pakai ulang → 400; resend menghanguskan token lama). Outbox tetap kosong untuk ketiga jenis. |
| `NODE_ENV=production` + SMTP, lalu **SMTP mati** | `recover` → **503** `failed to send email via SMTP …`, **tanpa** fallback ke outbox. (Satu nuansa: lihat §5.) |
| Bukan production, tanpa SMTP | Perilaku lama dipertahankan: `200 delivery=outbox-dev`, link tercatat di `forge.outbox` (hanya dibaca pemilik proyek di console). |

Definisi "production" di kode: `process.env.NODE_ENV === "production"` —
definisi yang sama dipakai guard storage (`assertStorageReady`, `env.ts`)
dan gate SMTP (`isProduction`, `authExtras.ts`).

### Jalur kode (file:fungsi)

- `backend/src/env.ts` — `config.smtpHost/smtpPort/smtpUser/smtpPass/
  smtpFrom/smtpSecure` (`SMTP_HOST` dst.), `smtpConfigured`
  (`Boolean(config.smtpHost)`), `publicBaseUrl()` (`PUBLIC_URL` →
  `FRONTEND_URL` → `https://$DOMAIN` → `http://127.0.0.1:$PORT`),
  `requireForgeJwtSecret()`, `assertStorageReady()`.
- `backend/src/routes/authExtras.ts` — `isProduction`,
  `assertSmtpForSensitiveEmail(kind)` (gate 503 **sebelum** token dibuat),
  `sendAuthEmail()` (SMTP via nodemailer; safety net 503 bila ada pemanggil
  yang lupa gate; di produksi gagal kirim → 503, **tidak** fallback outbox),
  `sendEmailConfirmation()`, `emailDelivery()` (`"smtp"` / `"outbox-dev"`),
  `DEFAULT_TEMPLATES` (confirm / reset / magic).
- `backend/src/routes/projectAuth.ts` — signup memanggil
  `sendEmailConfirmation` dalam `try/catch` (best-effort → signup tetap 201).
- Token: reset & magic TTL **1 jam**, confirm TTL **24 jam**, sekali pakai,
  hanya hash SHA-256 yang disimpan (`forge.auth_tokens`); token mentah
  hanya ada di dalam link email, tidak pernah di respons API.

Pesan 503 yang akan dilihat pengguna (verbatim dari kode):

- Tanpa SMTP: `email is not configured on this server — password reset
  links / magic links / email confirmation are unavailable in production
  without SMTP. Set SMTP_HOST (and SMTP_PORT/SMTP_USER/SMTP_PASS) to
  enable them.`
- SMTP gagal kirim: `failed to send email via SMTP — password reset links
  / magic links / email confirmation are unavailable until the mail server
  is fixed.`

---

## 2. Variabel env yang HARUS diset sebelum aktivasi

Semua nilai contoh adalah **placeholder**. Jangan commit nilai asli.

### 2.1 Wajib untuk email (inti tugas ini)

| Variabel | Contoh nilai (placeholder) | Keterangan |
|---|---|---|
| `NODE_ENV` | `production` | Mengaktifkan gate fail-closed + guard storage. Tanpa ini, tanpa SMTP server jatuh ke outbox-dev. |
| `SMTP_HOST` | `smtp.zoho.com` | Lihat §3 (Zoho). Variabel inilah yang menentukan `smtpConfigured`. |
| `SMTP_PORT` | `587` | Default kode sudah `587` bila tidak diset — tapi tulis eksplisit supaya jelas. |
| `SMTP_USER` | `admin@sbmedia.my.id` | Mailbox Zoho pengirim (alamat lengkap). |
| `SMTP_PASS` | `<app-password-zoho>` | Kata sandi aplikasi Zoho (bukan kata sandi login biasa bila 2FA aktif — lihat §3). **Rahasia: isi hanya di Railway Variables / secret manager, jangan di file.** |
| `SMTP_FROM` | `SB Media <admin@sbmedia.my.id>` | Header `From:`. Bila kosong, kode memakai `SMTP_USER`, lalu `ForgeBase <noreply@localhost>` — yang terakhir akan ditolak Zoho. |
| `SMTP_SECURE` | *(tidak diset)* | `false`/kosong = STARTTLS (port 587). Set `true` **hanya** bila pakai port 465 (implicit TLS/SSL). Salah pasang = koneksi gagal = 503. |
| `PUBLIC_URL` | `https://forge.sbmedia.my.id` | Basis link di dalam email (`/auth/:ref/confirm?token=…` dst.). **Paling sering terlupa dan paling senyap akibatnya** (lihat §6). Alternatif: `DOMAIN=forge.sbmedia.my.id` (tanpa skema) — tapi `PUBLIC_URL` menang bila keduanya diset. |

### 2.2 Wajib agar server bisa start di production (bukan email, tapi akan menggagalkan aktivasi bila lupa)

| Variabel | Contoh nilai (placeholder) | Keterangan |
|---|---|---|
| `FORGE_JWT_SECRET` | `<isi-dengan-openssl-rand-hex-32>` | Minimal 32 karakter, bukan placeholder `change-…`. Bila hilang/pendek/placeholder, server **menolak start** (throw di `env.ts`). Sudah ada di live saat ini — verifikasi panjangnya sebelum aktivasi, jangan putar tanpa rencana (memutar membatalkan semua token console yang beredar). |
| `DATABASE_URL` | `postgres://<user>:<pass>@<host>:5432/<db>` | Sudah ada di live. Bila lupa, default mengarah ke `postgres://forgebase:forgebase123@localhost:5432/forgebase` (tidak ada di Railway → gagal koneksi). |
| `STORAGE_PERSISTENT` | `true` | Wajib bila driver disk di production — **atau** pakai driver S3 (`STORAGE_DRIVER=s3` + `S3_ENDPOINT`/`S3_BUCKET`/`S3_ACCESS_KEY`/`S3_SECRET_KEY`), **atau** `ALLOW_EPHEMERAL_STORAGE=true` (hanya deploy buangan — file upload hilang tiap redeploy). Bila tidak satu pun dipenuhi, server **menolak start**. Di Railway: tambah Volume, mount mis. di `/data/storage`, set `STORAGE_DIR=/data/storage` + `STORAGE_PERSISTENT=true`. |
| `PORT` / `HOST` | *(default `3000` / `0.0.0.0`)* | Umumnya sudah ditangani platform (Railway menyuntik `PORT`). |

### 2.3 Opsional / tidak berubah saat aktivasi

- `FORCE_HTTPS=true` — redirect HTTP→HTTPS + HSTS (bila TLS diakhiri di
  backend, bukan di proxy; bila di belakang Caddy/nginx, aktifkan juga di
  sisi proxy — lihat `deploy/README.md`).
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GITHUB_CLIENT_ID` /
  `GITHUB_CLIENT_SECRET` — OAuth console; bila kosong, endpoint menjawab
  501, tidak memengaruhi email.
- `RATE_LIMIT_AUTH` (default 100), `RATE_LIMIT_PROJECT_PER_MINUTE`
  (default 300), `RATE_LIMIT_GLOBAL` (default 5000) — tidak perlu diubah
  untuk aktivasi SMTP.
- `TURNSTILE_SECRET_KEY` / `HCAPTCHA_SECRET_KEY` — captcha signup/login;
  bila kosong, tidak ada captcha.

---

## 3. Pengaturan SMTP Zoho (dari dokumentasi publik Zoho)

Sumber: [Zoho Mail — SMTP Configuration](https://www.zoho.com/mail/help/zoho-smtp.html?zredirect=f&lb=fr&zsrc=bheader)
dan [IMAP/SMTP Configuration details](https://www.zoho.com/mail/help/imap-access.html).
Organisasi SB Media ("SB_Media", domain `sbmedia.my.id`) memakai paket
**Mail Free** → host untuk akun Free/personal adalah `smtp.zoho.com`.

| | Opsi A — TLS (disarankan) | Opsi B — SSL |
|---|---|---|
| `SMTP_HOST` | `smtp.zoho.com` | `smtp.zoho.com` |
| `SMTP_PORT` | `587` | `465` |
| `SMTP_SECURE` | *(tidak diset / `false`)* — STARTTLS | `true` — implicit TLS |
| Autentikasi | Ya (wajib) | Ya (wajib) |
| `SMTP_USER` | alamat mailbox lengkap, mis. `admin@sbmedia.my.id` | sama |
| `SMTP_FROM` | harus sama dengan mailbox/alias akun tersebut | sama |

Catatan Zoho yang wajib dicek saat aktivasi (bukan asumsi):

1. **Host pasti per akun/datacenter**: Zoho menulis bahwa detail server
   yang tepat untuk tiap akun ada di bagian **Server Configuration
   Details** di dalam akun Zoho itu sendiri. Bila akun SB Media berada di
   datacenter EU/IN/AU, host bisa berupa `smtp.zoho.eu` (dst.) — cek di
   panel Zoho sebelum menyalin `smtp.zoho.com` mentah-mentah.
2. **Organisasi berbayar** (bukan kondisi SB Media saat ini) memakai
   `smtppro.zoho.com` (port sama). Bila paket berubah ke berbayar,
   host harus diganti.
3. **2FA aktif → pakai app-specific password** sebagai `SMTP_PASS`,
   bukan kata sandi login biasa. (Bila 2FA mati, kata sandi akun biasa.)
4. **`From` harus cocok** dengan alamat/alias akun yang diautentikasi —
   itulah alasan `SMTP_FROM` harus diset ke mailbox yang sama.
5. **Batas kirim harian paket Free** berlaku — cek di panel Zoho; email
   auth (reset/magic/confirm) volumenya kecil, tapi jangan pakai mailbox
   ini untuk pengiriman massal.

### Bagaimana pengaturan ini dipetakan ke kode

`getTransporter()` (`authExtras.ts`) membuat transporter nodemailer
sekali (`host`, `port`, `secure`, `auth {user, pass}` bila salah satu
diisi). `secure=true` = implicit TLS (port 465); `secure=false` =
STARTTLS (port 587). Tidak ada opsi lain — jangan set `SMTP_SECURE=true`
bersamaan dengan port 587.

---

## 4. Urutan langkah aktivasi (satu langkah demi satu langkah)

> Dilakukan di Railway (tempat live berjalan) + panel Zoho. Tidak ada
> langkah yang mengubah kode — semua lewat variabel.

1. **Di panel Zoho** (akun `dewikarina036@gmail.com`, organisasi
   SB_Media): buka Server Configuration Details, catat host SMTP yang
   tepat untuk akun itu; pastikan mailbox pengirim (mis.
   `admin@sbmedia.my.id`) aktif; bila 2FA aktif, buat satu
   **app-specific password** untuk ForgeBase dan simpan di password
   manager — jangan ditempel di chat/file.
2. **Di Railway → service backend → Variables**, set (atau verifikasi
   yang sudah ada):
   `NODE_ENV=production`, `SMTP_HOST`, `SMTP_PORT=587`,
   `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`,
   `PUBLIC_URL=https://<domain-publik-ForgeBase>` (domain Railway atau
   domain custom yang sudah mengarah ke sana),
   `FORGE_JWT_SECRET` (verifikasi ≥ 32 karakter, bukan placeholder),
   `DATABASE_URL` (sudah ada), `STORAGE_PERSISTENT=true` +
   `STORAGE_DIR=/data/storage` (dengan Volume ter-mount) **atau**
   variabel S3.
   Jangan set `SMTP_SECURE` untuk port 587.
3. **Redeploy** (Railway redeploy service backend). Tunggu sampai
   deployment ACTIVE dan healthcheck sukses.
4. **Verifikasi server**: `GET /health` → 200. Cek log startup: tidak ada
   error `FORGE_JWT_SECRET …` / `Refusing to start: NODE_ENV=production
   with the disk storage driver …` (dua pesan itu berarti langkah 2
   belum lengkap — server tidak jalan sama sekali).
5. **Verifikasi email end-to-end dengan akun uji** (bukan akun asli
   pengguna): buat akun end-user baru di sebuah proyek → email confirm
   harus tiba di inbox (bukan di outbox console) → klik link →
   `email_verified=true`. Lalu `POST /auth/:ref/recover` → 200
   `delivery=smtp` → link reset dari inbox bisa ganti password dan login
   password baru berhasil. Lalu magic-link → verify → JWT bisa dipakai.
   Bila salah satu langkah gagal, lihat §6 sebelum mengubah apa pun.
6. **Verifikasi tidak ada kebocoran outbox**: `GET /api/v1/:ref/outbox`
   (console) harus tetap kosong untuk `kind` reset/magic/confirm
   sesudah langkah 5 — di production + SMTP, link tidak boleh mampir ke
   outbox.
7. **Bersihkan akun uji** (hapus user/proyek uji) dan catat tanggal +
   mailbox pengirim yang dipakai di catatan operasional.

---

## 5. Yang sudah diverifikasi lokal vs yang belum

### Terverifikasi lokal (mock SMTP, DB segar, server `:3330`/`:3319`)

- `test-p3-oauth-smtp.sh` — **93/93 PASS**: Run A production tanpa SMTP
  (503 + tanpa token + tanpa outbox, termasuk signup tetap 201);
  Run B dev + mock SMTP (reset/magic/confirm end-to-end via SMTP);
  Run C dev tanpa SMTP (outbox-dev dipertahankan).
- `test-prodready-smtp.sh` (baru, Item 5) — **41/41 PASS**: production +
  mock SMTP end-to-end (confirm, reset, magic, resend; token sekali
  pakai; link memakai `PUBLIC_URL`; outbox kosong) + SMTP mati di tengah
  jalan → 503 tanpa fallback outbox.
- `tsc` tidak dijalankan ulang di sini — tidak ada perubahan kode dalam
  tugas ini (hanya tes + dokumen baru).

### Nuansa yang ditemukan (bukan blocker, tapi dicatat jujur)

- **Token yatim saat SMTP gagal kirim**: di jalur `recover`, token dibuat
  dulu (`createAuthToken`) baru `sendAuthEmail` dipanggil. Bila SMTP mati
  di tengah jalan, request 503 TAPI satu baris token (hash-only) tertinggal
  di DB (TTL 1 jam). Token mentah tidak pernah keluar server — tidak ada
  di respons, outbox, maupun log server (dicek di tes: `grep
  reset-password?token=` pada log server = tidak ada) — jadi tidak bisa
  dipakai siapa pun. Berbeda dengan kasus "tanpa SMTP", di mana gate 503
  berjalan **sebelum** token dibuat (0 token). Bila tim mau, perbaikan
  kecil: buat token sesudah `sendAuthEmail` sukses, atau hapus token bila
  kirim gagal — di luar cakupan Item 5 (tidak diubah).
- **Signup tidak pernah gagal karena email**: di production tanpa SMTP
  maupun SMTP mati, signup tetap 201; pengguna baru itu tidak bisa
  menerima email confirm sampai SMTP diperbaiki (resend akan 503 juga).
  Itu perilaku yang disengaja (best-effort, mark-only).

### TIDAK bisa diverifikasi tanpa aktivasi nyata

- Pengiriman sungguhan lewat **Zoho** (hanya mock SMTP lokal yang diuji —
  protokol SMTP-nya sama, tapi autentikasi Zoho, app-password, dan batas
  paket Free belum diuji).
- Host SMTP pasti per datacenter akun SB Media (cek §3 butir 1).
- SPF/DKIM/DMARC `sbmedia.my.id` — berpengaruh ke deliverability
  (masuk inbox vs spam), bukan ke kode; dicek terpisah saat aktivasi.
- Perilaku Railway Variables / redeploy dan URL publik final.
- Klik link sungguhan dari inbox sungguhan (hanya link mock yang diklik
  di tes lokal).

---

## 6. Bila salah satu variabel lupa diset — apa yang terjadi

| Variabel lupa / salah | Gejala yang terlihat | Bahaya |
|---|---|---|
| `NODE_ENV` bukan `production` (dan tanpa SMTP) | Server jalan; recover/magic/resend → 200 `delivery=outbox-dev`, link tercatat di `forge.outbox` (bisa dibaca pemilik proyek di console). | Bukan kebocoran publik, tapi pengguna tidak menerima email apa pun — aktivasi "berhasil" palsu. |
| `SMTP_HOST` kosong di production | recover/magic/resend → **503** `email is not configured…`; signup tetap 201 tanpa email confirm. | Fungsional: reset/magic/confirm mati total sampai SMTP diset. |
| `SMTP_PORT` salah (mis. 465 tanpa `SMTP_SECURE=true`, atau 587 dengan `SMTP_SECURE=true`) | Koneksi/TLS gagal → **503** `failed to send email via SMTP…`; signup tetap 201. | Sama: email mati total. Periksa pasangan port+`SMTP_SECURE` dulu (§3). |
| `SMTP_USER` / `SMTP_PASS` salah | Autentikasi Zoho gagal → **503** `failed to send email via SMTP…`. | Sama. Bila 2FA aktif, ingat: pakai app-specific password. |
| `SMTP_FROM` kosong | Fallback ke `SMTP_USER`; bila itu pun kosong → `ForgeBase <noreply@localhost>` → Zoho menolak (From tidak cocok akun) → **503**. | Sama. Selalu set eksplisit. |
| `PUBLIC_URL` lupa (dan `DOMAIN`/`FRONTEND_URL` juga kosong) | Email **terkirim** (`200 delivery=smtp`) tapi link di dalamnya `http://127.0.0.1:<port>/auth/…` — **tidak bisa diklik dari luar**. Tidak ada error di server/log. | **Jebakan paling senyap.** Selalu uji klik link dari inbox sungguhan (langkah 5, §4). |
| `FORGE_JWT_SECRET` lupa / placeholder / < 32 karakter | Server **menolak start** (throw saat boot). Deploy gagal total, bukan cuma email. | Semua mati — cek log startup. |
| `STORAGE_PERSISTENT` lupa (driver disk, production) | Server **menolak start**: `Refusing to start: NODE_ENV=production with the disk storage driver…`. | Semua mati — mount Volume + set variabel, atau pindah ke S3. |
| `DATABASE_URL` lupa | Default ke Postgres lokal → koneksi gagal, server tidak start. | Semua mati. |
| `SMTP_PASS` berisi kata sandi login biasa padahal 2FA aktif | Autentikasi gagal → **503** `failed to send email via SMTP…`. | Sama seperti kredensial salah — buat app-specific password. |

---

## 7. Berkas terkait

- `backend/test-prodready-smtp.sh` — tes baru Item 5 (41 cek).
- `backend/test-p3-oauth-smtp.sh` — harness Fase 3/4 yang sudah ada
  (93 cek, dipakai ulang tanpa perubahan).
- `logs-prodready/` — log + capture SMTP dari tes Item 5.
- `p3-run.log` — log lengkap jalan ulang harness p3 (93/93 PASS).
