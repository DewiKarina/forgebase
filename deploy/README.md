# ForgeBase demo deploy — forge.sbmedia.my.id

Target: demo publik supaya pembeli bisa coba login, buat project, dan
lihat dashboard tanpa install apa-apa. Semua gratis, tanpa layanan
langganan.

## Prasyarat
- Satu server publik dengan IP publik (VPS apa saja). VM build saat ini
  TIDAK punya IPv4 publik (hanya IPv6 + IP internal), jadi demo tidak
  bisa di-host dari VM ini.
- Domain sbmedia.my.id dikelola di murah.co.id (nameserver
  ns3/ns4.murah.co.id).

## Langkah DNS (di panel murah.co.id)
1. Buka DNS management untuk sbmedia.my.id.
2. Buat / ubah record: `forge` A -> <IP publik server demo>.
3. Tunggu propagasi, cek: `dig +short forge.sbmedia.my.id`
   harus mengembalikan IP server demo, BUKAN 198.18.97.44.
   Catatan 2026-12-01: saat ini dig mengembalikan 198.18.97.44 dan
   curl https mengembalikan "200 Connection Established" dari proxy,
   artinya record saat ini bukan ke server web sungguhan.

## Langkah server (Ubuntu, Node 20+, Postgres 16)
```bash
git clone <repo-pembeli>/forgebase.git
cd forgebase
sudo apt-get install -y postgresql postgresql-contrib caddy
sudo -u postgres psql -c "CREATE USER forgebase WITH PASSWORD 'GANTI-INl';"
sudo -u postgres psql -c "CREATE DATABASE forgebase OWNER forgebase;"
psql "postgresql://forgebase:GANTI-INl@localhost:5432/forgebase" \
  -f backend/migrations/001_init.sql
cd backend
cp .env.example .env   # WAJIB isi ADMIN_JWT_SECRET acak yang panjang
npm install && npm run build
# jalankan sebagai service, contoh dengan systemd (lihat deploy/forgebase.service)
sudo systemctl enable --now forgebase
cd ../dashboard && npm install && npm run build
```

## Reverse proxy HTTPS (Caddy, gratis, auto TLS)
Pakai `deploy/Caddyfile` di repo ini:
```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```
Caddy akan menerbitkan sertifikat Let's Encrypt otomatis untuk
forge.sbmedia.my.id setelah DNS mengarah ke server ini.
Alternatif tanpa Caddy: `deploy/nginx.conf` (perlu certbot manual).

## Backup (sebelum serah terima ke pembeli)
```bash
./scripts/backup.sh   # pg_dump + arsip data/storage/ -> backups/
```

## Serah terima
Setelah demo jalan, jangan lupa: ganti ADMIN_JWT_SECRET, ganti password
admin demo, hapus data tes (`./backend/test-e2e.sh` membuat lalu
menghapus project tesnya sendiri), lalu ikutkan TRANSFER.md.
