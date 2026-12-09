# zei-ops

A multi-distributor purchasing and receiving tool for small retailers who buy the same product from several distributors. It stores each distributor's cost for each product, records receiving as cost lots, and helps build supplier orders. The first adapter is Shopify: everything the tool stores lives in Shopify metaobjects, and the app keeps no database of its own.

This repo is public. It holds product code and product docs only. Each store that uses zei-ops has its own private deployment repo for its config, templates and spec.

## Read first

- `docs/architecture.md`: code boundaries, interfaces, data model, the receiving save sequence and the extractor interface.
- `docs/invariants.md`: rules that must always hold, each with a test.
- `docs/decisions.md`: product decisions and why. Read it before starting work. Add an entry whenever a decision is made.

If the code and the docs disagree, stop and ask. Don't quietly pick one.

## Stack

- Shopify app made with Shopify CLI (React Router template, Node 20+), embedded in Shopify Admin.
- Shopify Admin GraphQL API, version 2026-10.
- Invoice extraction is a separate Python service using only free tools by default: PyMuPDF/pdfplumber for PDFs with text, and OpenCV (straightening, finding table rules) with the Tesseract command line for scans.
- Hosting: two Fly.io apps that stop when idle (the Node app, public; the Python extractor, private network only).

## Code boundaries

- `packages/core`: domain logic with no Shopify and no store config in it. It never imports from an adapter or an app.
- `packages/adapter-shopify`: the only place that uses Shopify field keys, GIDs and Admin API calls.
- `apps/shopify-admin`: the embedded Admin screens.
- `services/invoice-extract`: the Python invoice extractor. It runs on its own. All extraction goes through the `Extractor` interface and the `ExtractionResult` JSON Schema; implementations (`TemplateExtractor` now, `VisionModelExtractor` later) are chosen by config. Nothing outside the service may depend on a specific implementation.

## Rules

- **This repo is public.** Never commit any store's name, store domain, IDs, distributor list, invoices, costs or sales data. Use synthetic fixtures (for example "Acme Wholesale", "Northside Distributors"). Real invoices for the extractor test set stay in the deployment repo.
- **Never commit secrets.** API keys, access tokens and `.env` files stay out of git.
- **Invariants** are in `docs/invariants.md`. Each needs a test before its feature ships. Never loosen, skip or delete an invariant test to get a green build. Stop and ask instead.
- **Dev store first.** Tests and local runs use a Shopify development store. The adapter refuses any store domain that is not on the allowlist set by deployment config.
- **Inventory changes** go only through `inventoryAdjustQuantities`, always with a reference to the lot and an `@idempotent` key. There are two kinds: the received quantity (reason `received`, key = the lot handle), and a shelf-count correction entered at receiving just before it (reason `correction` or `shrinkage`, key = `count-<lot handle>`). The key is required from API 2026-04 onward.
- **All metaobject writes are upserts by handle**, so a retry can never create a duplicate.
- **Lots come only from receiving and the go-live opening step.** The Receive stock flow creates `receiving_lot` entries, and a one-time opening step at go-live creates one opening lot per product with stock, with no inventory change. Imports create supplier offers only.
- **MOQ only flags.** It must never change suggested quantities.
- **No new inventory permissions.** Only people who already have Shopify Admin access use the app.
- **Receiving hardware:** a desktop with a USB barcode scanner, which types the code and presses Enter. Don't add camera scanning.

## Working style

- Keep changes small and reviewable, one build step per PR.
- At the end of a session, add any new decisions to `docs/decisions.md` with the date and the reason.
