# Emarah Travel

Back-office software for travel agencies with several branches: ticket sales, cashbook, client dues, statement matching and reports, all read from one double-entry ledger.

## What it does

- **Quick sales**: air tickets, reissues, refunds, voids, extra baggage, EMDs and other services; group bookings; usual prices per service; import of unpaid tickets from Excel; printable invoices with a layout you can change
- **GDS hub**: reads Amadeus AIR files, Sabre IUR files and Excel/CSV lists, one by one or from a watched folder, and fills the sale form; several waiting tickets can become one group
- **Cashbook**: daily cash sheet, expenses, vendor payments, collections, transfers between drawers and banks, foreign-currency receipts; entries and receipts can be corrected under the same number
- **Clients and dues**: credit limits, oldest-invoice-first collection, dues by age, advances, bill adjustments, passports, quotations that turn into sales, follow-ups
- **Reconciliation**: bank statements, B2B portal statements and IATA BSP bills against what was entered; a missing bank line can be entered from the list (.xlsx, .xls, .csv, BSP also as PDF)
- **Reports**: profit and loss per branch, sales statement, unified ledger, client statement, sales targets, PLV / airline incentive; every list as Excel or CSV
- **Messages**: e-mail (SMTP) and SMS (any HTTPS service) after a sale or a payment, WhatsApp links, password reset by e-mail
- **Control**: roles and permissions, branch separation, receipt verification, ADM/ACM, full audit history
- **Languages**: English and Bengali screens; printed papers in either one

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

Texts are written in English in the code. Their Bengali is in `src/web/bn.ts`: add a line there for a new text, with `{}` where a name or number stands.

Developed by [Emarah IT](https://www.emarahit.com). All rights reserved.
