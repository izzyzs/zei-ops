# zei-ops

A multi-distributor purchasing and receiving tool for small retailers who buy the same product from several distributors. It stores each distributor's cost for each product, records receiving as cost lots, and helps build supplier orders. The first adapter is Shopify: the tool's records live in Shopify metaobjects, except the FIFO cost ledger, which lives in the app's own Postgres database.

This repo is public. It holds product code and product docs only. Each store that uses zei-ops has its own private deployment repo for its config, templates and spec.

## Read first

- `docs/architecture.md`: code boundaries, interfaces, data model, the receiving save sequence and the extractor interface.
- `docs/invariants.md`: rules that must always hold, each with a test.
- `docs/hosting.md`: how a deployment is hosted (Fly, Postgres, schedule, secrets).
- `docs/decisions.md`: product decisions and why. Read it before starting work. Add an entry whenever a decision is made.

If the code and the docs disagree, stop and ask. Don't quietly pick one.

## Stack

- Shopify app made with Shopify CLI (React Router template, Node 22.12+), embedded in Shopify Admin.
- Shopify Admin GraphQL API, version 2026-10.
- Invoice extraction: AI reading is the main reader and runs in the app's own server (built Dec 26); the model is set in deployment config, with Haiku as the recommended default (decided Dec 14). If it fails, the app offers Try again or entering the sheet by hand; there is no automatic fallback reader. The Python template reader uses only free tools (PyMuPDF/pdfplumber for PDFs with text, OpenCV for straightening and finding table rules, and the Tesseract command line for scans). It is optional and not deployed: it runs locally as an accuracy check, and its output (.json) can be loaded on the Import invoice screen (hidden from the menu since Dec 18; it still opens at `/app/import`).
- Hosting: one Fly.io app (the Node app) that stops when idle, plus Postgres for Shopify sessions, the cost ledger, and the request form's catalog search copy and staff list.

## Code boundaries

- `packages/core`: domain logic with no Shopify and no store config in it. It never imports from an adapter or an app.
- `packages/adapter-shopify`: the only place that uses Shopify field keys, GIDs and Admin API calls.
- `packages/ledger-postgres`: the cost ledger's database code. No Shopify and no store config in it.
- `packages/request-form`: the request form's database code and sign-in (link, staff list, phone cookie, catalog search copy). No Shopify and no store config in it.
- `packages/invoice-reader`: AI invoice reading in the app server (the `Extractor` interface, the Claude reader, the reader config loader). No Shopify and no store config in it.
- `apps/shopify-admin`: the embedded Admin screens, the request form's page and the job routes.
- `services/invoice-extract`: the Python invoice extractor. It runs on its own, locally, and is not deployed. All extraction goes through the `Extractor` interface and the `ExtractionResult` JSON Schema; implementations (`VisionModelExtractor`, the main reader, in both languages with one prompt, and the optional `TemplateExtractor`) are chosen by config. Nothing outside the service may depend on a specific implementation.

## Rules

- **This repo is public.** Never commit any store's name, store domain, IDs, distributor list, invoices, costs or sales data. Use synthetic fixtures (for example "Acme Wholesale", "Northside Distributors"). Real invoices for the extractor test set stay in the deployment repo.
- **Never commit secrets.** API keys, access tokens and `.env` files stay out of git.
- **Invariants** are in `docs/invariants.md`. Each needs a test before its feature ships. Never loosen, skip or delete an invariant test to get a green build. Stop and ask instead. A PR that changes an invariant test says so in its first line.
- **Dev store first.** Tests and local runs use a Shopify development store. The adapter refuses any store domain that is not on the allowlist set by deployment config.
- **Inventory changes** go only through `inventoryAdjustQuantities`, always with a reference and an `@idempotent` key. There are four kinds: a received count (reason `received`, key = the `receiving_count` handle; one lot per product per invoice, decided Dec 16), a mistyped count fixed on the receipt screen (reason `correction`, key = the correcting count's handle, decided Dec 14), a shelf-count correction entered at receiving before the delivery is added (reason `correction` or `shrinkage`, key = `count-<lot handle>`), and a change from the Adjust stock screen (reason `damaged`, `shrinkage` or `correction`, key = `adj-<id>`). Each first saves its ledger entry as pending with the same key, then confirms it after Shopify accepts. The key is required from API 2026-04 onward.
- **The cost ledger never changes Shopify inventory.** Shopify is the authority on quantities; the ledger reads orders, refunds and on-hand counts from it (bookmark pull, webhooks, nightly check). The only thing the ledger writes back is each product's "Cost per item", kept equal to its oldest remaining lot's cost.
- **All metaobject writes are upserts by handle**, so a retry can never create a duplicate.
- **Lots come only from receiving and the go-live opening step.** The Receive stock flow creates `receiving_lot` entries, and a one-time opening step at go-live covers each product's stock with one lot per past delivery, newest first, plus one older estimated lot for units no delivery explains, with no inventory change (decided Dec 26). Imports create supplier offers and keep what was delivered; they never create lots.
- **MOQ only flags.** It must never change suggested quantities.
- **No new inventory permissions.** Only people who already have Shopify Admin access use the app.
- **Receiving keeps the store's paper flow** (decided Dec 16): staff scan products into an open invoice in the app instead of the POS; delivery stamps, scans, ink check-offs and short/over reconciliation stay on paper. New products are created in the app with Quick add (created with no stock, then received). Tags are picked from the store's existing tags; a new tag only by an explicit "Create tag".
- **Receiving hardware:** a desktop with a USB barcode scanner, which types the code and presses Enter. Don't add camera scanning to receiving.
- **Request form:** its own page on staff phones with its own light sign-in, outside Admin. It is add-only: it saves `customer_request` records and their photos, never changes stock or products, and never shows saved requests or customer contacts back (Q1–Q3). Phone camera scanning is allowed here. A request with only a description is unconfirmed: it never counts for ordering and closes on its own.

## Working style

- Keep changes small and reviewable, one build step per PR.
- At the end of a session, add any new decisions to `docs/decisions.md` with the date and the reason.
- A PR that changes what is built or decided also updates the docs it makes stale (`docs/`, the diagrams, this file) in the same PR.
