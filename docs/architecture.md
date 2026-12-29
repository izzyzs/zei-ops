# Architecture

zei-ops is one embedded Shopify app plus a separate invoice extraction service, built on a platform-agnostic core. It adds eight custom record types (metaobjects) to the store, app pages inside Shopify Admin (**Receive stock**, **Adjust stock**, **Product costs**, **Margins**, **Distributors**, **Request form** setup, **Build order** and **Bills to pay**) and a staff request form on its own page. The records people work with live in the store, so people with Admin access can view and fix them there. The one exception is the FIFO cost ledger, which lives in the app's own Postgres database (see Cost ledger and margins).

Phase 1 includes receiving into an invoice opened by hand (since Dec 16; nothing is read from the invoice to pre-fill it) and FIFO margins. Order plans never pre-fill receipts: receiving always starts from the invoice that actually arrived.

## Architecture

```
Admin users with Products access (Shopify Admin on desktop)
   └─> zei-ops app (embedded in Admin)
         ├─ Import invoice ──writes──> supplier offers, and what was delivered (app database), after review (hidden since Dec 18: not in the menu)
         │     (AI reading in the app server since Dec 26; the Python reader stays as an accuracy check)
         ├─ Receive stock  ──writes──> lots, stock (received + shelf-count corrections), offer prices, new products (Quick add), ledger
         ├─ Adjust stock   ──writes──> stock (damaged, lost/stolen, recount) and ledger, ledger first
         ├─ Product costs  ──reads───> offers, lots, units left (ledger)
         ├─ Margins        ──reads───> Shopify revenue + ledger cost
         ├─ Distributors   ──writes──> distributor records only
         ├─ Build order    ──reads───> offers, stock, sales, requests, unpaid bills; writes order plans
         └─ Bills to pay   ──writes──> the "paid" mark on receipts only
All staff (phones) ──> Request form (its own page and sign-in, outside Admin)
   ──writes──> customer_request and its photo only; shows no saved requests back
Shopify store: products/stock · orders (POS sales) · metaobjects
   (distributor, supplier_offer, receipt, receiving_lot, receiving_count, order_plan,
    order_plan_line, customer_request)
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
| `packages/request-form` | The request form's database code and sign-in: its link (QR code), the staff list with hashed PINs, the signed phone cookie, and the catalog search copy. Plain SQL that SQLite and Postgres both accept | No | No | Later |
| `packages/invoice-reader` | Reads an invoice with a Claude model: the `Extractor` interface in TypeScript, `VisionModelExtractor`, and the loader for the deployment's reader config. Used only on the server | No | No | Later |
| `packages/adapter-shopify` | Implements the interfaces with the Admin API and metaobjects | Yes | No | Later |
| `apps/shopify-admin` | The embedded Admin screens (Receive stock, Adjust stock, Product costs, Margins, Distributors, Request form setup, Build order, Bills to pay), the staff request form's page and the scheduled job routes (Shopify CLI app) | Yes | No | No |
| `services/invoice-extract` | Python service that turns an invoice PDF or scan into structured lines. One `Extractor` interface with swappable implementations (AI reading, and an optional free template reader). Runs locally, not deployed | No | No | First |
| Deployment repo (separate, private, one per store) | Store config: distributor templates, thresholds, store IDs and deployment settings | Yes | Yes | No |

**Interfaces the core defines** (each adapter implements them):

| Interface | Methods (phase 1) |
| --- | --- |
| `CatalogSource` | Find an item by barcode, SKU or text; get an item |
| `InventoryStore` | Get on-hand quantity; on-hand for every item in one snapshot; add a received quantity or make an adjustment with a reason (idempotent, with a reference); set an item's unit cost |
| `SalesHistory` | Units sold per item over a date range; orders and refunds updated since a time, with line IDs |
| `RecordStore` | Upsert and query distributors, offers, receipts, lots, receiving counts and order plans by handle |
| `LedgerStore` | Lot balances and ledger entries (write pending, confirm, cancel), the sync bookmark and check runs |

**Rules:**
- `core` never imports from an adapter or an app, and its unit tests run against an in-memory adapter.
- Shopify field keys and GIDs appear only in `adapter-shopify`.
- Nothing store-specific (names, thresholds, templates) is hard-coded here; it comes from deployment config.

## Data model

There are eight metaobject definitions (`customer_request` is described under Staff request form; `receipt` and `receiving_count` under Receive stock screen). All of them can be read and edited in Admin, so people with Admin access can fix entries under Content → Metaobjects. They are merchant-owned (no `$app:` prefix), so they stay in the store even if the app is removed. Money fields use Shopify's `money` type in USD.

### `distributor`

Display name: `name`. Handle: a slug of the name, e.g. `acme-wholesale`.

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `name` | single_line_text_field | Yes | Unique |
| `order_minimum` | money | No | |
| `ordering_pattern` | single_line_text_field | No | Choices: weekly, every 2 weeks, monthly, every 2 months, rep visit, as needed |
| `order_interval_days` | number_integer | No | Used by Build order; e.g. 14 |
| `days_to_pay` | number_integer | No | Min 0. Days from the invoice date until it is due. 0 = paid upfront or on delivery; empty = nobody has said. Used by Build order's payback |
| `no_payback_target` | boolean | No | Orders from this distributor fill gaps between larger ones, so Build order shows no payback for them |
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

### `receipt`

One per invoice received (added Dec 14; simplified Dec 16). It is what the open-invoices and closed-invoices lists show, and it ties every lot and count from one invoice together. Display name: `label` (e.g. "Acme Wholesale · INV 1026684 · 2026-12-15"). Handle: `receipt-{distributor handle}-{invoice number}`, so the same invoice can only ever have one receipt; opening it again opens the existing one.

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `label` | single_line_text_field | Yes | Set automatically |
| `distributor` | metaobject_reference → distributor | Yes | |
| `invoice_number` | single_line_text_field | Yes | Admin-filterable |
| `invoice_date` | date | Yes | Typed at Open invoice. Used as the offer's `price_date` (O2) (required since Dec 16) |
| `started_by` | single_line_text_field | Yes | Staff name from the Admin session: who opened the invoice in the app |
| `started_at` | date_time | Yes | |
| `first_scan` | file_reference | No | The first-scan PDF, optional, uploaded to Shopify Files |
| `freight` | money | No | Typed at Close; spread into unit costs (added Dec 16) |
| `invoice_discount` | money | No | Typed at Close, only for a discount printed for the whole invoice; spread into unit costs (added Dec 16) |
| `status` | single_line_text_field | Yes | Choices: open, closed (was open, finished until Dec 16). Closed means completed, not locked: it can still be edited, and every edit is logged in `history` (C5, Dec 17). Admin-filterable |
| `closed_by` | single_line_text_field | No | Latest close (renamed from `finished_by` Dec 16) |
| `closed_at` | date_time | No | Latest close (renamed from `finished_at` Dec 16) |
| `paid_at` | date_time | No | When someone marked the bill paid on Bills to pay. Empty while it is owed |
| `paid_by` | single_line_text_field | No | Who marked it |
| `history` | json | No | Audit trail: closes (with the freight and discount they replaced, when a closed invoice is closed again with other values), reopens, every cost change, and every count or correction saved after close (the product's units received before and after): what, old value, new value, staff name, time (replaces `corrections`, Dec 16; edits after close added Dec 17) |

Not used since Dec 16, removed by setup in the receiving rework: `invoice_total`, `boxes`, `delivery_service`, `stamp_received_by`, `stamp_date` (the delivery stamp stays on paper), `lines`, `pages_done`, `received_record`, `finished_by`, `finished_at`, `corrections`.

### `receiving_lot`

One per product per invoice, and the unit of FIFO cost (simplified Dec 16; was one per invoice line). A lot is created by a product's first count on an invoice; later counts of the same product on that invoice add to it. Display name: `label` (e.g. "2026-12-15 · Acme Wholesale · INV 1026684 · Edge brush AC-123"). Handle: `lot-{distributor handle}-{invoice number}-v{variant id}`, made from the receipt and the product, so a retried save can never create a duplicate.

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `label` | single_line_text_field | Yes | Set automatically |
| `receipt` | metaobject_reference → receipt | No | Required by the app on receiving lots; empty on opening lots. Admin-filterable |
| `variant` | variant_reference | Yes | |
| `distributor` | metaobject_reference → distributor | Yes | The reserved distributor `unknown-opening-stock` on an opening lot no past delivery explains |
| `offer` | metaobject_reference → supplier_offer | No | Required by the app on receiving lots; empty on opening lots |
| `vendor_item_id` | single_line_text_field | No | Copied from the offer when it has one |
| `entered_cost` | money | No | Receiving lots: the cost per unit typed at receiving, from the invoice line (added Dec 16; replaces `invoice_price` and `confirmed_price`) |
| `quantity_received` | number_integer | Yes | Sum of the lot's posted counts (R5). Min 0 |
| `unit_cost_paid` | money | No | Unit cost: `entered_cost` until the invoice is closed, then with freight and any invoice discount spread in, spread again after every edit to the closed invoice. Empty only on an opening lot whose `cost_basis` is pending |
| `date_received` | date | Yes | Date of the lot's first count |
| `invoice_number` | single_line_text_field | No | Admin-filterable |
| `received_by` | single_line_text_field | Yes | Staff name of whoever made the first count; each count keeps its own name. "Opening stock" on opening lots |
| `status` | single_line_text_field | Yes | Choices: open, closed. Follows the receipt: closed when the invoice is closed (a lot first counted on a closed invoice starts closed), open again if it is reopened. Opening lots are closed. Admin-filterable (simplified Dec 16; was open, checked, short, over, not_on_invoice) |
| `source` | single_line_text_field | Yes | Choices: receiving, opening |
| `cost_basis` | single_line_text_field | Yes | Choices: invoice (receiving lots, and opening lots from a past delivery), shopify_cost, offer, first_delivery, pending. Anything but invoice or shopify_cost is an estimate |
| `shelf_count` | number_integer | No | Receiving lots only: what the receiver counted on the shelf before the product's first count on this invoice |
| `on_hand_before` | number_integer | No | Receiving lots only: Shopify's on-hand count when the shelf count was saved |

Not used since Dec 16, removed by setup in the receiving rework: `line_number`, `page`, `quantity_invoiced`, `invoice_price`, `confirmed_price`, `price_confirmed_by`, `price_confirmed_at`, and `quantity_left` (unused since Dec 10).

Lots are created in only two ways:

- **Receiving.** The Receive stock flow creates one lot per product received on an invoice (one per product per invoice since Dec 16).
- **Opening lots, once, at go-live.** Go-live is the day a store starts using the tool for real: after setup has run on its store, its past invoices are imported, and before its first real delivery is received in the app. A one-time opening step covers each variant's on-hand count in **layers** (Dec 26), because the oldest units sell first and what is on the shelf came from the latest deliveries:
  - **One lot per past delivery,** newest first, until the on-hand count is covered; the last one takes only the units still missing. Handle `opening-{variant id}-{distributor}--{invoice number}`, the delivery's distributor and invoice number, `date_received` its invoice date, `unit_cost_paid` its landed cost (`cost_basis` invoice). Deliveries come from `past_delivery`, kept when an invoice is imported; ones dated after go-live are ignored.
  - **One older lot for units no delivery explains.** Handle `opening-{variant id}`, distributor `unknown-opening-stock`. Beside delivery lots it is dated the day before the oldest one used and takes that delivery's cost as an estimate (`cost_basis` offer; free goods are passed over). With no deliveries on record it holds the whole on-hand count, dated go-live, at Shopify's "Cost per item" (`cost_basis` shopify_cost), else the newest supplier offer's unit cost (offer, an estimate), else no cost yet (pending), filled in from the first delivery received after go-live (first_delivery, an estimate).

  Opening lots have `source` opening, status closed, no receipt and no offer. "Cost per item" is set to the oldest lot's cost (L6). Products with zero or negative on-hand get no opening lot; the shelf count at their first receiving fixes the count (below). It makes no inventory change, because that stock is already counted. The ledger starts each lot's balance at its quantity. If Shopify refuses one of a product's lots, the ledger still starts the whole balance and a new run writes the missing entry as the ledger has it. A run that stopped after writing began has to be finished with Retry, from its own snapshot; a new one can't replace it. Units the ledger already holds in received lots get no opening lot. A re-run changes nothing for products whose balance has started.

Opening lots are the oldest lots, so FIFO uses them up first and later delivery lots take over as they run out. A later delivery never overwrites an opening lot. On a development store, lots usually come only from receiving, to test that flow.


### `receiving_count`

One per count entry: "this box has 6". Each count changes stock once, and its handle is the idempotency key for that change, so a retried save never adds stock twice and two people counting the same product never overwrite each other. Display name: `label` (e.g. "INV 88213 · AC-123 · +6 · Ana"). Handle: `rc-{id}`, where the id is made on screen before the first save attempt and reused by every retry.

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `label` | single_line_text_field | Yes | Set automatically |
| `receipt` | metaobject_reference → receipt | Yes | Admin-filterable |
| `lot` | metaobject_reference → receiving_lot | Yes | Admin-filterable |
| `kind` | single_line_text_field | Yes | Choices: count, correction. A count adds stock with reason `received`; a correction fixes a mistyped count and lowers stock with reason `correction` |
| `quantity` | number_integer | Yes | Positive for a count. Negative for a correction, and never more than the count it corrects |
| `corrects` | single_line_text_field | No | Corrections only: the handle of the count being corrected |
| `entered_by` | single_line_text_field | Yes | Staff name from the Admin session (stands in for the initials) |
| `entered_at` | date_time | Yes | |
| `status` | single_line_text_field | Yes | Choices: pending, posted. Admin-filterable. Pending = stock change not yet confirmed by Shopify (held dropped Dec 16, with the not-on-invoice rule) |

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
| `sent_at` | date_time | No | When the plan was marked sent. Its units count as on order from then |
| `recent_days` | number_integer | No | Min 1. The recent sales window the suggestions used |
| `budget` | money | No | |
| `new_item_share` | number_integer | No | Whole percent of the budget for new items, or of the total without a budget |
| `lines` | list.metaobject_reference → order_plan_line | Yes | Up to 1,024 lines |
| `notes` | multi_line_text_field | No | |

### `order_plan_line`

Handle: `{plan handle}-v{variant id}-{fingerprint of the values}`. A typed product has `typed-{fingerprint of its name and item number}` for the variant id. A changed line is saved as a new record and the plan is switched to it last, so a save cut off half way leaves the saved order whole; the replaced record is then deleted.

| Key | Type | Required | Validation / notes |
| --- | --- | --- | --- |
| `variant` | variant_reference | No | Empty for a product that isn't in Shopify yet (optional since Dec 27). The app then requires `typed_name` |
| `typed_name` | single_line_text_field | No | That product's name, as the buyer typed it |
| `typed_item_number` | single_line_text_field | No | The distributor's item number for it |
| `offer` | metaobject_reference → supplier_offer | No | Empty when the item is listed by its Vendor or added by the buyer. |
| `suggested_qty` | number_integer | Yes | What the screen calculated |
| `approved_qty` | number_integer | Yes | What management decided; can be 0 |
| `unit_cost` | money | No | Cost at the time of the plan: what the buyer typed, else the offer's, else Cost per item. Empty when unknown. |
| `dozen_price` | money | No | Set when the price was typed per dozen, so the purchase order shows it as typed. `unit_cost` then holds a twelfth of it, to the cent |
| `below_moq` | boolean | Yes | True if the approved quantity is above 0 but under the offer's MOQ |
| `pack_size` | number_integer | No | Min 1. Pack size used on this line |
| `must_have` | boolean | No | The buyer's must-have mark, used by the budget rule |
| `shelf_count` | number_integer | No | Min 0. What the buyer counted on the shelf, for this plan only |
| `requests` | list.metaobject_reference → customer_request | No | The requests this line covers. A typed product keeps every request it was made for; only those its quantity covers count as ordered |
| `received_qty` | number_integer | No | Min 0. Units that had arrived when the plan was marked received. The linked requests those units fill, oldest first, don't count again; the others do |
| `new_item` | boolean | No | The line used the new-item share |

Order plans never pre-fill receipts. Receiving always starts from the invoice that actually arrived.

## Receive stock screen

Receiving keeps today's paper flow and replaces only the step where staff type counts into the POS (simplified Dec 16). The delivery stamp, the first scan, ink check-offs and initials on the invoice, "6+" partial counts, page sign-offs, the second scan, and settling short or over with the distributor all stay on paper, done by hand. The app adds an invoice record that ties each received product to its distributor and invoice, and turns every count into stock plus a cost lot. The fuller invoice-first design (the first scan read into lines, scan to check off, Price OK, completion report, received record PDF; "Receiving plan: digital red ink", approved Dec 14) is kept as the long-term direction and is not built in phase 1.

It is one page in the app, used on the receiving desktop with a USB barcode scanner. The scanner types the barcode into the scan field and presses Enter, so no camera or scanning API is needed. Anyone with Products access in Shopify Admin can receive. "Cost" here means the cost price per unit written on the invoice line, which already includes any per-line discount; "unit cost" is that cost with freight (and any invoice-level discount) spread in at close. Free goods are received at a cost of $0, take no freight, and never change the offer; a product with both paid and free units on one invoice takes the paid amount divided by all units (decided Dec 18).

**Rules**

- Every receipt is one invoice that actually arrived. Order plans never pre-fill receipts, and nothing is read from the first scan to pre-fill it (Dec 16).
- The paper stays the record staff check against. The app does not compare counts with the invoice or flag short and over; people do that on paper, as today.
- Receiving is partial, box by box. Each count adds its stock as soon as it is saved, so the item can be priced and put out. An open invoice stays open to everyone who can receive, at once or over several days. Each count is its own record with its person, so nobody overwrites anybody.
- The signed-in Shopify staff name and the time are kept on the invoice at open, on every count, on each cost change, at close and at reopen.
- A closed invoice is completed, not locked (Dec 17). Anyone who can receive can still add a count, fix a count, change a cost or change freight and discount on it, without reopening it. Each such edit is recorded in the invoice's history: what changed, the old and new values, who and when (C5).

**Paper step and the app**

| Paper today | With the app |
| --- | --- |
| Delivery stamp, first scan, PDF named supplier + invoice number | Unchanged, on paper. Then someone opens the invoice in the app; attaching the first-scan PDF is optional |
| Scan into the POS, edit the count, tag "inventory received" | Scan the product in the app's open invoice and type the count and the cost from the invoice line (a later box of the same product can leave the cost empty). Stock goes up with reason `received`, tied to that invoice |
| Product not in the POS yet | Quick add in the app: a short form creates the product and receives it in one save |
| Initials, ink check, "6+", page sign-off, second scan | Unchanged, on paper. The app also shows who counted what on each product |
| Short or over: call the distributor | Unchanged, by hand. At close the app asks the closer to confirm the paper is reconciled |

**Flow**

1. **Open invoices.** The page opens on the list of open invoices: distributor, invoice number, invoice date, who opened it and when, and products received so far, each with Continue. Below the list, Open invoice is for a delivery that isn't on it (Dec 18). Closed invoices are listed separately by distributor, invoice number and date.
2. **Open invoice.** After the delivery stamp and the first scan are done on paper, a person picks the distributor, types the invoice number and the invoice date, and optionally attaches the first-scan PDF. The invoice is saved as open. If this distributor and invoice number already have one, that one opens instead, as it is: a closed one stays closed, and edits to it are logged (C5). If the number looks like one of the distributor's invoices already in the app (the same without spaces, dashes, "INV" and leading zeros, or, for an open invoice, one keystroke apart), the page names it and the person must tick "It's a different invoice" before a new one opens (Dec 18).
3. **Receive product.** Scan a product from a box. The app finds it by barcode, then SKU. If neither turns up, it searches once more by SKU alone, because Shopify's barcode search can miss a product for about 20 seconds after it is created (Dec 22).
   - **Found:** a panel shows the product, Shopify's on-hand count, what this invoice has received of it so far (who and how many), and the cost. The cost box always starts empty, so the cost is read from the paper (decided Dec 22). Left empty on a product already received on this invoice, it keeps the cost typed there. The receiver types how many are in this box, types the cost from the invoice line, and saves (Enter). Stock goes up right away.
   - **Counts add up:** a second box of the same product on the same invoice adds to the same lot (6 + 4 = 10), like "6+4" on paper.
   - **Cost:** a count can't be saved without a cost. A changed cost updates the lot (all of its counts) and the distributor's offer for the product, unless the offer has a newer price date (O2). Cost changes are logged with who and when.
   - **Shelf count (optional, decided Dec 8, kept Dec 16).** Before a product's first count on this invoice, the receiver can type what is on the shelf now. If it differs from Shopify's on-hand count, the app corrects on-hand first (reason `correction` if the shelf has more, `shrinkage` if it has less), then adds the count. The lot keeps the shelf count and the on-hand count it replaced.
   - **A mistyped count** (60 instead of 6) is fixed on the panel: the person types the right number and the app saves a correction count (−54, reason `correction`, with the person and time) that lowers stock by that amount. The app never changes a count on its own.
   - **Not found:** the app offers **Quick add** (below), or Search to pick the product by name when the label won't scan.
4. **Quick add (new products, decided Dec 16).** A short form with the scanned barcode already filled in (also used as the SKU, for stores whose SKUs are barcodes) and the vendor set to the invoice's distributor. The receiver types the title, retail price, cost and count, and picks tags. One save creates the product in Shopify with no stock, then receives the count on this invoice exactly as in step 3, so the new product has its lot and its distributor offer from day one.
   - **Tags:** a tag picker searches the store's existing product tags as you type and adds the one picked. A new tag is created only by choosing "Create tag" explicitly, and the picker first shows existing tags that are close in spelling or differ only in capitals or spaces, so misspellings don't create duplicates. The department and aisle tag scheme (planned separately) uses the same picker when it arrives.
   - Before creating, the app checks that no product already has the barcode; if one does, it opens that product instead. A retried save never creates a second product.
   - The product is created active and made available on the sales channels set in deployment config (`ZEI_OPS_PUBLICATIONS`): a list of names, or every channel except some (`*,-Online Store`).
5. **Close invoice.** When all boxes are done and the paper is checked off, a person presses Close. The app shows the invoice's products with units received and cost, the units and dollar total, and asks for:
   - **Freight** on the invoice (0 if none), and an optional **invoice discount** for the rare discount printed for the whole invoice rather than per line. Both are spread over the invoice's lots by line value (cost × units received) into each lot's unit cost.
   - A confirmation: "I've checked the paper invoice and everything physically received has been received here." Close is refused without it, and while any count is still pending.
   Closing records who and when, sets each lot's unit cost, and adds no stock.
6. **Edits after close, and Reopen.** A closed invoice is completed, not locked (Dec 17). A missed product, a late box, a mistyped count or a wrong cost is fixed right on the closed invoice: the count, correction or cost change is saved as usual and also recorded in the invoice's history with the old and new values, who and when, and the freight and discount are spread again over the lots so unit costs stay right (C6). Freight or the discount can be changed by pressing Close again with the new values; the history keeps the values they replaced. Reopen is still there, to move an invoice back to the open list when it wasn't really done; it is logged (who, when). Closing again shows the values used last time.

**What one count does, in order**

| # | Call | What it does |
| --- | --- | --- |
| 1 | `metaobjectUpsert` (receiving_lot, by handle), first count of a product on an invoice only | Creates the lot with status open, `quantity_received` 0, `entered_cost` and `unit_cost_paid` from the cost on the panel, plus `shelf_count` and `on_hand_before` if a shelf count was entered |
| 2 | `metaobjectUpsert` (receiving_count, by handle) | Writes the count with status pending |
| 2a | Ledger | Writes the count's entry, and the shelf-count adjust entry if there is one, as pending, with the same keys as steps 2b and 3, before Shopify changes anything (L2) |
| 2b | `inventoryAdjustQuantities` with `@idempotent(key: count-<lot handle>)`, only if a shelf count was entered and differs | Changes on-hand by `shelf_count − on_hand_before`, with reason `correction` (more on the shelf) or `shrinkage` (less), and the lot's ID as the reference |
| 3 | `inventoryAdjustQuantities` with `@idempotent(key: <count handle>)` | Changes `available` at the store location set in config (`ZEI_OPS_LOCATION`, or the store's only location) by the count's quantity: reason `received` for a count, `correction` for a correction. The count's handle is the reference (`gid://zei-ops/ReceivingCount/<handle>`) |
| 4 | `metaobjectUpdate` (receiving_count) | Sets the count's status to posted |
| 4a | `metaobjectUpdate` (receiving_lot) | Sets `quantity_received` to the sum of the lot's posted counts (R5) |
| 4b | Ledger, then `inventoryItemUpdate` if needed | Marks the step 2a entries confirmed. If the product had no units left before this count, sets Shopify's "Cost per item" to this lot's cost |
| 5 | `metaobjectUpsert` (supplier_offer, by handle), then `metafieldsSet` (variant) | Upserts the distributor's offer with the lot's cost and the invoice date, unless the offer has a newer `price_date` (O2); adds the offer and the lot to the variant's lists if they're missing |
| 6 | `metaobjectUpdate` (opening lot), only if the variant's opening lot has `cost_basis` pending | Sets its `unit_cost_paid` to this delivery's entered cost, before Close spreads freight (confirmed Dec 19), and `cost_basis` to first_delivery, in Shopify and in the ledger's lot balance |

**What Quick add does before the count:** looks the barcode up again; if no product has it, calls `productSet` as an upsert by a handle made from the title and the barcode (`{title slug}-{barcode}`): title, vendor = the distributor's name, status active, tags, one variant with the barcode, SKU = barcode, retail price, cost, inventory tracked and stocked at the receiving location with quantity 0. Then it publishes the product to the sales channels in deployment config (`ZEI_OPS_PUBLICATIONS`: names or ids, `*` for every channel, `-Name` to leave one out and take the product off it; none if empty), which needs the `read_publications` and `write_publications` scopes. A retry looks the barcode up again and also reads the product by that handle directly, since Shopify's search can lag a new product by a moment, so it finds the product the first try made and never creates a second one (N1). A handle already held by a product with another barcode is refused, never overwritten. Stock is added only by the count that follows (R2). (Changed Dec 17 from `productCreate`, which has no retry-safe form.)

**What Close does:** computes each lot's `unit_cost_paid` = `entered_cost` × (1 + (freight − invoice discount) ÷ invoice subtotal), where the subtotal is the sum of cost × units received over the invoice's lots (a $0 free-goods lot adds nothing and takes no freight); writes it to each lot; updates each lot's distributor offer to that unit cost unless the offer has a newer price date (O2) or the lot's cost is $0; re-costs any ledger entries already taken from those lots and updates Shopify's "Cost per item" where L6 needs it; then sets the receipt's `freight`, `invoice_discount`, `closed_by`, `closed_at` and status closed. Each step sets values, so a failed Close is simply pressed again. Close on a closed invoice with other freight or discount writes the new values, spreads them again and logs the values replaced; with the same values it changes nothing. Reopen sets the receipt's and its lots' status to open and logs who and when; it changes no cost and no stock until someone counts or changes a cost.

**What an edit to a closed invoice adds:** after a count or correction is posted (steps 1–4b), it is written to the receipt's history with the lot's units before and after (keyed by the count handle, so a retry doesn't log it twice); after a cost change, the change is logged as on an open invoice. Then every lot's `unit_cost_paid` is set again from the receipt's freight and discount, and the offers follow (step 5). All of these set values, so Retry repeats them safely.

**Failure handling**

- If any step of a count fails, the count shows "Not saved" with a Retry button, and Retry repeats every step with the same count handle. Steps 1, 2, 4, 4a, 5 and 6 are upserts or set values, step 2b uses `count-<lot handle>` and step 3 the count handle as idempotency keys, so a retry never changes stock twice (R1, R3, R8).
- A count left pending means its stock change may not have gone through. The invoice lists pending counts when it opens, and Close is refused until they are posted.
- Shopify recognizes an idempotency key for 24 hours only, so Retry refuses a count still pending after 23 hours and asks a person to check the product's stock history in Admin first.
- Shopify's search can lag a write by a moment. The app reads lots by handle, finds a lot's counts through search and through the ledger entries written before each stock change, and sets a lot's received quantity again from its counts if they disagree (R5).
- Fixing a mistyped count is a correction count, saved the same way. Phase 1 has no other undo.

## Invoice import

Invoice import makes supplier offers from invoices (function A). Function B, receipts read from invoices, was dropped from the first release on Dec 16 when receiving was simplified; it belongs to the long-term invoice-first receiving design. Function A can also fill in costs from old invoices for products that have none.

**Past invoices become offers** (agreed Dec 26, 2026). Recent invoices are loaded through function A, so each distributor's latest known cost exists as an offer before its first order in Build order. Only offers are written: no lots and no stock (O3). An offer keeps only its newest price (O2). An imported price goes to the offer the distributor already has for the product, also when that offer was saved at receiving without an item number: it gets the number and keeps its handle. An offer with a different item number stays separate (Dec 26).

| Function | What it creates | Phase |
| --- | --- | --- |
| **A. Offers from invoices** | Supplier offers (cost, vendor item ID, date) for every line it can match | 1 |
| **B. Receipts from invoices** | One `receipt` per invoice that arrived, holding its read lines, checked off at receiving | Dropped Dec 16 (long term) |

No import creates lots. Lots come only from receiving and from the one-time opening step at go-live.

**Function A, step by step**

1. **Read the invoice.** AI reading is the main reader (decided Dec 14): the app sends the invoice to a Claude model (Haiku by default, set in deployment config) and gets back the sheet format below.
   - The read runs in the background in the app server (`packages/invoice-reader`), its status and result are saved in the app's database (`InvoiceRead`, kept 30 days; the file is not kept), and the page asks how it is going every two seconds. Files are PDF (up to 20 MB), PNG or JPEG (up to 7.5 MB).
   - If AI reading fails, the screen shows the error and offers Try again or entering the sheet by hand. There is no automatic fallback reader for now.
   - **Correct the lines** opens the same by-hand sheet filled in with what was read, so a misread price or pack size can be fixed before matching.
   - Optionally, a deployment can run the Python template reader locally and load its `.json` output. It uses only free tools: PyMuPDF or pdfplumber for PDFs with text, OpenCV and Tesseract for scans, and a small template per distributor that maps that distributor's columns to the sheet. It reads only distributors someone has written a template for.
   - Handwriting is not supported. Every extraction is reviewed by a person, except the sure lines of invoices loaded in bulk (below).
2. **Review the sheet.** The extracted sheet is shown for checking before anything is written. Lines with low confidence, or totals that don't add up to the invoice total, are highlighted. A price read as per pack is divided by the pack size into a unit cost (O6), and that line always needs a person's pick.
3. **Match.** Each line is matched to a variant by barcode first, then SKU, then an existing offer's vendor item ID. The barcode (also as a SKU) and the known item code look across the whole store, because a product's Vendor names only one of the distributors that sell it; an item code used as a SKU and title matches look only at the distributor's own products. If none of those match, the tool suggests a title match, which a person must confirm.
4. **Write offers.** Each confirmed line upserts a `supplier_offer` and adds it to the variant's offer list. If the same distributor and item appear more than once, the newest price date wins. A person confirms any distributor that isn't in the list yet before it's created, so typos don't create duplicates. Saving also keeps each product's units and landed unit cost from the invoice in the app's database (`past_delivery`, one row per product per invoice, replaced on a re-import), for the go-live opening step. That is a record only: no stock, no lots.
5. **Report.** Unmatched lines are saved to a list, to fix by hand or to add a barcode to.

**Many invoices at once:** `POST /jobs/import` (job secret, one file a call) loads past invoices without the page. `step: "read"` reads a file and answers with its lines and matches, `"review"` matches an earlier read again, and `"save"` saves it. A save takes only the lines matched by barcode, SKU or a known item code, plus `picks` (variant ids or barcodes, with a pack size when the price is for a box) a person decided; the others, title matches included, are skipped and named in `left`. An invoice saved before is refused unless the call says `again`: `"replace"` (the same file with more picks) or `"add"` (another part of it). An invoice that doesn't add up, whose subtotal, freight and total disagree, or whose number wasn't read, is refused and goes through the page (O5). The write rules are the page's own (`importInvoice.server.ts`).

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

**Implementations** (behind one interface, `extract(document, hints) -> ExtractionResult`; `VisionModelExtractor` exists in TypeScript, which the app runs, and in Python, which scores it on the test set, with the same prompt):

| Implementation | How | Phase |
| --- | --- | --- |
| `VisionModelExtractor` | Sends the invoice to a Claude model with the schema and returns its JSON. Model, prices and API key come from config; Haiku is the recommended default. The main reader (Dec 14) | 1 |
| `TemplateExtractor` (Python only) | PyMuPDF for PDFs with text; OpenCV + Tesseract for scans; a template per distributor maps columns and turns on known repairs. Optional, local | 1 |

A `FallbackExtractor` (run one extractor, and a second if its checks fail) is set aside for now; see Open in `docs/decisions.md`.

**Choosing an extractor is config, not code.** The deployment config names the default extractor (normally the AI reader) and can override it per distributor (for example, a template for a distributor with clean PDFs).

**Comparing extractors.** A folder of real invoices, each with a hand-checked expected result, forms a test set. One command runs any extractor against it and reports line accuracy, total-check pass rate, time and cost per invoice. That gives you the numbers to decide when to switch. Real invoices stay in the deployment repo; this repo keeps only synthetic samples.

**Invoice sheet format** (also usable by hand without the extraction step):

```csv
distributor,invoice_number,invoice_date,vendor_item_id,barcode,description,quantity,pack_size,unit_cost
```

Each line needs a `barcode` or a `vendor_item_id`, or, for a distributor that prints neither, a `description`. Function A keeps the quantity as a past delivery, for opening stock; it never changes stock.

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
| `LedgerEntry` | Receive stock or Adjust stock change | Key (same as its Shopify `@idempotent` key), variant, lot, change, reason, unit cost and date received (counts), status (pending, confirmed or cancelled). The pending-then-confirm half (L2) |
| `ledger_product` | Product | Units held with no lot ("unlotted"), the cost last written to Cost per item, a version number (two writers can't both change one product's ledger) |
| `lot_balance` | Lot | Lot handle, variant, quantity received, quantity left, unit cost, `cost_basis`, date received, order (FIFO) |
| `ledger_event` | Applied change, in the order applied | Key (Shopify order line + fulfillment line, refund line, count or adjustment key, check run), kind (opening, receive, adjust, sale, return, unexplained, recost), the event itself. An event key is applied once (L3); a rebuild replays this log (L5) |
| `ledger_move` | Units moving out of or into one lot (or the unlotted pool) | Event key, kind, lot, quantity (+ or −), unit cost, sale revenue (sales only), whether the cost is an estimate, reason |
| `ledger_recost` | Lot cost change | Lot, old cost, new cost, when |
| `sync_state` | Data source | When the ledger's sales started, and the bookmark: the last order update time fully read |
| `check_run` | Nightly check | When it ran and finished, products checked, mismatches found, units booked as unexplained, any error |

The tables are plain SQL that SQLite (local) and Postgres (hosted) both accept. Their code lives in `packages/ledger-postgres` and is tested against SQLite; the app runs it through its own database connection.

**How each change reaches the ledger**

| Change | Comes from | Ledger effect |
| --- | --- | --- |
| Sale | Shopify order, read by the bookmark pull (webhooks only make it faster) | Units are taken from the oldest lot with units left. A sale that spans two lots gets one entry per lot |
| Return or cancellation with restock | Shopify refund or cancellation | Units go back to the lot the sale took them from |
| Delivery counted | Receive stock (this app) | A lot balance at the product's first count on an invoice, then a receive entry per count; a correction count is a negative receive entry with its own key. Close re-costs the lot with freight spread in |
| Shelf count at receiving | Receive stock (this app) | An adjust entry: a decrease comes from the oldest lot; an increase refills lots newest first, up to what each received, and the rest is held with no cost |
| Damaged, lost, stolen or recounted | Adjust stock screen (this app) | An adjust entry with its reason: a decrease comes from the oldest lot; an increase refills lots newest first, up to what each received, and the rest is held with no cost |
| Count edited directly in Admin or POS | Nightly check | An unexplained entry: a decrease goes into the damaged/stolen catch-all from the oldest lot; an increase refills lots newest first, up to what each received, and the rest is held with no cost |

Units that don't fit in any lot are held with no cost and flagged on the Margins page: every unit of a product that has no lot at all, or an increase beyond what its lots received, because a lot never holds more than it received (L4). Sales and decreases take these units first; a sale's are costed at the oldest lot's cost and flagged as an estimate.

**Writes to two places.** Receive stock and Adjust stock change both Shopify and the ledger, in this order: (1) save the ledger entry as pending, with a unique key; (2) change Shopify's count with `inventoryAdjustQuantities` using the same key as its `@idempotent` key; (3) mark the entry confirmed. A pending entry counts toward nothing and is retried or cancelled, so the ledger never claims a change Shopify didn't make, and a retry can never apply a change twice. Shopify's own notice of that change arrives later and adds nothing, because the totals already agree.

**Keeping it in sync**

- **Bookmark pull.** The app asks Shopify for every order and refund updated since its bookmark, applies them, then moves the bookmark forward. It runs whenever the app is awake (each webhook wakes it) and at least hourly on a schedule (GitHub Actions in the deployment repo calls the app's job route). Each order line and refund line is applied once (keyed by its Shopify ID), so webhooks, pulls and retries can overlap safely. Webhooks (`orders/updated`, `orders/cancelled`, `refunds/create`) only make it faster: each one starts the pull and the pull reads the orders itself. The first pull marks when the ledger's sales start; nothing from before is imported. A scheduler outside the app calls `POST /jobs/pull` and `POST /jobs/nightly` with `Authorization: Bearer $ZEI_OPS_JOB_SECRET` and the shop in the body.
- **Nightly check,** after the store closes (time set in config). It first runs the bookmark pull, so a missed sale is never mistaken for a loss. Then it reads the on-hand count of every product the ledger knows (100 at a time), compares each with the ledger, and books any difference as unexplained. Each run is saved in `check_run`. If it finds any mismatch, or doesn't run, it alerts the owner named in deployment config.
- **Rebuild.** Lots, orders and refunds stay in Shopify, and adjustment reasons are kept in the ledger, so the ledger can be rebuilt from go-live and come out the same (invariant L5). The database is still backed up, because the adjustment reasons live only there (see Backups and go-live checks).

**Cost per item in Shopify.** The app keeps each product's "Cost per item" equal to the unit cost of its oldest lot with units left. It writes it only when that changes: when a lot runs out, or when a delivery arrives for a product that had none left (`inventoryItemUpdate`). Shopify saves the cost on every sale, so its own profit report stays close to FIFO. The two differ only when a sale spans two lots, or in the short gap before the update. At go-live this also gives products with no cost the estimated cost of their opening lot, flagged as an estimate.

**Margins page** (in the app, inside Admin)

- Revenue from Shopify and FIFO cost from the ledger, per product and in total, for a chosen date range, with margin.
- No column for Shopify's own cost (decided Dec 17). The page points to Shopify's own profit report (Analytics → Reports) for that comparison; because the app keeps Cost per item equal to the oldest lot, that report stays close to FIFO.
- Days are the store's own calendar days; buttons run the sales pull and the stock check by hand.
- Sales costed from estimated lots (`cost_basis` offer or first_delivery) are flagged.
- Units and value in the damaged/stolen catch-all, by product, so edits made outside the app are visible.
- When the nightly check last ran and how many mismatches it found. If it hasn't run, the page says so.
- **Starts at go-live**. The page shows FIFO margins from go-live on and says so. Margins for sales before go-live are read in Shopify's own profit report, which uses the "Cost per item" saved on each sale. The ledger imports no sales from before go-live, so it doesn't need `read_all_orders`; Build order does, for a year of sales.
- **Lot cost edited after some of it sold**: the ledger re-costs those sales. When the pull sees a lot's unit cost change, it updates the cost on every ledger entry that used that lot, in one database update, and records a cost-change entry (lot, old cost, new cost, when). If that lot is the oldest with units left, Cost per item is updated too. Shopify's own report keeps the old cost for those sales, so the two differ there. This also keeps a rebuild from go-live (L5) giving the same costs.

## Backups and go-live checks

All of this is in place before a store goes live, except the snapshot, which is taken just before the opening step.

**What is backed up**

| What | Why | How |
| --- | --- | --- |
| The app's Postgres database (cost ledger and the request form's staff list) | Adjustment reasons, cost-change history, which lot each sale used, the order bookmark and the staff list exist only here. A rebuild from go-live (L5) needs the adjustment reasons | The host's backups (point-in-time restore where the plan has it), plus a nightly `pg_dump` to an S3-compatible bucket with a different provider, set in deployment config |
| The app's metaobjects: distributors, offers, receipts, lots, counts, requests and order plans | Shopify has no undo for metaobject entries, so a faulty bulk write (for example to offer prices) can't be reversed without a copy | A nightly export to JSON (read with bulk queries, since Shopify stops ordinary paging at 25,000 entries) with a manifest, committed to a private git repo set in deployment config |
| A one-time snapshot just before go-live: Shopify's product export (with Cost per item) and inventory export, for every product | Go-live is the first time the app writes Cost per item in bulk. This snapshot is the only way to undo that | Exported from Admin just before the opening step and kept with the backups |

Not backed up, because they can be rebuilt: Shopify sessions, the catalog search copy, and code and config (in git). Secrets are kept in a password manager as well as on the host.

**Restore test.** Before go-live, one nightly dump is restored into a fresh database and the app is run against it: the ledger's balances and entries must match the original.

**Go-live checks**

- **Rehearsal at full size.** The opening step is run on a development store at the store's real catalog size and timed. It must make no inventory change, and the first nightly check after it must find no mismatches.
- **The nightly check alerts the owner** whenever it finds a mismatch or doesn't run. It reports each run to a dead-man's-switch URL set in deployment config (`ZEI_OPS_HEALTHCHECK_URL`): success, or `/fail` with a summary. The service alerts the owner on a fail or when no report arrives on schedule (decided Dec 18).
- **Cost spot-checks for the first weeks.** A few products with lots from receiving are checked each week: the ledger's lot cost against the paper invoice, and Shopify's Cost per item against the ledger. The nightly check compares quantities only, so a wrong cost with the right count would otherwise go unnoticed.
- **Invariant test changes are flagged.** A PR that changes an invariant test says so in its first line.

## Adjust stock screen

> Manual stock changes happen here, so the reason reaches the ledger. Shopify can't stop a count being edited directly in Admin or POS; those edits still reach the ledger through the nightly check, as unexplained.

One page in the app, on the receiving desktop with the USB scanner. Anyone with Products access in Admin can use it.

1. Scan or search for the product. The screen shows Shopify's on-hand count.
2. Enter the new count or the change, and pick a reason: **damaged** (Shopify reason `damaged`), **lost or stolen** (`shrinkage`) or **recount** (`correction`). A reason is required.
3. Save. The app writes to both places in the order above: the ledger entry as pending with key `adj-<id>` (with who saved it and the optional note), then `inventoryAdjustQuantities` with that key, the reason, the entry as its reference and `changeFromQuantity` set to the **available** count the screen showed (Shopify compares against the quantity it changes, which is available), then the entry confirmed. A new count is turned into a change from the **on-hand** count the screen showed, since a shelf count includes units on open orders.
4. If the count changed in the meantime, Shopify refuses the change, nothing is saved, the entry is cancelled and the screen shows the new count to enter again. If Shopify doesn't answer, the entry stays pending and the list of recent changes offers Retry, which sends the same request under the same key (so it can't change stock twice) for up to 23 hours.
5. Damaged and lost or stolen only remove units; only a recount can add units. A change can't leave less than 0 on hand. The page lists the latest changes with who, when, reason, note and status.

## Distributors page

> Added Dec 18. Distributors are set up in the app, not under Content → Metaobjects.

One page in the app menu, **Distributors**. Anyone who can open the app can use it. It lists every `distributor` with its ordering pattern and interval, order minimum, time to pay, website and notes.

1. **Add distributor.** A form with the `distributor` fields: name (required), order minimum, ordering pattern, days between orders, days to pay, whether its orders have no payback target, website and notes. The name box offers the store's existing product Vendor names that aren't a distributor yet, because a distributor's name is also the Vendor on its products: Quick add sets it, and the cost import finds the distributor's products by it. A name that matches a Vendor except for case or spacing is saved with the Vendor's exact spelling. A name no product uses yet is allowed, with a note. Names are unique ignoring case and spacing, and two names that make the same handle count as the same. The handle is a slug of the name, made once; Add checks that it's free first, so it doesn't overwrite an existing distributor (upsert by handle; two people adding the same new name in the same moment would end with one record holding the second save).
2. **Edit.** The same form, with the same name checks. Every field can be changed, and a cleared field is removed. Only the fields the person changed are written, so a save never undoes someone else's edit to another field. The handle never changes, even on a rename, because receipt, lot and offer handles start with it. A rename warns that products whose Vendor has the old name keep it (change them in Shopify too) and that past invoices keep their old label.
3. **Delete** is offered only for a distributor nothing references yet (no receipts, lots, offers or order plans), after a second click, to undo a typo. The app looks again just before deleting and refuses if anything references it by then.
4. The reserved opening-stock distributor (`unknown-opening-stock`) is listed but can't be added, edited or deleted here.

The page writes only `distributor` metaobjects. It never changes products, stock or costs.

## Staff request form

Staff log out-of-stock and not-carried customer requests as they happen. It should take under 15 seconds.

**Where it runs and sign-in**

The form is meant for all staff on their phones, and the embedded app only reaches people with Admin access. So the form is its own page, served by the same hosted app outside Shopify Admin, with its own light sign-in. It is not a POS extension: a store may run POS on only one or two devices, and requests come up on the floor.

- A QR code posted in a staff area opens the page. The code's address carries a secret, so it can't be guessed.
- The first time on a phone, the person picks their name and enters a PIN of 4 to 8 digits. The phone is then remembered for 120 days, so sign-in happens once per phone, not once per request.
- The staff list and PINs live in the app's database. PINs are stored hashed. A name can be switched off, and a new QR code replaces a leaked one.
- The sign-in can stay this light because the form is **add-only**: it saves new requests and never shows saved requests or customer contacts back (invariant Q3).

**Finding the product**

- One box at the top: type (name, brand, barcode) or scan the barcode with the phone's camera. Camera scanning is for this form only; receiving stays on the desktop USB scanner.
- Search runs on the app's own copy of the catalog (name, brand, barcode, variant) in its database, not on Shopify for every keystroke. The copy is refreshed by product webhooks and fully each night by its own job (`/jobs/catalog`).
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

Build order adds open requests for a variant to its suggested quantity. It lists confirmed not-in-catalog requests beside the new-item share, where they can be put on the order as typed products, counting together those with the same barcode or the same link. It lists unconfirmed requests separately, for information only; they need no action and close on their own.

The form needs the `write_files` access scope for photos, and the `products/create`, `products/update` and `products/delete` webhooks for the catalog copy.

**How it is built** (Dec 18):

- **Setup in Admin.** A **Request form** page in the app (inside Admin) shows the QR code (print, or make a new one), the staff list (add a name with a PIN, give a new PIN, switch a name off or on) and the catalog copy's size with a Refresh button. Saved requests are seen in Admin under Content → Metaobjects, not on this page.
- **The link.** The form's address is `/r/<secret>`, with a random secret of 32 characters. The database keeps the secret so the page can show the QR code again for reprinting. Making a new QR code stops the old address working and signs every phone out.
- **Sign-in.** Pick a name, enter a PIN of 4 to 8 digits (stored as a salted scrypt hash). Five wrong PINs in a row lock that name for 15 minutes; each try is counted before the PIN is compared, so tries sent at once can't pass the limit. The phone is remembered for 120 days by a cookie signed with a key derived from the app's API secret; it carries the staff id, the link version, the name's sign-in version and the expiry. Switching a name off or giving it a new PIN raises that name's version, and a new QR code raises the link's, so those phones are signed out at once and stay out until someone enters the PIN again.
- **Catalog copy.** One row per variant: name, variant name, brand, barcode, SKU and a small image, with no cost, price or stock. Products webhooks update one product at a time; each night (the `/jobs/catalog` job) and on Refresh, a bulk export of every variant refreshes the copy and removes rows for products that are gone. An empty export never empties a copy that had rows. Search needs every typed word to appear; an exact barcode or SKU match comes first.

## Product costs page

One page in the app menu, **Product costs**. It answers "what does each distributor charge for this, and what did we pay for the units we have?" Scan a barcode or search, and the page shows for that product:

- **Offers:** each distributor's current offer, with its cost, price date, price source, item number, pack size and MOQ, cheapest first. An offer holds its newest price (O2). If a product has more than one offer from the same distributor (O1 allows one per item number), the page shows the one with the newest price date and lists the others under it. Discontinued offers are listed last and marked. A price older than 90 days is marked.
- **Lots:** each lot, newest first, with its date, distributor, invoice number, units received, units left and unit cost. Units left come from the cost ledger. Estimated costs (`cost_basis` other than invoice or shopify_cost) are marked. Lots that are used up can be hidden.
- Shopify's on-hand count, Cost per item and selling price, for reference.

The page only reads. It never changes offers, lots, stock or Cost per item. Build order can open the same view from any line.

## Bills to pay page

One page in the app menu, **Bills to pay** (`/app/bills`). It lists the invoices received in the app that nobody has marked paid: overdue ones first, then week by week (Monday to Sunday) by due date. The due date is the invoice date plus the distributor's `days_to_pay`. A distributor with no `days_to_pay` has its bills under "No due date". One with 0 is paid upfront or on delivery, so its invoices are never listed.

The amount is what was received at the entered costs, plus freight, less the invoice discount. Freight and discount are typed at Close, so an open invoice's amount can still change, and it says so. An invoice nothing has been received on is left out.

**Paid** marks a bill paid. A bill never counts as paid on its own, so one past its due date stays until someone presses it. The last 20 marked paid are listed below, each with **Not paid** to undo a wrong tap. The page writes only `paid_at` and `paid_by` on the `receipt`; the app pays nothing itself. Bills from before the app aren't there, so the total is too low for the first weeks.

Build order shows the same totals beside its budget and links here (P4: Build order itself writes only orders). If they can't be read within 10 seconds, the order opens without them.

## Build order screen

The scope below was agreed on Dec 26, 2026. The rules (`packages/core/src/orderPlan.ts`), saved plans, units on order (`savedPlans.ts`), the sales history and the pages (`apps/shopify-admin/app/buildOrder.ts` and `buildOrder.server.ts`) are built (Dec 26). It is in the menu as **Build order** (`/app/orders`).

The screen works on phones, tablets and laptops. It stays inside Admin, so on a phone it opens through the Shopify app or Admin in the browser. It works on one distributor at a time. It suggests quantities and people decide. Nothing is sent to the distributor and no stock changes. The suggestions come from fixed rules, with no AI: the same inputs always give the same list.

**Who uses it:** whoever places orders, both at a desk and walking the aisles with a tablet. The budget can be set before the list is opened, or chosen after seeing what the full list costs. Both work.

**Inputs**

- Distributor
- Days until the next order with this distributor (default: `order_interval_days`)
- Budget in dollars (optional)
- Recent sales window (default: 60 days)

**Which items are listed**

- Products whose Shopify Vendor is the distributor, at their Cost per item, plus every product the distributor has an active offer for, at the offer's cost. The offer's cost wins when both exist.
- The last 12 months of sales choose which of these are considered. A product with an open confirmed request is always listed, whatever its sales.
- An item that has no stock and no sales in the recent window, but sold earlier in the year, goes on a separate **"Bring back?"** list with no quantity filled in, unless a customer has an open confirmed request for it. Then it stays on the main list.
- A product that is archived or a draft in Shopify is left out, unless a customer asked for it or it is already on the order. Then it is marked.
- The buyer can add any other product by scan or search.
- Offers are the main source. Past invoices are loaded as offers before a distributor's first order (see Invoice import), so Vendor and Cost per item only fill in what the invoices don't cover.
- Once the distributor has active offers, a product known only by its Vendor goes on a **"Check they sell it"** list with no quantity filled in, unless it is requested or the buyer marks it must-have. Vendor alone often names a brand another distributor sells.
- **Left out** (listed apart, no quantity): an item that sold under 1 unit per 30 days recently and under 8 in 12 months, and an item whose smallest pack would make the stock last over 120 days. If the shelf is empty, that second kind shows as **"Your call"** instead.
- An item with no cost is marked. The buyer can type one for this order. Until then its line is left out of the order total and the budget.

**Per item, the screen calculates**

| Value | How |
| --- | --- |
| Daily sales | Units sold in the recent window ÷ its days. For an item that is out of stock now, the higher of that and its 12-month daily average, so a stockout doesn't hide demand |
| Available | On hand + on order, minus the on-order units held for linked customer requests. A negative on-hand counts as 0 and is marked |
| On order | Units on this item's sent plans that haven't arrived, with the date they were ordered |
| Needed quantity | Daily sales × (days until the next order + a 7-day buffer) − available, plus open confirmed requests, never below 0, rounded up to the pack size. If the packs would make the stock last over 120 days, fewer packs. Requested and must-have items skip that limit and the "barely sells" rule |
| Days the stock will last | (Available + the quantity being ordered) ÷ daily sales, after rounding to packs, so a pack that is too big is visible |
| Cheaper elsewhere | Flag if another active offer for the same variant is at least 5% cheaper, with that distributor's name and cost. Hidden for products with only one offer |
| Price age | Flag if the offer's `price_date` is older than 90 days |

**Shelf count:** each line has an optional box for what is really on the shelf. It replaces on hand in this plan's calculation only. It never changes Shopify stock; that is still done on Adjust stock or at receiving.

**On order:** marking a plan sent puts its units on order. They go down as the item is received from that distributor on receipts opened in the app after the plan was marked sent, oldest plan first (a plan past its 30 days comes after the others). What is left stops counting when the plan is marked received or cancelled, or 30 days after it was sent. An order set back to draft remembers its sent date, so it can be marked sent as of that day again. A sent plan nobody closed is not followed at all after a year.

**Requests:** a plan line keeps links to the customer requests it covers. Build order never writes to the request itself (P4). A linked request isn't counted again while its units are on order or once they have arrived. If the plan is cancelled or expires, or is marked received without the item, the request counts again. Once the units arrive they are ordinary stock: nothing holds them back for the customer in the next plan. This is accepted, because nobody marks a request as picked up, so a hold would never end.

**Pack size and dozen price:** the pack size comes from the offer, else from the item's latest line on an order placed with this distributor (about the last year of them), else 1, and can be typed on the line. A price can be typed per dozen or per unit; it is stored per unit.

**Budget:** money is given out pack by pack, never above what an item needs, and the total never goes over the budget (P3). Enough for every customer request comes first, then must-haves, then about two weeks of stock (14 days) for steady sellers (5 or more units per 30 days), fastest first; the last pack may take one a little past the two weeks. The rest goes to whichever next pack is expected to earn the most gross profit per dollar, from cost, selling price and daily sales. (This replaces "out of stock first, then lowest cover", which put every out-of-stock item in a tie.) Each item keeps its needed quantity separate from its approved quantity, so the cut is visible. Money left after that goes to needed items with no expected profit, such as one with no selling price. Items with no cost take no budget.

**The goal** (agreed Dec 26, 2026): order products that sell before the invoice is due, while making the most gross profit. So the order as a whole should pay for itself in time, and beyond the two weeks for steady sellers, profit decides.

**Expected payback:** the bar shows how much of the bill the order's own sales should bring in by the due date, such as "Expected back by Jan 10: $1,420 of $2,150 (66%)". The due date is today plus the distributor's `days_to_pay`. With 0 days to pay, it is the day of the next order. Only sales the order adds are counted (expected sales with the ordered units, less those the stock already covers, at the selling price), so an item with no sales history counts as zero, unless a customer asked for it: requested units count as sold. Lines with no cost are in neither number. It is a guide and never blocks an order or changes a quantity. A distributor marked `no_payback_target` shows none, and one with no `days_to_pay` shows a link to fill it in.

**New items:** a new item is one with no sales in the last 12 months that no customer asked for. The buyer sets the share of the budget for them (`new_item_share`; of the order total when there is no budget) before one can be added, and an order with new items can't be saved without it. The screen shows what the share allows, what is used, and what the last order placed with this distributor set and used. Going over is shown in red and doesn't block. No number is suggested. "Bring back?" items on the order are added up beside it, with no limit.

**Products not in Shopify yet:** the buyer can type one on the order with a name, the distributor's item number, a price and a quantity. No product is created. It prints on the purchase order, counts toward the new-item share, and is made with Quick add when it arrives. It has no selling price, so the payback counts nothing for it. Requests for products the store doesn't carry are listed beside the share, each with a button that starts such a line and links the requests to it, or adds them to a line with the same name; that line doesn't use the share. The requests leave the list while the order is on its way and once it is marked received. The app can't match a typed product to what arrived, so a received order takes it as arrived in full.

**Order minimum:** the screen shows the approved total against `order_minimum` and how far short it is.

**Add-ons:** when the order is under the minimum, or the budget has room left, the screen lists this distributor's other items with less than 30 days of cover, lowest first.

**MOQ flag:** MOQ never changes the suggested quantity. If an item's suggested or approved quantity is above 0 but under the offer's `moq`, the line is flagged, for example "Below MOQ (24)". Management can then round up, drop the item, or buy it elsewhere.

**Output:** the plan is saved in Shopify as an `order_plan` with its lines, with status draft. It can be reopened, edited, marked sent, and printed or exported as a purchase order for the rep. Saved plans can be viewed in Admin under Content → Metaobjects.

**The pages** (built Dec 26, 2026):

- **Build order** (`/app/orders`): start an order with a distributor, and every saved order with its status. It shows which days the sales cover and can read them again.
- **The list** (`/app/order`): inputs, a total that stays in view, a box to scan a product to find or add it, search by name, and the lists above. Each line has the quantity with − and + by the pack; price (per unit or dozen), pack size, shelf count and must-have open under it, with a link to Product costs. A quantity someone typed stays until "Undo my quantity" or "Recalculate all quantities". Unsaved work is kept on the device.
- **Reopening a draft** keeps every saved quantity. If the distributor's price changed since, the line uses the new price and says what it was. An item that is needed now but wasn't on the draft comes in at 0, marked with what it needs.
- **Purchase order** (`/app/purchase-order`): the lines with a quantity, to print or download as an Excel file laid out like the store's own purchase order form. Marked sent, received or cancelled here, and each step can be undone. Marking it sent sends nothing; the file goes to the rep by hand.

**Left out of the first version:** order schedules and reminders, and anything that needs AI invoice reading.

**Sales history:** `read_orders` covers only the last 60 days, so the 12 months need the `read_all_orders` scope. Shopify's documentation says an app made in a merchant's own Dev Dashboard organization, for its own stores, needs no approval for it. The app asks for it since Dec 26, 2026; until a new app version is released and approved on the store, only 60 days are read, and Build order says how many days it has. If Shopify refuses it, sales totals are loaded once from a saved export and kept up from there.

**How sales are kept:** the app keeps units sold per product per day for the last 12 months in its database (`item_sales`), so the screen doesn't read a year of orders each time it opens. A nightly job (`/jobs/sales`) rebuilds the copy from Shopify with a bulk query. Orders are dated by `processedAt`, which imported orders carry as their real date; cancelled and test orders are left out, and refunded units don't count. The numbers end with the last full day. The screen shows that day and how far back the orders go.

**Sales from a file:** a test store has no real orders, so `POST /jobs/sales-file` can load past sales into that copy instead, as units per day by barcode or SKU. Codes that fit no product, or several, are left out and counted. The nightly job and "Refresh sales" then leave the copy alone, and Build order says the sales came from a file. `{"forget": true}` goes back to the store's own orders. It writes only the app's sales copy, nothing in Shopify, and needs the job secret.

The 7-day buffer, the 5% and the 90-day thresholds are defaults that each deployment can override in config.
