# ForgeBase — Ownership Transfer (Serah Terima)

This document is part of the sale package. On purchase, the buyer receives
full ownership of ForgeBase: all source code, migrations, dashboard,
documentation, and the rights in `LICENSE`. The seller keeps no account,
no cloud, no backdoor, and no ongoing obligation unless a separate
support agreement is signed.

## What the buyer gets

- Full source: `backend/` (Node.js + TypeScript + Fastify) and `dashboard/`
  (React + Vite + Tailwind), including `SPEC.md`.
- Database: `backend/migrations/001_init.sql` (schema `forge` + helpers).
- Install docs: `README.md` (one-command-chain install).
- No seller credentials are shipped. The live-site admin (`admin@forgebase.local`)
  exists only on the seller's live instance and is **not** part of the sale.
  The buyer creates their own first admin with `npm run seed`.
- The buyer must change `ADMIN_JWT_SECRET` and the Postgres password in
  `.env` before any production use.

## Domain — 2 options (buyer chooses)

The live website runs on **`forge.sbmedia.my.id`** (a subdomain of `sbmedia.my.id`,
owned by the seller). A seller's domain will not necessarily match the
buyer's company name, so the buyer picks one:

### Option 1 — Take the domain/subdomain with the purchase
- The seller transfers `forge.sbmedia.my.id` (DNS record pointing at the
  buyer's server) — or, if agreed, the whole `sbmedia.my.id` domain.
- Best when the buyer is happy with the ForgeBase name and wants the live
  URL to keep working.
- Seller action: update the DNS record to the buyer's server IP and hand
  over any DNS-panel access needed for that record.

### Option 2 — Buyer uses their own domain
- The buyer points their own domain/subdomain (e.g. `api.buyercompany.com`)
  at their server and sets `VITE_API_URL` / the backend `HOST` accordingly.
- `forge.sbmedia.my.id` stays with the seller and is switched off after
  handover.
- This is the recommended option when the buyer's company name differs
  from the seller's domain.

In both cases the product itself has no hard-coded domain: the backend
serves the dashboard from `dashboard/dist`, and the dashboard reads its API
base from `VITE_API_URL` at build time.

## Handover checklist

- [ ] Buyer has the full source (this folder) and confirms `README.md`
      install works on their machine.
- [ ] Buyer ran `backend/test-e2e.sh` and all 30 checks pass.
- [ ] Buyer created their own admin and changed all secrets.
- [ ] Domain option (1 or 2) chosen and DNS updated.
- [ ] Live instance on the seller's machine shut down.
