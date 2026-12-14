# Decisions log

Product decisions for zei-ops and why they were made. Newest entries go at the top. Format: date · decision · why. Store-specific decisions live in each deployment's own repo.

## 2026-12-14

- **The AI reading accuracy test uses a Python `VisionModelExtractor` in the extractor service.** It plugs into the same `Extractor` contract, checks and scorer as the template reader, so both are scored the same way on a deployment's hand-checked invoices. The production AI reading still runs in the app server (decided Dec 8) and will be ported to TypeScript with the same prompt and output shape once the test picks a model. Why: the scorer, schema and checks already exist in Python, and the test only needs to measure the model.
- **Staff open the request form as its own page, not a POS extension.** A page on staff phones, served by the same hosted app outside Admin, opened from a posted QR code. Sign-in is light: pick your name and enter a PIN once per phone; a name can be switched off and the QR code replaced. Why: a small store may run POS on one or two devices while requests come up on the floor, and the form only adds requests and shows nothing back, so a light sign-in is enough.
- **The request form scans barcodes with the phone camera.** The no-camera rule now covers receiving only.
- **Product search runs on the app's own copy of the catalog** (name, brand, barcode, variant) in its database, refreshed by product webhooks. Why: asking Shopify on every keystroke is too slow for a 15-second form.
- **Items not in the catalog are identified by a photo or upload, a description, an optional link, or a scanned barcode.** Photos are stored in Shopify Files and linked to the request. New fields `barcode`, `photo`, `link`. Why: a picture settles brand, shade and size; a barcode or link lets repeat requests be counted together; Shopify Files avoids separate file storage. Q1 widened to allow the photo file.
- **A description-only request is unconfirmed.** The app decides this from what was saved. Unconfirmed requests don't count for ordering, are shown on Build order for information only, and close themselves after a number of days set in deployment config (default 45). Why: a rushed moment shouldn't lose a request and vague requests can add up to a pattern, but there is no specific product to order. New invariant Q2.
- **The form is add-only; a returning customer gets a new request.** The form never shows or edits saved requests and doesn't match a new request to an earlier one. Why: matching adds work on the floor, and showing requests would put customer contacts on staff phones. Self-closing unconfirmed requests mean the person building orders never reconciles the two lists. New invariant Q3.
- **No separate front end for the whole app.** Receive stock, Adjust stock and Build order stay inside Admin, where Shopify's sign-in decides who can change stock. The Margins page starts inside Admin and is built so it can also be shown at its own address later, with an owner sign-in. The request form is the only page outside Admin. Why: Admin pages are the app's own web pages, so they aren't limited to Shopify's components (that limit applies to POS extensions); a full split would mean rebuilding sign-in and permissions for every screen.
- **Build order works on every screen size:** phones, tablets and laptops. It stays inside Admin, so on a phone it opens through the Shopify app or Admin in the browser.

## 2026-12-10

- **FIFO margins are part of phase 1, kept separate from order building.** Why: accurate product margins help diagnose a store as it is, and they don't depend on Build order.
- **The cost ledger lives in the app's own Postgres database; Shopify stays the authority on quantities.** Lots in Shopify keep only what came in and at what cost. What is left of each lot, and which lot each sale used, live in the ledger, which reads from Shopify and never changes Shopify inventory. This drops "the app keeps no database". `receiving_lot.quantity_left` is no longer used. Why: one write per sale in metaobjects would run into Shopify's limits, and Shopify can't add the costs up; data flowing one way, from Shopify to the ledger, keeps sync simple. New invariants L1–L6; R2 widened, R5 reworded.
- **Sync: a bookmark pull, webhooks and a nightly check.** The app regularly reads every order and refund updated since its bookmark, so a sale can arrive late but is never lost; webhooks only make it faster. A nightly check compares every product's on-hand with the ledger and books any difference. Unexplained increases go into the newest lot; unexplained decreases go into a damaged/stolen catch-all. Why: webhooks can be missed, and Shopify's API doesn't give apps the adjustment history or its reasons.
- **Adjust stock screen.** Manual stock changes are made in the app with a required reason. It saves the ledger entry as pending, changes Shopify with the same key, then confirms. Why: the reason reaches the ledger only if the change starts in the app.
- **The app keeps Shopify's "Cost per item" equal to the oldest remaining lot's cost**, writing it only when a lot runs out or a delivery arrives for a product with none left. Why: Shopify saves the cost on each sale, so its own profit report stays close to FIFO.
- **Order plans never pre-fill receipts.** Receiving always starts from the invoice that actually arrived, and an unfinished receipt stays open to everyone with receiving access.
- **One hosted app.** AI reading runs in the app's own server, and the Python reader is not deployed; it runs locally as an accuracy check. Why: one service to run, and the AI reading replaces the hosted OCR.
- **Margins start at go-live.** Sales before go-live are left to Shopify's own profit report, which saved a cost on each sale; the app imports no earlier sales. Why: an import would only repeat Shopify's numbers, and it would need wider order access.
- **Regular ordering comes after phase 1.** Once a store has placed its first real order, the app uses each distributor's `ordering_pattern` to show which orders are due and starts each with suggested quantities. Why: it turns a one-off order into a routine. Adding a distributor is using the app (create it, import its invoices, review the matches), not a build phase.
- **Editing a lot's cost re-costs the sales already made from it**, with a cost-change entry (old cost, new cost, when). Shopify's own report keeps the old cost for those sales. Why: otherwise one typo leaves the margins wrong for good.

## 2026-12-09

- **The staff request form is part of phase 1, and never changes stock or products.** Each request is a `customer_request` metaobject tied to the product, or free text when the item isn't carried. Invariant Q1 covers it. Why: suggested quantities should include hidden demand from the first real order on.

## 2026-12-08

- **Opening lots for products with no cost**. The opening lot takes the newest supplier offer's unit cost; with no offer, its cost is filled in from the first delivery received after go-live. Both are flagged as estimates (`cost_basis`). Products with zero or negative stock get no opening lot. Why: Shopify leaves sales with no cost out of its profit reports; an estimate from real distributor prices is closer than nothing.
- **Shelf count before receiving**. Before a line's delivery is added, the receiver can enter the shelf count. The app first corrects on-hand (reason `correction` if higher, `shrinkage` if lower), then adds the received quantity; both reference the lot, which keeps the shelf count and the on-hand it replaced. Invariant R2 now allows this correction, and R8 covers it. Why: this is how counts are fixed by hand today, and doing it in the app records every discrepancy.
- **Opening lots at go-live.** This replaces "No opening lots" (Dec 3). When a store goes live, each product with stock gets one opening lot from its current quantity and cost, with distributor unknown and no inventory change. Later deliveries are new lots on top, and FIFO uses the opening lot first. Invariants R3, R4 and R6 now name receiving lots or the opening step, and R7 covers the opening step. Why: current values give every product a clean starting point.
- **A line with quantity 0 never touches costs.** A line that shipped nothing (out of stock or backordered) is shown on the Import screen as "Not shipped", needs no pick, and never writes an offer, even though the invoice prints a price for it. A quantity that couldn't be read is not treated as 0. Why: only goods that actually arrived should set what a product costs.
- **The deployment config picks the extractor, per distributor.** `invoice_extract.config` builds one `Extractor` from a YAML file: named extractors, a default, and per-distributor overrides. A new implementation (the vision model) registers a type name, and switching to it is a config change. The app only ever sees the `ExtractionResult`, and `result.extractor` records which one ran and what it cost. Why: AI reading costs cents per invoice, so the plan is to move to it once its accuracy is measured against the hand-checked set.

## 2026-12-06 (invoice review screen)

- **The Import invoice screen loads an extracted invoice file (.json) for now.** The extractor isn't hosted yet, so the screen takes its `ExtractionResult` output. Uploading a PDF comes when the extractor runs on Fly. Why: the review and save path can be tested on real invoices today.
- **The screen is the confirmation that O5 asks for.** A line is ticked in advance only when it matched for sure (barcode, SKU, an earlier offer, or the item code in exactly one product title), was read clearly, has a price, and its cost is within 50% of the store's current cost. Every other line needs a product or Skip before Save works, and an invoice that doesn't add up needs a "totals checked" tick. Why: misread prices and wrong products must never reach the offers silently.
- **A person's pick is remembered as the offer.** The offer's `vendor_item_id` makes that code a sure match on the next invoice from the same distributor. Why: each unsure code is decided once.
- **Free lines (price 0) are left uncosted** while the free goods rule is open.
- **The catalog an invoice is matched against is the products whose Vendor is that distributor.** Why: each store keeps one distributor in Vendor, and searching tens of thousands of products per line is slow. Items bought from a second distributor are found with "Find another" (the Shopify product picker), and once picked they match for sure.

## 2026-12-06

- **Scans are read with OpenCV and Tesseract, not Docling.** OpenCV straightens the page and finds the table's printed rules, and Tesseract reads each column on its own. Why: the first distributor's invoices are ruled tables, reading column by column fixed most misreads, and Docling's AI libraries (about 2 GB) would slow a scale-to-zero container for no gain on these tables. Docling stays an option for a future extractor if a distributor's layout needs it.
- **`ExtractionResult` carries invoice-level adjustments and backorders.** `adjustments[]` holds amounts that belong to no line (an off-invoice discount is negative), `header` has subtotal and freight, and each line has `backordered`. The total check compares lines plus adjustments with the printed subtotal. Why: real invoices print discounts as their own line, and the unit cost rule spreads them across the lines.
- **Templates can turn on repairs for a known printing quirk.** `slashed_zero` uses quantity × price = amount and the printed totals to fix zeros read as 6, 8 or 9; a repaired line is marked with lower confidence. A clean price is never replaced from a misread amount. Why: one distributor prints slashed zeros, and every repair stays visible on the review sheet.

## 2026-12-05

- **The Shopify metafield namespace is `zei_ops`.** Why: the product name, not a store's, so every deployment uses the same keys.
- **This repo is public and holds product code and generic docs only.** Store names, IDs, invoices, costs and specs stay in each store's private deployment repo. Why: the product is meant to be open source, and no store's data should ever enter its git history.

## 2026-12-04

- **The product is named `zei-ops`.**
- **Hosting is Fly.io** (changed Dec 10: one app; the Python extractor is not deployed). Two separate Fly apps that scale independently and stop when idle: the Node app (public) and the Python extractor (private, reachable only over Fly's private network). Secrets are set with `fly secrets` and never stored in git. Why: one platform, cost that follows usage, and the extractor's heavy models stay out of the app.
- **Invariants are part of the design,** each with an automated test, and a failing invariant test blocks the build. Changing one needs a decisions entry first. Why: retries, imports and AI extraction must never silently corrupt stock or costs.
- **Invoice extraction is split into an interface and implementations.** One `Extractor` interface and a shared `ExtractionResult` JSON Schema. `TemplateExtractor` (free tools) comes first; `VisionModelExtractor` and `FallbackExtractor` are added when needed. The extractor is chosen per distributor in config. A test set of invoices measures accuracy and cost per extractor. Why: so the method can switch to AI once it's cheap enough, or if the free extraction isn't good enough.

## 2026-12-03

- **The product is separable from Shopify and from any one store.** The code is split into a platform-agnostic `core`, `adapter-shopify`, `apps/shopify-admin` and `services/invoice-extract`. Store config lives in a separate private deployment repo. The invoice extractor is the first open-source candidate. Why: small retailers with several distributors per item share the same gap.
- **Invoice extraction uses free open-source tools by default,** with a template per distributor. PDFs with text use PyMuPDF/pdfplumber; scans use Docling plus Tesseract or PaddleOCR (changed on 2026-12-06: OpenCV and Tesseract). A paid vision model is only a fallback. Handwriting is not supported. Why: no recurring cost.
- **Receiving happens on desktop with a USB barcode scanner.** No camera or Scanner API. Why: that's how small stores receive today.
- **MOQ is an optional field on `supplier_offer`, can be filled in at receiving, and never changes suggestions.** It only flags lines below the MOQ. Why: MOQ is known only for some items, and people decide how to handle it.
- **Order plans are stored in Shopify** as `order_plan` and `order_plan_line` metaobjects, with status draft, sent, received or cancelled. Why: every record stays in one system that can be viewed in Admin.
- **Invoice import has two functions.** A creates supplier offers (phase 1). B creates receiving drafts verified by scanning (phase 2; moved into phase 1 on Dec 8).
- **No opening lots** (replaced Dec 8 by "Opening lots at go-live"). Lots are created only by in-app receiving. Why: lots should reflect real receipts only.
- **Each supplier offer and lot has a `vendor_item_id`,** the distributor's own product code, and it can be searched. Why: invoices and distributor sites use it.
- **`distributor`, `supplier_offer` and `receiving_lot` are merchant-owned metaobjects.** Why: they can be edited in Admin and stay in the store even if the app is removed.
- **Receiving adds no new inventory permissions.** Only people with Admin access use the app.
- **FIFO cost lots are the goal; FIFO margin math is phase 2** (moved into phase 1 on Dec 10). Phase 1 records lots with `quantity_left` so FIFO can be added later.
- **The app is built with Shopify CLI and registered in the Dev Dashboard.** Why: admin-created custom apps can no longer be made.

## Open

- Unit cost rules: whether unit cost includes shipping and invoice discounts, and how free goods are handled.
