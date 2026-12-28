# Emarah Travel

Back-office software for travel agencies with several branches: ticket sales, cashbook, client dues, statement matching and reports, all read from one double-entry ledger.

## What it does

- **Quick sales**: air tickets, reissues, refunds, voids, extra baggage, EMDs and other services; group bookings; import of unpaid tickets from Excel; printable invoices with a layout you can change
- **GDS hub**: reads Amadeus AIR files (or Excel/CSV), one by one or from a watched folder, and fills the sale form
- **Cashbook**: daily cash sheet, expenses, vendor payments, collections, transfers between drawers and banks, foreign-currency receipts
- **Clients and dues**: credit limits, oldest-invoice-first collection, advances, bill adjustments, passports, quotations, follow-ups
- **Reconciliation**: bank statements, B2B portal statements and IATA BSP bills against what was entered
- **Reports**: profit and loss per branch, sales statement, unified ledger, client statement, PLV / airline incentive
- **Control**: roles and permissions, branch separation, receipt verification, ADM/ACM, full audit history

## How the accounts work

Every sale, receipt, expense and transfer writes one balanced journal (`src/server/engine.ts`, `src/server/ledger.ts`). The database refuses a journal whose debits and credits differ. Nothing is overwritten: a change or deletion voids the old journal and writes a new one. All balances and reports are sums over that ledger.

## Run it

```bash
cp .env.example .env      # fill in DB_PASSWORD and SETUP_CODE
docker compose up -d --build
```

The app listens on `127.0.0.1:8096`. Put a web server with HTTPS in front (`deploy/nginx.conf`), open the site and enter the setup code to create the first Super Admin. A copy of the database is written to `backups/` every day and kept for 14 days.

Restore a copy: `docker compose exec -T db pg_restore -U travel -d travel --clean --if-exists < backups/travel-YYYY-MM-DD.dump`

## Develop

Node 22.18 or newer and PostgreSQL 16.

```bash
npm install
npm run dev        # API on :8080, reads .env
npm run dev:web    # pages on :5173
npm test           # needs an empty database: DATABASE_URL=postgres://…/travel_test (it is wiped)
```

Developed by [Emarah IT](https://www.emarahit.com). All rights reserved.
