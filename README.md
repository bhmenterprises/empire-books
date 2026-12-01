# Empire Books

Balanced double-entry books for every company (BHM Enterprises, Power Source Automotive, AI Solutions, COUP Atelier), built automatically from the apps that already hold the money records, and checked against the bank.

- **Where the numbers come from:** invoices and payments from the Revenue Engine, receipts from Receipts, wins from the Money Desk. Junk and unwanted car wins (junk-car-sweep, car-deal-hunter, car-listing-sweep) are Power Source income; other Money Desk plays go to AI Solutions. Pulled every 30 minutes and on "Sync now". Pulling the same record twice never books it twice. A changed or voided record is reversed and rebooked, never edited in place.
- **Cash and accrual:** every report can be shown either way. Cash counts income when paid; accrual counts it when invoiced. Sales tax collected is never counted as income.
- **Between the companies:** card payments for one company that come in through another company's Stripe (Power Source through AI Solutions) leave the first company owed and the second owing, and the two sides are checked against each other.
- **Checks:** debits equal credits for every company on both bases, the balance sheet balances, and what the companies owe each other matches.
- **Bank check:** drop in each account's monthly statement (CSV). Each line is matched to a booked money movement of the same amount within 5 days. What's left on either side is listed.
- **For the accountant:** the journal downloads as a CSV for any company, period and basis.
- **For Jarvis:** `GET /books/api/summary` gives this month's and this year's profit per company on both bases, receivables, what the companies owe each other and the checks.

## Running it

It runs on the server behind Funding OS, like Receipts: `sudo funding-os install-books`. It listens only on 127.0.0.1, port 10300, and Funding OS passes `/books/` through to it for administrators.

Everyday commands: `sudo books status`, `sudo books logs`, `sudo books restart`, `sudo books update` (it checks GitHub every 10 minutes by itself).

## Tests

    npm test     # Node 24
