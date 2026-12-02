# Investigasi: Kenapa Auto-Deploy Railway "Unavailable" (Service `forgebase`)

> Tim ForgeBase Base Server — 2026-12-02.
> Repo diperiksa: `sakurabeatmedia-gif/Forgebase`, `main @ a9181c32`
> (clone segar, HEAD terverifikasi `a9181c32e6eaf4ab337c386a24ecf7bfefd0c999`).
> Project Railway: `respectful-emotion`, service: `forgebase`,
> domain: `forge.sbmedia.my.id`.

## Ringkasan eksekutif

**Penyebabnya BUKAN di repo/konfigurasi dan BUKAN batasan paket/plan.**
Auto-deploy Railway diatur sepenuhnya di sisi Railway (dashboard + integrasi
GitHub App) — tidak ada satu pun file di repo ini yang bisa menghidupkan atau
mematikannya. Gejala yang sama terjadi di service saudara `sb-git` (project
`gleaming-reprieve`, repo berbeda), jadi penyebabnya ada di lapisan yang sama
untuk kedua service: **koneksi GitHub di akun/workspace Railway** (akun GitHub
yang terhubung dan/atau instalasi Railway GitHub App).

Kandidat pemicu paling kuat menurut dokumentasi resmi Railway: **insiden
keamanan Railway 21 Oktober 2026 — Railway mencabut (revoke) semua koneksi
GitHub sebagai tindakan pengamanan**, dan koneksi yang dicabut harus
disambungkan ulang secara manual sebelum Railway bisa menarik repo lagi.
Perbaikan hanya bisa dilakukan pemilik di dashboard Railway + pengaturan
GitHub App — tidak bisa diperbaiki dari repo, dan tidak dilakukan dalam item
ini karena dilarang menyentuh live.

## Bukti 1 — Repo tidak mengatur auto-deploy (tidak ada yang bisa diperbaiki di sini)

- `railway.json` hanya berisi `build.buildCommand`, `build.builder`
  (`NIXPACKS`), `deploy.healthcheckPath`, `deploy.healthcheckTimeout`,
  `deploy.restartPolicy*`, `deploy.startCommand`. **Tidak ada field
  auto-deploy** — skema resmi Railway (`railway.schema.json`) memang tidak
  menyediakan pengaturan auto-deploy di file ini.
- Pencarian seluruh repo (semua `.md`, `.json`, `.toml`, `.sh`, `.yaml/.yml`)
  untuk `autodeploy|auto-deploy|auto deploy`: **nol hasil**.
- Tidak ada direktori `.github/` di repo (tidak ada GitHub Actions). Ini
  **bukan** penyebab: fitur "Wait for CI" Railway memang butuh workflow,
  tapi itu fitur opsional — ketiadaannya tidak mematikan auto-deploy.
- `nixpacks.toml` dan `railpack.json` hanya mengatur cara build
  (Node.js untuk monorepo `backend/` + `dashboard/`); keduanya tidak
  berhubungan dengan pemicu deploy.
- `deploy/README.md` sendiri sudah mencatat dengan benar bahwa hal-hal
  tertentu "tidak bisa dideklarasikan di `railway.json` — dibuat di dashboard
  / CLI Railway" (ditulis soal Volume; prinsip yang sama berlaku untuk
  auto-deploy).

## Bukti 2 — Dokumentasi resmi Railway: auto-deploy mati = soal izin/koneksi GitHub

Sumber: `https://docs.railway.com/deployments/github-autodeploys`
(diakses 2026-12-02):

> "Autodeploy might be disabled when the project was missing required GitHub
> permissions, or if a project member disabled it previously. To re-enable
> autodeploy, click **Enable**."
>
> "Autodeploy works only when at least one project member has a connected
> GitHub account with contributor access to the repository. Public
> repositories where no project member has contributor access cannot use
> autodeploy."
>
> "If autodeploy is disabled and cannot be re-enabled, check the following:
> 1. At least one project member has a connected GitHub account with
>    contributor access to the repository.
> 2. The Railway GitHub App has access to the repository in GitHub
>    installation settings.
> 3. The Railway GitHub App has no pending permission updates in GitHub.
> 4. After resolving access or permissions issues, wait a few minutes for
>    Railway caches to refresh.
> 5. Disconnect and reconnect the repository in your service settings.
> 6. In the project canvas, click **Add -> GitHub Repository -> Refresh**
>    to force a cache refresh.
> 7. If the issue persists, uninstall and reinstall the Railway GitHub App."

Semua 7 langkah berada di dashboard Railway / pengaturan GitHub — tidak satu
pun di repo.

## Bukti 3 — Insiden keamanan Railway 21 Oktober 2026 mencabut koneksi GitHub

Sumber: `https://blog.railway.com/p/security-disclosure-recommendation-recover-failing-deploys`
dan jawaban support Railway di `https://station.railway.com` (diakses 2026-12-02):

> "GitHub connections were revoked during the incident and must be reconnected
> before Railway can pull from your repository."
>
> "Autodeploy only works when at least one project member has a connected
> GitHub account with contributor access to the repository. In a team project,
> the member who originally connected the repository is the one who needs to
> reconnect."
>
> "Our incident response reset every Railway GitHub App installation, which is
> the usual cause of this."

Celah yang diketahui Railway (jawaban support, kasus "Automatic GitHub deploy
is triggered but gets cancelled"): saat GitHub App di-uninstall, *deployment
trigger* internal service ikut terhapus, dan install ulang App **tidak**
membuat trigger itu kembali — perbaikannya adalah disconnect lalu reconnect
repo **di service itu sendiri** (Settings → Source). Ini menjelaskan gejala
yang diamati: push ke `main` tidak memicu apa-apa, tapi deploy manual
("Check for updates" → "Update") tetap berhasil — koneksi tarik (pull) repo
masih jalan, hanya pemicu otomatisnya yang hilang.

**Catatan kejujuran:** tanpa akses dashboard live, item ini **tidak bisa
membuktikan** mana dari tiga sub-penyebab berikut yang tepat di akun ini —
(a) akun GitHub pemilik belum reconnect pasca-insiden,
(b) instalasi Railway GitHub App kehilangan akses ke repo
`sakurabeatmedia-gif/Forgebase`,
(c) deployment trigger service terhapus.
Ketiganya diperbaiki oleh langkah yang sama (lihat "Perbaikan" di bawah),
jadi ketidakpastian ini tidak menghalangi perbaikan.

## Bukti 4 — Bukan batasan paket/plan

- Dokumen resmi paket Railway (`https://docs.railway.com/pricing/free-plan`,
  diakses 2026-12-02) membatasi Trial/Free pada: kredit ($5 sekali / $1
  per bulan), vCPU/RAM, jumlah service, volume, serta — khusus Free —
  custom domain, cron job, dan pilihan region. **Auto-deploy tidak ada di
  daftar batasan paket mana pun.**
- Fakta live memperkuat ini: deploy **manual** di service yang sama berhasil
  berulang kali. Kalau paket melarang deploy, deploy manual pun akan gagal.
  Yang hilang hanya pemicu otomatisnya, bukan kemampuan deploy.
- Service `sb-git` di project lain mengalami hal yang sama — dua project
  berbeda hampir tidak mungkin sama-sama kehabisan kuota paket pada saat
  yang sama dengan gejala yang identik; satu penyebab bersama di lapisan
  integrasi GitHub jauh lebih masuk akal.

## Yang TIDAK diperbaiki dari sisi repo — dan kenapa

Tidak ada perubahan kode/konfigurasi yang dilakukan dalam item ini, karena:

1. Tidak ada pengaturan auto-deploy di repo yang bisa diubah (Bukti 1).
2. Satu-satunya "perbaikan repo" yang kadang disarankan orang — menambah
   GitHub Actions workflow — tidak relevan: workflow hanya mengaktifkan
   fitur opsional "Wait for CI", bukan auto-deploy itu sendiri.
3. Mengubah `railway.json`/`nixpacks.toml`/`railpack.json` demi auto-deploy
   adalah perubahan kosmetik yang tidak berpengaruh dan berisiko merusak
   build yang saat ini jalan.

## Perbaikan yang harus dilakukan pemilik (dashboard + GitHub, ~10 menit)

> ⚠️ Langkah-langkah ini MENYENTUH live dan HANYA boleh dilakukan pemilik
> (atau koordinator dengan akses dashboard). Tim ini tidak melakukannya.

1. **Railway → Account Settings → Connected Accounts**: pastikan akun GitHub
   yang dipakai terhubung. Kalau terputus, disconnect lalu reconnect.
   Kalau project tim: yang reconnect harus **member yang dulu pertama kali
   menghubungkan repo** (Railway mensyaratkan itu).
2. **GitHub → Settings → Applications → Installed GitHub Apps → Railway**:
   pastikan Railway ter-install dan punya akses ke repo
   `sakurabeatmedia-gif/Forgebase` (dan repo `sb-git` untuk service saudara).
   Periksa juga tidak ada *pending permission updates*.
3. **Railway → service `forgebase` → Settings → Source**: disconnect repo,
   lalu reconnect repo yang sama dengan branch **`main`**.
4. Di halaman yang sama, klik **Enable** pada auto-deploy bila masih
   tertulis disabled/unavailable. Tunggu beberapa menit (cache Railway).
5. Bila belum pulih: di canvas project, **Add → GitHub Repository →
   Refresh**; langkah terakhir: uninstall lalu install ulang Railway
   GitHub App, kemudian ulangi langkah 3.
6. **Verifikasi** (ini bukti perbaikannya): push satu commit kecil ke `main`
   — deployment baru harus muncul otomatis di tab **Deployments** tanpa
   menekan tombol apa pun. Bila tidak muncul, kirim ke support Railway
   (`station.railway.com`) dengan: nama project/service/environment, nama
   repo, nama branch, dan SHA + timestamp UTC commit yang tidak ter-deploy.

## Prosedur sementara

Selama auto-deploy belum diperbaiki, pakai prosedur deploy manual tersingkat
di `docs/deploy-manual.md` (Settings → Source → "Check for updates" →
"Update", atau `Ctrl+K` → Deploy Latest Commit).
