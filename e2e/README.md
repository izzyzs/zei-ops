# Browser tests (Playwright)

End-to-end tests that drive the app's screens in a real browser against a
Shopify **development store**, then check the result in Shopify itself through
the Admin API. They cover the receiving and stock flows that were tested by
hand before.

## How a run works

1. Playwright builds the app and starts it on `localhost`, unless
   `E2E_START_APP=0`. The app's database is the fixed file
   `apps/shopify-admin/prisma/dev.sqlite`, fresh on a CI machine. On your own
   machine that's your `shopify app dev` database, so the tests refuse to run
   there unless `E2E_ALLOW_DEV_DB=1` (move the file aside first).
2. Before the first write, the tests refuse to go on unless the store is on
   `ZEI_OPS_ALLOWED_STORES` **and** Shopify reports it as a development store
   (`shop.plan.partnerDevelopment`).
3. It gets the app's Admin API token for the store with the client credentials
   grant (app and store in the same Dev Dashboard organization) and stores it as
   the sessions of a test staff member, **E2E Robot**. Every record the tests
   make is signed "E2E Robot", and every product, invoice and distributor they
   make is named "E2E …" with the run's id (each run has its own distributor),
   so they're easy to find and clear. Store setup must already have run on the
   store (the app's Home page); the tests stop with a message if it hasn't.
4. Each page is opened the way Shopify Admin opens it in its iframe
   (`embedded=1`, `shop`, `host`, `id_token`), with a session token signed with
   the app's secret. The app's real sign-in code checks it.
5. App Bridge only runs inside Admin, so the tests swap in a small stand-in
   (`support/app-bridge-stub.ts`) that adds the session token to the app's
   requests and handles in-app links.
6. After each step, the test reads Shopify directly (`support/store.ts`, its
   own GraphQL, never the app's adapter): on-hand, lots, counts, offers, receipts.
   Shopify's search lags new records, so list checks retry for a while, and
   on-hand must stay at its new number for a few seconds (no late second change).

## What it does not cover

- Shopify Admin's own login page and iframe. Shopify blocks automated logins
  (captcha), so the robot signs in with a signed token instead.
- Shopify's product picker. "Search by name" gets the product the test queues.
- Webhooks, when the app runs on localhost. Jobs are called directly instead.
- A sale and refund on Margins: the app has no scope to create orders.

## Flows

| File | Hand test | Checked in Shopify |
| --- | --- | --- |
| `receive-open-invoice` | 1 | one open receipt, by the robot; opening it again makes no second one |
| `receive-count` | 2.1–2.2 | on-hand +6, then +10 in total; one lot of 10; two posted counts; offer cost; the Product costs page shows the offer and the lot with 10 left |
| `receive-shelf-fix` | 3, 4 | on-hand set to the shelf count then +delivery; no shelf box the 2nd time; Fix lowers on-hand by the difference, keeps the original count |
| `receive-quick-add` | 5 | product with one variant, barcode = SKU, tracked, vendor, picked + created tags, stock = count, a lot |
| `receive-close` | 6, 7 | freight and discount spread by line value; Cost per item = the lot's cost; edits after close logged; Reopen and close again |
| `adjust-stock` | 8 | New count sets on-hand exactly; −1 Damaged; no reason blocks |
| `z-stock-check` | 9 (no sale) | runs last: the ledger matches Shopify for every product; a change made straight in Shopify is booked once |

The run's records (products, invoices, lots, counts, offers, its distributor)
are deleted at the end unless `E2E_KEEP=1`.

## Settings

| Variable | |
| --- | --- |
| `E2E_SHOP` | The dev store, `name.myshopify.com` |
| `ZEI_OPS_ALLOWED_STORES` | Must include `E2E_SHOP` |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` | The app's client ID and secret |
| `ZEI_OPS_LOCATION` | Only if the store has more than one location |
| `ZEI_OPS_PUBLICATIONS` | Set to `*,-Online Store` to also check Quick add's sales channels. The app needs the `read_publications` and `write_publications` scopes on the store |
| `E2E_APP_URL`, `E2E_START_APP=0` | Test an app that's already running (it must have the robot's session) |
| `E2E_RUN_ID` | Name for this run's records (default: a timestamp) |
| `E2E_TRACE=1` | Keep a Playwright trace of failed tests |
| `ZEI_OPS_JOB_SECRET` | Any value; the app and the stock-check test share it |
| `E2E_ALLOW_DEV_DB=1` | Allow a run outside CI (see step 1) |
| `E2E_KEEP=1` | Keep the run's records on the store (default: the teardown deletes them) |

Store-specific values live in each deployment's private repo, which runs these
tests in its own CI. Don't run them from this public repo's CI: screenshots and
logs show store data.

## Run by hand

```sh
npx playwright install chromium     # once
mv apps/shopify-admin/prisma/dev.sqlite /tmp/   # keep your dev database out of it
E2E_ALLOW_DEV_DB=1 E2E_SHOP=… ZEI_OPS_ALLOWED_STORES=… SHOPIFY_API_KEY=… SHOPIFY_API_SECRET=… npm run e2e
```
