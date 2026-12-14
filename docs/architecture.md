# Architecture

zei-ops is one embedded Shopify app plus a separate invoice extraction service, built on a platform-agnostic core. It adds six custom record types (metaobjects) to the store, four app pages inside Shopify Admin (**Receive stock**, **Adjust stock**, **Margins** and **Build order**) and a staff request form. The records people work with live in the store, so people with Admin access can view and fix them there. The one exception is the FIFO cost ledger, which lives in the app's own Postgres database (see Cost ledger and margins).

Phase 1 includes receiving from the imported invoice and FIFO margins. Order plans never pre-fill receipts: receiving always starts from the invoice that actually arrived.

## Architecture

```
Admin users with Products access (Shopify Admin on desktop)
   └─> zei-ops app (embedded in Admin)
         ├─ Import invoice ──writes──> supplier offers only, after review
         │     (AI reading planned in the app server; the Python reader stays as an accuracy check)
         ├─ Receive stock  ──writes──> lots, stock (received + shelf-count corrections), offer prices, ledger
         ├─ Adjust stock   ──writes──> stock (damaged, lost/stolen, recount) and ledger, ledger first
         ├─ Margins        ──reads───> Shopify revenue + ledger cost
         └─ Build order    ──reads───> offers, stock, sales, requests; writes order plans
All staff (phones) ──> Request form (its own page and sign-in, outside Admin)
   ──writes──> customer_request and its photo only; shows no saved requests back
Shopify store: products/stock · orders (POS sales) · metaobjects
   (distributor, supplier_offer, receiving_lot, order_plan, order_plan_line, customer_request)
   ──orders, refunds, on-hand──> app (bookmark pull, webhooks, nightly check) ──> ledger
App database (Postgres): Shopify sessions + cost ledger (lot balances, sale/return/adjust entries)
   + a search copy of the catalog and the request form's staff list
   Reads from Shopify; never changes Shopify inventory. Writes back only "Cost per item".
Admin users can view and fix any Shopify record directly in Admin.
```

Receive stock writes lots, stock and prices into Shopify, and Build order saves order plans as metaobjects, so those records stay in Admin even if the app is removed. The cost ledger is the app's own data: it is derived from Shopify's lots, orders and refunds plus the app's own adjustments, and it lives in the app's database.

## Code structure

The product is kept separable from Shopify and from any one store. Shopify is one adapter, and each store is one deployment with its own private config repo.

| Part | Holds | Knows about Shopify | Knows about a store | Open-source candidate |
| --- | --- | --- | --- | --- |
| `packages/core` | Domain types (distributor, offer, lot, order plan) and the logic: order suggestions, budget trim, MOQ flags, cheaper-elsewhere flags, and FIFO cost assignment. Defines the interfaces below | No | No | Later |
| `packages/ledger-postgres` | Implements `LedgerStore` with Postgres: lot balances, ledger entries, the sync bookmark and check runs | No | No | Later |
| `packages/adapter-shopify` | Implements the interfaces with the Admin API and metaobjects | Yes | No | Later |
| `apps/shopify-admin` | The embedded Receive stock and Build order screens (Shopify CLI app) | Yes | No | No |
| `services/invoice-extract` | Python service that turns an invoice PDF or scan into structured lines. One `Extractor` interface with swappable implementations (free templates now, AI model later) | No | No | First |
| Deployment repo (separate, private, one per store) | Store config: distributor templates, thresholds, store IDs and deployment settings | Yes | Yes | No |

**Interfaces the core defines** (each adapter implements them):

| Interface | Methods (phase 1) |
| --- | --- |
| `CatalogSource` | Find an item by barcode, SKU or text; get an item |
| `InventoryStore` | Get on-hand quantity; on-hand for every item in one snapshot; add a received quantity or make an adjustment with a reason (idempotent, with a reference); set an item's unit cost |
| `SalesHistory` | Units sold per item over a date range; orders and refunds updated since a time, with line IDs |
| `RecordStore` | Upsert and query distributors, offers, lots and order plans by handle |
| `LedgerStore` | Lot balances and ledger entries (write pending, confirm, cancel), the sync bookmark and check runs |

**Rules:**
- `core` never imports from an adapter or an app, and its unit tests run against an in-memory adapter.
- Shopify field keys and GIDs appear only in `adapter-shopify`.
- Nothing store-specific (names, thresholds, templates) is hard-coded here; it comes from deployment config.

## Data model

There are six metaobject definitions (`customer_request` is described under Staff request form). All of them have Admin access set to read and write, so the people with Admin access can edit entries under Content → Metaobjects. They are merchant-owned (no `$app:` prefix), so they stay in the store even if the app is removed. Money fields use Shopify's `money` type in USD.

### `distributor`

Display name: `name`. Handle: a slug of the name, e.g. `acme-wholesale`.

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `name` | single_line_text_field | Yes | Unique |
| `order_minimum` | money | No | |
| `ordering_pattern` | single_line_text_field | No | Choices: weekly, every 2 weeks, monthly, every 2 months, rep visit, as needed |
| `order_interval_days` | number_integer | No | Used by Build order; e.g. 14 |
| `website` | url | No | |
| `notes` | multi_line_text_field | No | Rep name, phone, terms |

### `supplier_offer`

Display name: `label`, set by the app (e.g. "Acme Wholesale · AW-4471"). Handle: `{distributor handle}--{vendor_item_id}`, or `{distributor handle}--v{variant id}` when there is no vendor item ID. The handle makes sure there is only one offer per distributor and item.

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `label` | single_line_text_field | Yes | Set automatically |
| `variant` | variant_reference | Yes | |
| `distributor` | metaobject_reference → distributor | Yes | |
| `vendor_item_id` | single_line_text_field | If the distributor has one | Admin-filterable, so it can be searched |
| `unit_cost` | money | Yes | Per single sellable unit |
| `pack_size` | number_integer | No | Min 1 |
| `moq` | number_integer | No | Distributor's minimum order quantity for this item, in units. Can be filled in at receiving. Never changes suggestions; only raises a flag |
| `price_source` | single_line_text_field | Yes | Choices: invoice, website, printed catalog, sales rep |
| `price_date` | date | Yes | |
| `status` | single_line_text_field | Yes | Choices: active, discontinued. Admin-filterable |

### `receiving_lot`

Display name: `label` (e.g. "2026-12-10 · Acme Wholesale · INV 88213 · line 4"). Handle: `lot-{receipt id}-{line number}`. The screen generates it before saving, so a retried save can never create a duplicate.

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `label` | single_line_text_field | Yes | Set automatically |
| `variant` | variant_reference | Yes | |
| `distributor` | metaobject_reference → distributor | Yes | Opening lots point to the reserved distributor `unknown-opening-stock` |
| `offer` | metaobject_reference → supplier_offer | No | Required by the app on receiving lots; empty on opening lots |
| `vendor_item_id` | single_line_text_field | No | Copied from the offer |
| `quantity_received` | number_integer | Yes | Min 1 |
| `unit_cost_paid` | money | No | Required by the app on receiving lots. Empty only on an opening lot whose `cost_basis` is pending |
| `date_received` | date | Yes | |
| `invoice_number` | single_line_text_field | No | Admin-filterable |
| `received_by` | single_line_text_field | Yes | Staff name from the Admin session |
| `quantity_left` | number_integer | Yes | Not used: what is left of each lot lives in the ledger. Still in the setup code; removed when the ledger is built |
| `status` | single_line_text_field | Yes | Choices: pending, posted. Pending = stock not yet added |
| `source` | single_line_text_field | Yes | Choices: receiving, opening |
| `cost_basis` | single_line_text_field | Yes | Choices: invoice (receiving lots), shopify_cost, offer, first_delivery, pending. Anything but invoice or shopify_cost is an estimate |
| `shelf_count` | number_integer | No | Receiving lots only: what the receiver counted on the shelf before this delivery was added |
| `on_hand_before` | number_integer | No | Receiving lots only: Shopify's on-hand count when the shelf count was saved |

Lots are created in only two ways:

- **Receiving.** The Receive stock flow creates one lot per received line.
- **Opening lots, once, at go-live.** Go-live is the day a store starts using the tool for real: after setup has run on its store and before its first real delivery is received in the app. A one-time opening step creates one lot per variant with on-hand stock above 0: handle `opening-{variant id}`, `source` opening, distributor `unknown-opening-stock`, no offer, `quantity_received` equal to the current on-hand count, `unit_cost_paid` equal to Shopify's "Cost per item", `date_received` the go-live date, status posted. **Cost** comes from Shopify's "Cost per item" (`cost_basis` shopify_cost). If a product has no cost, the opening lot takes the newest supplier offer's unit cost (`cost_basis` offer). If there is no offer either, the cost stays empty (`cost_basis` pending) and is filled in from the first delivery received after go-live (`cost_basis` first_delivery). Offer and first-delivery costs are estimates and are flagged as such. Products with zero or negative on-hand get no opening lot; the shelf count at their first receiving fixes the count (below). It makes no inventory change, because that stock is already counted. The ledger starts each opening lot's balance at that quantity, and a re-run changes nothing.

Opening lots are the oldest lots, so FIFO uses them up first and later delivery lots take over as they run out. A later delivery never overwrites an opening lot. On a development store, lots usually come only from receiving, to test that flow.

### Variant metafields

| Namespace.key | Type | Purpose |
| --- | --- | --- |
| `zei_ops.supplier_offers` | list.metaobject_reference → supplier_offer | Shows every distributor's offer on the variant page in Admin |
| `zei_ops.receiving_lots` | list.metaobject_reference → receiving_lot | Shows the variant's lots, newest first |

Products are matched by variant barcode first, then by SKU (many stores use the barcode as the SKU).

### `order_plan`

A saved order from Build order. Draft and past orders live in Shopify and can be reopened in the app or viewed in Admin. Handle: `plan-{distributor handle}-{date}-{n}`.

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `label` | single_line_text_field | Yes | e.g. "Acme Wholesale · 2026-12-15 · draft" |
| `distributor` | metaobject_reference → distributor | Yes | |
| `status` | single_line_text_field | Yes | Choices: draft, sent, received, cancelled |
| `planned_date` | date | Yes | |
| `days_to_next_order` | number_integer | Yes | Input used for the suggestions |
| `budget` | money | No | |
| `lines` | list.metaobject_reference → order_plan_line | Yes | Up to 1,024 lines |
| `notes` | multi_line_text_field | No | |

### `order_plan_line`

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `variant` | variant_reference | Yes | |
| `offer` | metaobject_reference → supplier_offer | Yes | |
| `suggested_qty` | number_integer | Yes | What the screen calculated |
| `approved_qty` | number_integer | Yes | What management decided; can be 0 |
| `unit_cost` | money | Yes | Offer cost at the time of the plan |
| `below_moq` | boolean | Yes | True if the approved quantity is above 0 but under the offer's MOQ |

Order plans never pre-fill receipts. Receiving always starts from the invoice that actually arrived.

## Receive stock screen

> **Redesign approved Dec 14: receiving starts from the imported invoice.** The flow below is replaced; the first receiving PR (spec and setup) rewrites this section. Decided:
>
> - A receipt starts from the first scan of the invoice that arrived, read into lines. Staff scan items from the boxes to confirm each line, a digital version of the paper check-off. Order plans never pre-fill receipts.
> - A line is checked off once a person confirms the extracted price against the page and the count against the invoice. The page's price and the physical count win; a difference between count and invoiced quantity is recorded.
> - Anyone with Products access in Admin can receive. An unfinished receipt stays open to all of them, at once or over several days.
> - **Partial receiving:** stock goes up at each count; lines not found yet stay open until a later box or day.
> - **Shortages at Finish:** a line under count is confirmed short (or over) only when the receipt is finished, and Finish always produces a completion report.
> - **Received record:** viewable in the app, correctable with history, and exported as a PDF to Shopify Files with a Download PDF button, named like the first scan plus "_2".
> - **Records:** one `receipt` per invoice received, one `receiving_lot` per invoice line, one `receiving_count` per count (its handle is the stock change's idempotency key).
> - **A mistyped count** is fixed on the receipt screen; the app records a correcting entry with reason `correction` and lowers stock itself.
> - The shelf count before receiving (below) stays.
> - The AI reading accuracy test runs before any receiving build step.

This is one page in the app, used on a receiving desktop with a USB barcode scanner. The scanner types the barcode into the search field and presses Enter, so no camera or scanning API is needed.

**Flow**

1. **Start a receipt.** Pick the distributor, then enter the invoice number and the date received (defaults to today). The screen creates a receipt id that exists only on the screen; it is not saved as a record.
2. **Find the product.** Scan the barcode with the USB scanner, or type a barcode, SKU, vendor item ID or part of the name. Lookups run in this order: variant barcode, SKU, `supplier_offer.vendor_item_id` for this distributor, then product title search.
3. **Confirm cost and quantity.** The screen shows the product, the current on-hand count, and this distributor's last unit cost and its date. Unit cost is prefilled and quantity starts empty. If the distributor sells in packs, entering packs converts to units. An optional MOQ field shows the distributor's minimum order quantity for this item. Filling it in or changing it saves it to the offer.
4. **Save the line.** The line appears in the receipt list with a status, and the cursor returns to the scan field.
5. **Close the receipt.** The screen shows the line count, units and invoice total, so they can be checked against the paper invoice.

If a product has no offer from this distributor yet, saving creates one from the line's cost.

**Shelf count.** Before a line's delivery is added, the receiver can enter what is on the shelf now. If it differs from the on-hand count, the save first corrects on-hand (reason `correction` if the shelf has more, `shrinkage` if less), then adds the received quantity. The lot keeps the shelf count and the on-hand count it replaced.

**What one save does, in order**

| # | Call | What it does |
| --- | --- | --- |
| 1 | `metaobjectUpsert` (supplier_offer, by handle) | Creates the offer, or updates `unit_cost`, `price_date`, `moq` and sets `price_source` to invoice |
| 2 | `metaobjectUpsert` (receiving_lot, by handle) | Writes the lot with `status` = pending, plus `shelf_count` and `on_hand_before` if a shelf count was entered |
| 2a | `inventoryAdjustQuantities` with `@idempotent(key: count-<lot handle>)`, only if a shelf count was entered and differs | Changes on-hand by `shelf_count − on_hand_before`, with reason `correction` (more on the shelf) or `shrinkage` (less), and the lot's ID as the reference |
| 2b | Ledger | Writes the receive entry, and the shelf-count adjust entry if there is one, as pending, with the same keys as steps 2a and 3 |
| 3 | `inventoryAdjustQuantities` with `@idempotent(key: <lot handle>)` | Adds `quantity_received` to `available` at the store location set in config, with reason `received` and the lot's ID as the reference |
| 4 | `metaobjectUpdate` (receiving_lot) | Sets `status` = posted |
| 4a | Ledger, then `inventoryItemUpdate` if needed | Marks the step 2b entries confirmed. If the product had no units left before this delivery, sets Shopify's "Cost per item" to this lot's cost |
| 5 | `metafieldsSet` (variant) | Adds the offer and the lot to the variant's lists if they're missing |
| 6 | `metaobjectUpdate` (opening lot), only if the variant's opening lot has `cost_basis` pending | Sets its `unit_cost_paid` to this lot's cost and `cost_basis` to first_delivery, in Shopify and in the ledger's lot balance |

**Failure handling**

- If any step fails, the line shows "Not saved" with a Retry button, and Retry repeats every step. Steps 1, 2, 5 and 6 are upserts, step 2a uses `count-<lot handle>` and step 3 the lot handle as idempotency keys, so a retry can never correct or add stock twice.
- A lot left in `pending` means stock may not have been added. The screen lists pending lots when it opens, so none get forgotten.
- To correct a saved line (for example, a wrong quantity), an Admin user edits the lot in Admin and fixes the count with the Adjust stock screen. Lot edits reach the ledger at the next pull, and a cost edit re-costs the sales already made from that lot (see the Margins page). Phase 1 has no undo button.

## Invoice import

Invoice import has two functions. Both are in phase 1 (function B moved from phase 2 with the receiving redesign).

| Function | What it creates | Phase |
| --- | --- | --- |
| **A. Offers from invoices** | Supplier offers (cost, vendor item ID, date) for every line it can match | 1 |
| **B. Receiving drafts from invoices** | One draft receipt per invoice, with one line per product, that employees confirm by scanning each product at receiving | 1 (was 2) |

No import creates lots. Lots come only from receiving and from the one-time opening step at go-live.

**Function A, step by step**

1. **Read the invoice.** AI reading is the main reader (decided Dec 14): the app sends the invoice to a Claude model (Haiku by default, set in deployment config) and gets back the sheet format below.
   - If AI reading fails, the screen shows the error and offers Retry or entering the sheet by hand. There is no automatic fallback reader for now.
   - Optionally, a deployment can run the Python template reader locally and load its `.json` output. It uses only free tools: PyMuPDF or pdfplumber for PDFs with text, OpenCV and Tesseract for scans, and a small template per distributor that maps that distributor's columns to the sheet. It reads only distributors someone has written a template for.
   - Handwriting is not supported. Every extraction is reviewed by a person.
2. **Review the sheet.** The extracted sheet is shown for checking before anything is written. Lines with low confidence, or totals that don't add up to the invoice total, are highlighted.
3. **Match.** Each line is matched to a variant by barcode first, then SKU, then an existing offer's vendor item ID. If none of those match, the tool suggests a title match, which a person must confirm.
4. **Write offers.** Each confirmed line upserts a `supplier_offer` and adds it to the variant's offer list. If the same distributor and item appear more than once, the newest price date wins. A person confirms any distributor that isn't in the list yet before it's created, so typos don't create duplicates.
5. **Report.** Unmatched lines are saved to a list, to fix by hand or to add a barcode to.

Every run starts as a dry run that shows what would change. Re-running the same invoice changes nothing, because every write is an upsert by handle.

### Extractor interface

Extraction sits behind one interface, so the method can change without touching anything else. AI reading is the main reader; the free template reader is an optional local tool and accuracy check.

**Contract.** Every extractor takes a document (PDF or image bytes, plus an optional distributor hint) and returns the same `ExtractionResult`. The result format is defined once as a JSON Schema in `services/invoice-extract/schema/`. The Python service and the TypeScript `core` both validate against it, so the app never knows which extractor ran.

| Field | Meaning |
| --- | --- |
| `header` | distributor, invoice number, invoice date, subtotal, freight, invoice total (each may be null) |
| `lines[]` | vendor item ID, barcode, description, quantity shipped, quantity backordered, pack size, unit cost, line total |
| `adjustments[]` | invoice-level amounts that belong to no line, such as an off-invoice discount (negative) |
| `lines[].confidence` | 0–1, from the extractor |
| `lines[].source` | page and bounding box, so the review screen can highlight the original |
| `checks` | lines plus adjustments vs the printed subtotal, lines missing both barcode and vendor item ID, and low-confidence lines |
| `extractor` | name and version of the implementation that ran, plus cost in USD (0 for free tools) |

**Implementations** (Python classes that share one abstract base, `Extractor.extract(document, hints) -> ExtractionResult`):

| Implementation | How | Phase |
| --- | --- | --- |
| `VisionModelExtractor` | Sends the invoice to a Claude model with the schema and returns its JSON. Model, prices and API key come from config; Haiku is the recommended default. The main reader (Dec 14) | 1 |
| `TemplateExtractor` | PyMuPDF for PDFs with text; OpenCV + Tesseract for scans; a template per distributor maps columns and turns on known repairs. Optional, local | 1 |

A `FallbackExtractor` (run one extractor, and a second if its checks fail) is set aside for now; see Open in `docs/decisions.md`.

**Choosing an extractor is config, not code.** The deployment config names the default extractor (normally the AI reader) and can override it per distributor (for example, a template for a distributor with clean PDFs).

**Comparing extractors.** A folder of real invoices, each with a hand-checked expected result, forms a test set. One command runs any extractor against it and reports line accuracy, total-check pass rate, time and cost per invoice. That gives you the numbers to decide when to switch. Real invoices stay in the deployment repo; this repo keeps only synthetic samples.

**Invoice sheet format** (also usable by hand without the extraction step):

```csv
distributor,invoice_number,invoice_date,vendor_item_id,barcode,description,quantity,pack_size,unit_cost
```

Each line needs at least a `barcode` or a `vendor_item_id`. Quantity is kept on the sheet for function B later; function A ignores it.

## Cost ledger and margins

> FIFO margins are part of phase 1. They are kept separate from order building: Build order does not depend on them, and they can ship before it.

**Who owns what**

- **Shopify is the authority on quantities:** sales, returns and on-hand stock. The ledger reads them and never changes Shopify inventory.
- **Lots in Shopify** (`receiving_lot`) hold the facts from receiving: what came in, when, from whom and at what cost. They never change because something sold.
- **The app's own database** (Postgres) holds the cost ledger: how much is left in each lot, and one entry each time units leave or return to a lot.
- **The rule that ties them together:** for each product, Shopify's on-hand count equals the total left across that product's lots in the ledger (invariant L1).

**Ledger tables**

| Table | One row per | Holds |
| --- | --- | --- |
| `lot_balance` | Lot | Lot handle, variant, quantity received, quantity left, unit cost, `cost_basis`, date received |
| `ledger_entry` | Units moving out of or into one lot | Kind (opening, receive, sale, return, adjust, unexplained), lot, variant, quantity (+ or −), unit cost, sale price (sales only), source key (Shopify order line, refund line or adjustment key), reason, status (pending or confirmed), time |
| `sync_state` | Data source | Bookmark: the last order and refund update time that was fully read |
| `check_run` | Nightly check | When it ran, products checked, mismatches found, units booked as unexplained |

**How each change reaches the ledger**

| Change | Comes from | Ledger effect |
| --- | --- | --- |
| Sale | Shopify order, read by the bookmark pull (webhooks only make it faster) | Units are taken from the oldest lot with units left. A sale that spans two lots gets one entry per lot |
| Return or cancellation with restock | Shopify refund or cancellation | Units go back to the lot the sale took them from |
| Delivery received | Receive stock (this app) | A new lot balance and a receive entry |
| Shelf count at receiving | Receive stock (this app) | An adjust entry: a decrease comes from the oldest lot, an increase goes into the newest lot |
| Damaged, lost, stolen or recounted | Adjust stock screen (this app) | An adjust entry with its reason, taken from the oldest lot or added to the newest lot |
| Count edited directly in Admin or POS | Nightly check | An unexplained entry: an increase goes into the newest lot, a decrease goes into the damaged/stolen catch-all from the oldest lot |

If units appear for a product that has no lot at all, they are held with no cost and flagged on the Margins page until a delivery gives them one.

**Writes to two places.** Receive stock and Adjust stock change both Shopify and the ledger, in this order: (1) save the ledger entry as pending, with a unique key; (2) change Shopify's count with `inventoryAdjustQuantities` using the same key as its `@idempotent` key; (3) mark the entry confirmed. A pending entry counts toward nothing and is retried or cancelled, so the ledger never claims a change Shopify didn't make, and a retry can never apply a change twice. Shopify's own notice of that change arrives later and adds nothing, because the totals already agree.

**Keeping it in sync**

- **Bookmark pull.** The app asks Shopify for every order and refund updated since its bookmark, applies them, then moves the bookmark forward. It runs whenever the app is awake (each webhook wakes it) and at least hourly from a scheduled machine. Each order line and refund line is applied once (keyed by its Shopify ID), so webhooks, pulls and retries can overlap safely. Webhooks (`orders/create`, `orders/cancelled`, `refunds/create`) only make it faster.
- **Nightly check,** after the store closes (time set in config). It first runs the bookmark pull, so a missed sale is never mistaken for a loss. Then it reads every product's on-hand count in one bulk query, compares each with the ledger, and books any difference as unexplained. Each run is saved in `check_run`.
- **Rebuild.** Lots, orders and refunds stay in Shopify, and adjustment reasons are kept in the ledger, so the ledger can be rebuilt from go-live and come out the same (invariant L5). The database is still backed up, because the adjustment reasons live only there.

**Cost per item in Shopify.** The app keeps each product's "Cost per item" equal to the unit cost of its oldest lot with units left. It writes it only when that changes: when a lot runs out, or when a delivery arrives for a product that had none left (`inventoryItemUpdate`). Shopify saves the cost on every sale, so its own profit report stays close to FIFO. The two differ only when a sale spans two lots, or in the short gap before the update. At go-live this also gives products with no cost the estimated cost of their opening lot, flagged as an estimate.

**Margins page** (in the app, inside Admin)

- Revenue from Shopify and FIFO cost from the ledger, per product and in total, for a chosen date range, with margin.
- Shopify's own cost figure beside it, and the difference.
- Sales costed from estimated lots (`cost_basis` offer or first_delivery) are flagged.
- Units and value in the damaged/stolen catch-all, by product, so edits made outside the app are visible.
- When the nightly check last ran and how many mismatches it found. If it hasn't run, the page says so.
- **Starts at go-live**. The page shows FIFO margins from go-live on and says so. Margins for sales before go-live are read in Shopify's own profit report, which uses the "Cost per item" saved on each sale. The app imports no sales from before go-live, so it doesn't need `read_all_orders`.
- **Lot cost edited after some of it sold**: the ledger re-costs those sales. When the pull sees a lot's unit cost change, it updates the cost on every ledger entry that used that lot, in one database update, and records a cost-change entry (lot, old cost, new cost, when). If that lot is the oldest with units left, Cost per item is updated too. Shopify's own report keeps the old cost for those sales, so the two differ there. This also keeps a rebuild from go-live (L5) giving the same costs.

## Adjust stock screen

> Manual stock changes happen here, so the reason reaches the ledger. Shopify can't stop a count being edited directly in Admin or POS; those edits still reach the ledger through the nightly check, as unexplained.

One page in the app, on the receiving desktop with the USB scanner. Anyone with Products access in Admin can use it.

1. Scan or search for the product. The screen shows Shopify's on-hand count.
2. Enter the new count or the change, and pick a reason: **damaged** (Shopify reason `damaged`), **lost or stolen** (`shrinkage`) or **recount** (`correction`). A reason is required.
3. Save. The app writes to both places in the order above: the ledger entry as pending with key `adj-<id>`, then `inventoryAdjustQuantities` with that key, the reason, the entry as its reference and `changeFromQuantity` set to the count the screen showed, then the entry confirmed. If the count changed in the meantime, Shopify refuses the change and the screen reloads the count.

## Staff request form

Staff log out-of-stock and not-carried customer requests as they happen. It should take under 15 seconds.

**Where it runs and sign-in**

The form is meant for all staff on their phones, and the embedded app only reaches people with Admin access. So the form is its own page, served by the same hosted app outside Shopify Admin, with its own light sign-in. It is not a POS extension: a store may run POS on only one or two devices, and requests come up on the floor.

- A QR code posted in a staff area opens the page. The code's address carries a secret, so it can't be guessed.
- The first time on a phone, the person picks their name and enters a short PIN. The phone is then remembered for a few months (exact length set at build), so sign-in happens once per phone, not once per request.
- The staff list and PINs live in the app's database. PINs are stored hashed. A name can be switched off, and a new QR code replaces a leaked one.
- The sign-in can stay this light because the form is **add-only**: it saves new requests and never shows saved requests or customer contacts back (invariant Q3).

**Finding the product**

- One box at the top: type (name, brand, barcode) or scan the barcode with the phone's camera. Camera scanning is for this form only; receiving stays on the desktop USB scanner.
- Search runs on the app's own copy of the catalog (name, brand, barcode, variant) in its database, not on Shopify for every keystroke. The copy is refreshed by product webhooks and checked nightly.
- Picking a product saves the request against that product, with a count and an optional customer contact.

**Items not in the catalog**

When nothing matches, the form switches to "not in our catalog":

- **Photo or upload** (one button: camera or photo library), for a screenshot of the product found online or a photo of the product itself. The phone shrinks the image before sending. It is stored in Shopify Files and linked to the request, so it shows beside the request in Admin. The app runs no file storage of its own.
- **Description**, a few words.
- **Link** to the product's page, optional.
- **Barcode**: if a barcode was scanned and matched nothing, it is kept automatically.

A request needs at least one of: a catalog product, a barcode, a photo, a link or a description.

**Confirmed and unconfirmed**

- A request with a catalog product, a barcode, a photo or a link is **confirmed**. A request with only a description is **unconfirmed**. The app decides this from what was saved; staff tick nothing.
- Unconfirmed requests are kept so that a rushed moment doesn't lose a request, and because vague requests can add up to a pattern.
- If the customer comes back with the item, staff log a new, confirmed request. The form does not match it to the earlier one.
- Only confirmed requests count for ordering. Unconfirmed ones are shown on Build order for information only, and the nightly job sets them to `closed` a set number of days after `requested_at` (deployment config, default 45). Closed records stay in the store.

The form **never changes stock or products**. Each request is saved as its own `customer_request` metaobject, written as an upsert by a handle the form generates before saving:

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `variant` | variant_reference | No | Empty when the item isn't in the catalog |
| `barcode` | single_line_text_field | No | A scanned barcode that matched no product |
| `photo` | file_reference | No | Image in Shopify Files: a screenshot or a photo of the product |
| `link` | url | No | The product's page |
| `free_text` | single_line_text_field | No | The description. A request with only this is unconfirmed |
| `quantity` | number_integer | Yes | Min 1 |
| `customer_contact` | single_line_text_field | No | Never shown on the form after saving |
| `requested_by` | single_line_text_field | Yes | The name picked at sign-in |
| `requested_at` | date_time | Yes | |
| `status` | single_line_text_field | Yes | Choices: open, ordered, closed |

Build order adds open requests for a variant to its suggested quantity. It lists confirmed not-in-catalog requests for review, counting together those with the same barcode or the same link. It lists unconfirmed requests separately, for information only; they need no action and close on their own.

The form needs the `write_files` access scope for photos, and the `products/create`, `products/update` and `products/delete` webhooks for the catalog copy.

## Build order screen

The screen works on phones, tablets and laptops. It stays inside Admin, so on a phone it opens through the Shopify app or Admin in the browser. It works on one distributor at a time. It suggests quantities and people decide. Nothing is sent to the distributor and no stock changes.

**Inputs**

- Distributor (its active offers define the item list)
- Days until the next order with this distributor (default: `order_interval_days`)
- Budget in dollars (optional)
- Sales lookback window (default: 60 days)

**Per item, the screen calculates**

| Value | How |
| --- | --- |
| Daily sales | Units sold in the lookback window ÷ the days in that window when the item had stock. Days at zero stock are excluded, so stockouts don't hide demand |
| Target stock | Daily sales × (days until the next order + a 7-day buffer) |
| Needed quantity | Target stock − on hand, never below 0, rounded up to the pack size |
| Days of cover | On hand ÷ daily sales |
| Cheaper elsewhere | Flag if another active offer for the same variant is at least 5% cheaper, with that distributor's name and cost |
| Price age | Flag if the offer's `price_date` is older than 90 days |

**Budget trim:** if the needed quantities cost more than the budget, items are kept in this order until the money runs out. Out-of-stock items with recent sales come first, then the lowest days of cover. Each item keeps its needed quantity separate from its approved quantity, so the cut is visible.

**Order minimum:** the screen shows the approved total against `order_minimum` and how far short it is.

**Add-ons:** when the order is under the minimum, or the budget has room left, the screen lists this distributor's other items with less than 30 days of cover, lowest first.

**MOQ flag:** MOQ never changes the suggested quantity. If an item's suggested or approved quantity is above 0 but under the offer's `moq`, the line is flagged, for example "Below MOQ (24)". Management can then round up, drop the item, or buy it elsewhere.

**Output:** the plan is saved in Shopify as an `order_plan` with its lines, with status draft. It can be reopened, edited, marked sent, and printed or exported as CSV for the rep. Saved plans can be viewed in Admin under Content → Metaobjects.

The 7-day buffer, the 5% and the 90-day thresholds are defaults that each deployment can override in config. Counting only the days when an item had stock needs daily stock history. Until we have it, phase 1 counts all days and marks items that are at zero on hand today.

