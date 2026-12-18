# Browser tests (Playwright)

End-to-end tests that drive the app's screens in a real browser against a
Shopify **development store**, then check the result in Shopify itself through
the Admin API. They cover the receiving and stock flows that were tested by
hand before.

## How a run works

1. Playwright builds the app and starts it on `localhost` (its own SQLite
   session table), unless `E2E_START_APP=0`.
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

## Settings

| Variable | |
| --- | --- |
| `E2E_SHOP` | The dev store, `name.myshopify.com` |
| `ZEI_OPS_ALLOWED_STORES` | Must include `E2E_SHOP` |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` | The app's client ID and secret |
| `ZEI_OPS_LOCATION` | Only if the store has more than one location |
| `E2E_APP_URL`, `E2E_START_APP=0` | Test an app that's already running (it must have the robot's session) |
| `E2E_RUN_ID` | Name for this run's records (default: a timestamp) |
| `E2E_TRACE=1` | Keep a Playwright trace of failed tests |

Store-specific values live in each deployment's private repo, which runs these
tests in its own CI. Don't run them from this public repo's CI: screenshots and
logs show store data.

## Run by hand

```sh
npx playwright install chromium     # once
E2E_SHOP=… ZEI_OPS_ALLOWED_STORES=… SHOPIFY_API_KEY=… SHOPIFY_API_SECRET=… npm run e2e
```
