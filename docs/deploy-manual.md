# Deploy Manual ForgeBase di Railway (Prosedur Tersingkat)

> Berlaku selama auto-deploy Railway masih tertulis "unavailable".
> Service: `forgebase` — project Railway `respectful-emotion` — domain `forge.sbmedia.my.id`.
> Repo: `sakurabeatmedia-gif/Forgebase`, branch `main`.
> Terakhir diperbarui: 2026-12-02 (Tim ForgeBase Base Server).

## Cara 1 — Dashboard (paling singkat, ~1 menit)

1. Buka Railway → project `respectful-emotion` → service `forgebase`.
2. **Settings → Source → "Check for updates" → "Update"**.
   - Alternatif yang sama hasilnya: tekan `Ctrl+K` (atau `Cmd+K`) → **Deploy Latest Commit**.
3. Tunggu build selesai di tab **Deployments** (status `SUCCESS`).
4. Verifikasi: buka `https://forge.sbmedia.my.id/health` — harus `200 OK`.

## Cara 2 — Bila tombol "Update" tidak muncul / tidak ada commit baru

1. `Ctrl+K` → **Deploy Latest Commit** (deploy ulang commit terakhir dari branch `main`).
2. Bila tetap tidak jalan: **Deployments → ⋯ pada deployment terakhir yang sukses → Redeploy**.
   - Catatan: redeploy hanya mengulang commit lama — untuk kode baru tetap butuh Cara 1.

## Yang TIDAK perlu dilakukan tiap deploy

- Tidak perlu push commit kosong — commit kosong tidak memicu apa-apa selama
  auto-deploy mati (dan Railway mengabaikan empty commit bila watch path aktif).
- Tidak perlu ubah `railway.json`, `nixpacks.toml`, atau `render.yaml` —
  ketiganya tidak mengatur auto-deploy (lihat `docs/railway-autodeploy.md`).

## Setelah auto-deploy berhasil diperbaiki

Hapus file ini dari prosedur harian: tiap push ke `main` akan deploy sendiri.
Verifikasi perbaikan dengan satu push kecil, lalu cek deployment muncul
otomatis di tab **Deployments** tanpa menekan tombol apa pun.
