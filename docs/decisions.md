# Decisions log

Product decisions for zei-ops and why they were made. Newest entries go at the top. Format: date · decision · why. Store-specific decisions live in each deployment's own repo.

## 2026-12-29: imports match codes across the whole store

- **An invoice line's barcode and known item code are looked up on every product, not only the distributor's own.** Why: a product's Vendor names one distributor, but several sell it, so a second distributor's invoice left those lines unmatched. An item code used as a SKU and title matches still look only at the distributor's own products: another distributor can use the same code for something else.
- **A bulk-load pick can name the product by barcode** instead of its variant id. It must fit exactly one product. It can also give a pack size, for a box the reader took for one piece.

## 2026-12-28: past invoices can be loaded in bulk

- **A job route (`POST /jobs/import`) loads invoices without the page.** Each file is read first and nothing is saved; a second call saves that read. Only lines matched by barcode, SKU or a known item code, on an invoice that adds up, are saved without a person (O5); a code found in a product's title isn't enough here. Other lines are skipped and named, and saving again with a person's picks adds them. An invoice that doesn't add up goes through the page. Why: loading a year or more of a distributor's invoices one file at a time takes a person hours.

## 2026-12-28: past sales can be loaded from a file

- **A deployment can load past sales into the app's sales copy from a file,** matched by barcode or SKU, and refreshes then leave them alone. Why: Build order suggests almost nothing on a test store, which has the products but none of the sales. Creating a year of test orders would also move stock and fill the cost ledger.

## 2026-12-27: Build order's goal, first part

- **The goal is to order what sells before the invoice is due, while making the most gross profit.** The order as a whole should pay for itself by the due date; single items may still have units left. Why: the bill comes due whether or not the goods sold, so time to pay is the real limit on an order.
- **The expected payback is a guide.** It never blocks an order or changes a quantity. Why: real orders checked against it paid back about two thirds in time and were still reasonable orders.
- **Steady sellers get about two weeks of stock, then profit per dollar decides.** This replaces covering steady sellers in full first. Why: with a tight budget, profit first earned more in a check on a real order, and the two weeks keep the basics from running out. The two weeks is a starting value. Checked on two real orders at four budgets each, it earned as much as the old rule or more every time, and left at most two steady sellers with nothing.
- **Days to pay is a number on the distributor,** with 0 for paid upfront or on delivery. Such orders should earn back their cost before the next order. A distributor whose orders only fill gaps can be marked as having no payback target.

- **A bill counts as paid when someone presses "Paid",** not on its due date. Overdue ones stay, marked. Why: an automatic rule would hide bills that are paid late. The cost is that a forgotten tap leaves the total too high.
- **Only invoices received in the app are listed.** Older bills aren't typed in. Why: nothing to set up; the total is right once the older bills have been paid.
- **"Paid" is on its own page, not on Build order.** Why: Build order writes only orders (P4), and paying is often a different person's job.
- **Bills from distributors paid upfront or on delivery are left out.** Why: they are paid before anyone could press a button.

- **New items need a share of the budget, set on each order before any can be added.** New means no sales in the last 12 months. The last order's share is shown and no number is suggested. Going over is flagged, not blocked. Why: nothing is known about these items, so how much to risk on them is a person's decision, made on purpose.
- **"Bring back?" items and items customers asked for don't use the share.** "Bring back?" items are added up apart, with no limit. Why: they have a sales record, and a requested item has a buyer waiting.
- **A product that isn't in Shopify can be typed on an order.** Creating the product first was the alternative. Why: products that never arrive would stay in the catalog, and writing them on the paper order would leave the total and the share wrong. `variant` on `order_plan_line` is now optional for this.
- **A typed product counts as arrived in full when its order is marked received.** Why: its store item is only made on arrival, so nothing links the two.

## 2026-12-26: the app asks for older orders

- **`read_all_orders` is added to the scopes,** next to `read_orders`. Why: Build order needs a year of sales, and `read_orders` gives 60 days. A new app version has to be released and approved on each store; nothing breaks before that. Build order only reads units sold from it, and the cost ledger still starts at go-live.

## 2026-12-26: Build order's pages

- **The list recalculates in the browser as the buyer types,** with the same rules in `core`. Why: on a tablet in an aisle, waiting for the server after each tap would make it unusable.
- **An order changes status on its purchase order page,** not on the list. Why: the person sees exactly what was ordered at the moment they say it was sent.
- **Reopening a draft never changes a saved quantity.** What is needed now but wasn't saved comes in at 0, marked. Why: people decided those numbers; new needs should be seen, not slipped in.
- **The Excel purchase order is written by the app without a library,** in the layout of the store's paper form. The employee's name and I.D. are typed when exporting and are not saved.
- **Unsaved work is kept on the device.** Why: a tablet's browser can drop the page while someone checks a shelf.

## 2026-12-26: saved order plans and the sales history

- **Units arrive on a plan from any invoice of that distributor opened after the plan was sent,** oldest plan first. A plan marked received keeps the units that had arrived by then on its lines (`received_qty`). Why: receiving always starts from the invoice (order plans never pre-fill it), so matching has to happen behind the scenes, and a stored count says later whether a linked request was met.
- **A sent plan stops counting as on order after 30 days.** Why: a plan nobody closes must not hide a need for long.
- **Every status step can be undone** (sent back to draft, received back to sent, cancelled back to draft). Why: a wrong tap on a tablet shouldn't need a visit to Shopify's records.
- **Saving refuses when someone else changed the plan in between,** and a repeated save makes no second plan. Why: a plan can be open on a tablet and a desk at the same time.
- **A price typed per dozen is kept as typed** (`dozen_price`), next to the unit cost. Why: a twelfth of $10.00 isn't a whole number of cents, and the purchase order must show the price the distributor quoted.
- **A quantity a person sets is kept as it is and paid for first;** the budget rule fills in only the rest. Why: people decide. P3 holds for everything the rules fill in.
- **A year of sales is copied into the app's database every night** (`/jobs/sales`), as units per product per day. Why: reading a year of orders each time the screen opens would take minutes.

## 2026-12-26: Build order's rules

- **The rules are fixed numbers in `packages/core/src/orderPlan.ts`:** a 7-day buffer; no pack that makes stock last over 120 days; items under 1 unit per 30 days recently and under 8 a year are left out; under a budget, requested and must-have items, then steady sellers (5 or more per 30 days), come first, then the best expected gross profit per dollar. Why: a first trial on real orders did better with these than with plain need. They are starting values to tune after real orders.
- **An out-of-stock item whose pack would last too long shows as "your call", with no quantity.** Why: leaving it out hides an empty shelf, and filling it in ties up money.
- **A product known only by its Shopify Vendor gets no quantity once the distributor has offers.** Why: in a blind test against a real order, Vendor sent almost half of the budget to products that distributor's invoices don't show.

## 2026-12-26: importing an invoice also keeps what was delivered

- **Saving an imported invoice records each product's units and landed unit cost in the app's database** (`past_delivery`, one row per product per invoice). The layered opening step will build opening stock from it. Why: an offer keeps only the newest price (O2) and no quantity, so without this the invoices would have to be loaded a second time at go-live.
- **It changes no stock and creates no lots (O3, R6).** Importing the same invoice again replaces its rows, so units never count twice; for an invoice loaded in parts, a person ticks that the file is another part and the rows are added. An older invoice whose price is not used still records its delivery.
- **A line is left out, and the page says which, when its quantity or price couldn't be read or its amount isn't quantity × price;** so is an invoice with no number. Why: guessed units or a guessed $0 would make opening stock look known when it isn't.

## 2026-12-26: AI invoice reading in the app server

- **A new package, `packages/invoice-reader`, holds the TypeScript reader:** the `Extractor` interface, `VisionModelExtractor` on the official Anthropic SDK, and the loader for the deployment's reader config. The result format, the shape check and the total check are in `core`, so sheets typed by hand go through the same checks. Why: the AI SDK and the reader config are neither domain logic nor Shopify code.
- **It uses the same prompt, fields and YAML config as the Python reader,** and a test fails if they drift apart. Why: the accuracy test (Dec 14) measured that prompt, and one config file should mean one thing.
- **A read runs in the background and is saved in the app's database** (`InvoiceRead`: status and result, kept 30 days; the invoice file itself is not kept). The page asks how it is going every two seconds. Why: a long invoice can take longer than a host lets one request stay open, a host may run more than one machine, and the asking keeps an idle-stopping machine awake. A read cut off by a restart shows as interrupted after a minute and can be tried again.
- **When a read fails, the page says why in plain words and offers Try again or Enter by hand** (decided Dec 14). The same by-hand sheet opens on a finished reading as **Correct the lines**. Why: until now a misread price could only be skipped, not fixed.
- **A price read as per pack is divided by the pack size** before it becomes a unit cost, and the line is flagged and never ticked in advance (O6). Why: the import used the printed price as it was, which was right for the first distributor, whose prices are per unit, but would store a pack price as a unit cost for others. Descriptions like "12PK" can be mistaken for a pack price, so a person confirms or clears the pack size.
- **A distributor set to the template reader gets a message to load its `.json`,** because that reader is not deployed.
- **The Import invoice page stays out of the menu** (decided Dec 18) and opens at `/app/import`.
- **An imported price goes to the offer the distributor already has for the product.** An offer saved at receiving without an item code gets the code from the invoice and keeps its handle, and receiving passes that handle back. An offer with a different code stays separate. Why: matching by code alone would give one product two offers from the same distributor (O1), one of them out of date, once past invoices are loaded.

## 2026-12-26: opening stock built in layers from past invoices

- **At go-live, a product's opening stock becomes one lot per past delivery, working back from the newest invoice until the units on the shelf are covered.** Units the invoices can't explain go in one older lot, marked as an estimate. This replaces the single opening lot per product. Why: the oldest units sell first, so what is on the shelf came from the latest deliveries, and one cost for all of it (or none) makes margins wrong.
- **It changes invariant R7** (was "at most one opening lot per variant"): a product's opening lots add up to on-hand at the snapshot, no inventory changes, and a re-run creates nothing new. The tests written for the old rule still pass unchanged, since a product with no deliveries still gets one lot; new ones cover layers.
- **The older lot takes the oldest used delivery's cost, marked as an estimate,** even when Shopify has a Cost per item. Why: that is the nearest known price to those units, while Cost per item can have been typed at any time. With no deliveries on record, the Dec 8 cost rule stays.
- **Every product with stock is built this way, also those that have a cost in Shopify,** and Cost per item is then set to the oldest lot's cost (L6).
- **The ledger starts each product's whole balance from the frozen snapshot, even if Shopify refuses one of its lots;** a new run writes the missing entry. Why: waiting for a second run would mean working out what sold in between.
- **Order of work:** the Product costs page, AI invoice reading with past invoices loaded as offers, layered opening stock, then Build order.

## 2026-12-26: Product costs page, and past invoices as offers

The page is built; loading past invoices is next.

- **A Product costs page is added to the first release.** It shows, for one product, each distributor's latest offer and every lot with its cost and units left. It only reads. Why: the data is saved already, but in Shopify Admin each offer has to be opened to see its cost, and units left aren't shown there.
- **Past invoices are loaded as supplier offers,** so Build order runs on offers, with Vendor and Cost per item only filling gaps. Why: without this, offers would start empty and fill only as deliveries arrive.

## 2026-12-26: Build order's scope

Agreed before building. Nothing is built yet; the record definitions change with the build.

- **A year of sales picks the items, and recent sales set the quantity.** An out-of-stock item uses the higher of its recent pace and its yearly average. Items that stopped selling and have no stock go on a separate "Bring back?" list with no quantity. Why: 60 days alone misses items that have been out of stock for longer, and a year alone would reorder items that died.
- **The app will ask for `read_all_orders` when Build order is built.** Why: `read_orders` covers only 60 days. A saved sales export is the fallback.
- **The list starts from products whose Vendor is the distributor, at Cost per item, plus the distributor's offers.** The offer and the cost become optional on a plan line; the buyer can type a cost and add any product. Why: few products have an offer until invoices have been received or imported.
- **Units on sent plans are subtracted,** go down as deliveries arrive, and stop counting after a while. Why: otherwise the next order buys them twice, and a plan never closed would hide a shortage for good.
- **A plan line links to the customer requests it covers, and the request isn't written.** It counts again if the item doesn't come. Why: requests would otherwise be ordered twice, and P4 stays as it is.
- **A tight budget goes to must-haves and requested items first, then to the best expected gross profit per dollar.** Why: "out of stock first, then lowest cover" put every out-of-stock item in a tie.
- **Pack size, dozen price, how long the stock will last, and a shelf count for the plan only** are on each line. Why: distributors sell in packs, and Shopify's count is not always right. The shelf count never changes stock.
- **Order schedules and AI invoice reading stay out of the first version.** The cheaper-elsewhere flag stays, shown once a product has a second offer.

## 2026-12-26: a pull request updates the docs it makes stale

- **A PR that changes what is built or decided also updates `docs/`, the diagrams and `CLAUDE.md` in the same PR.** Why: docs updated later, in batches, fell behind without anyone noticing.

## 2026-12-24: opening stock whose first delivery is free counts as $0

- **A pending opening lot takes $0 when the product's first delivery is free goods,** as built. This settles the open question from Dec 22: units from before go-live then show no cost, and that is accepted. It only touches products that had stock but no known cost at go-live.

## 2026-12-24: Quick add can publish to every sales channel except some

- **`ZEI_OPS_PUBLICATIONS` also takes `*` for every sales channel and `-Name` to leave one out** (e.g. `*,-Online Store`). Why: a store without product photos wants quick-added products at the register and on its other channels but not on its website, and a channel added later is then included without a config change.
- **The product is also taken off a left-out channel,** because a channel can be set to add every new product by itself. A left-out name the store doesn't have is refused before the product is created, so a misspelling can't put products on the website.
- **A retry that finds the product already made by an earlier try sets its channels too.** Why: before, a try that failed between creating and publishing left the product off the register for good.

## 2026-12-24: job routes and the records export at full catalog size

Found while preparing the full-size go-live rehearsal, before any run at that size.

- **A job route that takes longer than 15 seconds keeps its connection busy** with spaces before its JSON, and breaks the connection off if the job fails after that. Why: the host closes a connection that is quiet for about a minute and stops a machine with no traffic. The nightly check reads every product in the ledger, which at tens of thousands of products takes minutes, so it would have been cut off part way. A longer proxy timeout alone was rejected: users report that the setting doesn't always work, and it is easy to miss in a new deployment's config.
- **The nightly metaobject export reads with bulk queries instead of paging.** Why: Shopify stops paging at 25,000 entries, and the opening step can write more lots than that. A bulk read that doesn't complete, or gives fewer entries than Shopify counted, fails the export, so a partial backup is never saved.
- **Scheduled jobs renew their Admin API access every 4 minutes.** Why: the library renews an expiring token only when a client is made, so a job longer than about 5 minutes could lose access half way.

## 2026-12-22: signing phones out of the request form

- **Switching a name off cancels its phones' sign-ins for good, and so does a new PIN.** Each phone needs the PIN again, even after the name is switched back on. Why: found in the hand test. Before, the sign-in was only blocked while the name was off, so a lost phone got back in once the name was on again, and a new PIN didn't sign anyone out.
- Phones signed in before this change enter their PIN once more.

## 2026-12-22: extensions stay out of the database dump

- **The nightly dump leaves out every Postgres extension** (`pg_dump --exclude-extension=*`, needs pg_dump 17). Why: the first restore test of a hosted dump failed, because the managed host adds its own monitoring extension (`pg_stat_monitor`) and other Postgres servers don't have it. The app's migrations use no extensions. If one ever does, the dump must include that one; the restore test in CI fails until it does.

## 2026-12-22: scanning a just-created product

- **When a scanned code isn't found, the app searches once more by SKU alone** (Receive stock, Adjust stock and Quick add's check before it creates a product). Why: measured on the development store, Shopify's barcode search was unreliable for 6 to 20 seconds after a product was created, found one moment and missed the next, while a search by SKU alone found it right away in all 7 tries. This broke the nightly browser test on Dec 21 and 22. It helps only products whose SKU is their barcode, which Quick add always sets. A code nobody has costs one more search.

## 2026-12-22: the cost box starts empty

- **On Receive product, the cost box always starts empty** (replaces the Dec 16 starting cost from the distributor's offer or Cost per item). For a product already received on the same invoice, leaving it empty keeps the cost typed there. Why: after Close the offer includes freight, so accepting it on the next invoice added freight twice; an empty box makes staff read the paper and can't hide a price change.

## 2026-12-20: hand tests and browser tests on the dev store

- **The receiving, stock and Margins flows were hand-tested on a development store Dec 19–20, and all 18 browser tests pass** (PR 56). Not tested by hand: a barcode shared by two products, a dropped network during a save, the scheduled job routes, and the request form on a phone.
- **`architecture.md` now matches the Dec 17 rule for increases** (refill lots newest first, up to what each received, the rest held with no cost). It still said "into the newest lot", which L4 doesn't allow. The code was already right; corrected Dec 22 with the rest of the docs.

## 2026-12-18: staff request form, part 2 (sign-in, staff list, catalog copy)

- **The staff list and QR code are managed on a Request form page inside Admin.** Why: only people with Admin access should add staff or reprint the code, and Admin already signs them in. (This settles "where the staff list is managed".)
- **A phone stays signed in for 120 days** ("a few months"), by a signed cookie rather than a session table. Switching a name off or making a new QR code signs those phones out at once. Why: no extra table to clean up, and both ways of cutting access still work.
- **PINs are 4 to 8 digits; five wrong in a row lock the name for 15 minutes.** Why: a short PIN is only safe with a limit on guesses.
- **The QR secret is stored as it is, not hashed,** so the page can show the code again for reprinting. Why: it opens only the sign-in screen, which still needs a name and PIN.
- **The catalog copy is refreshed nightly with a bulk export,** plus products webhooks in between. The refresh is its own scheduled job (`/jobs/catalog`), not part of `/jobs/nightly`, and the Admin page's Refresh button waits until it ends. Why: paging through tens of thousands of variants with normal queries would take most of an hour of API limit, while a bulk export runs on Shopify's side; a refresh that can take many minutes shouldn't hold up or fail the ledger's nightly check, and a host that stops idle machines could cut off a refresh left running in the background.
- **The form refuses a request body over 6 MB, or one for an unknown address, before reading it; PINs are checked with async scrypt; each wrong try is counted before the PIN is compared; the camera reads only retail barcodes (EAN, UPC, Code 128, ITF).** Why: the form's address is reachable by anyone who sees the QR code, so it must not let a stranger fill memory, stall the app or try PINs past the limit; QR codes and Code 39 can hold characters a barcode field refuses.
- **New package `packages/request-form`** for this database and sign-in code. Why: `ledger-postgres` is the cost ledger's code; this keeps the request form testable without Shopify.

## 2026-12-18: restore test

- **Each nightly dump records the fingerprint of the exact snapshot it holds.** A repeatable-read transaction exports its snapshot, hashes every table (row count plus a hash of the sorted row hashes), and `pg_dump --snapshot` dumps that same snapshot while the transaction is open. The fingerprint goes into the bucket beside the dump. Why: the spec's restore test says the restored ledger "must match the original", and the live database keeps changing, so the only exact original is the dump's own snapshot.
- **The restore test restores a dump into a fresh database and compares fingerprints** (`scripts/restore-check.ts`); CI runs it on every change against a real Postgres. Why: a backup that has never been restored isn't known to work.

## 2026-12-18: opening step, part 3 (first delivery fills a pending opening lot)

- **When a delivery is confirmed in the ledger, a pending opening lot for that product takes its cost:** the lot in Shopify is updated first (an upsert of `unit_cost_paid` and `cost_basis` first_delivery, by handle), then the ledger records the recost once (key `first-delivery-<opening lot>`), then Cost per item follows (L6). If the Shopify write fails, the ledger still shows the lot pending and the next delivery tries again. Why: the Dec 8 rule; writing Shopify first means the two can't end up disagreeing for good.

## 2026-12-18: opening step, part 2 (Shopify side and run page)

- **The opening step runs from a page at `/app/opening`, not in the menu,** on allowlisted stores only. It reads first (snapshot of on-hand at the store's location and Cost per item, newest offer costs, opening lots already written, each with one bulk query), shows a summary, and writes nothing until a person types the store's domain and confirms. Why: it runs once per store and is the first bulk write to the live store, so it needs a deliberate go-ahead and a dry run.
- **It writes with bulk mutations in files of 10,000 lines:** lot upserts by handle, then each variant's lot list (read again just before, so a lot added since the snapshot is kept), then Cost per item where the cost came from an offer, then the ledger's opening balances. Why: 50,000 single calls would hit rate limits and take hours; each file is idempotent, so Retry resends it safely.
- **The run is saved after every step and driven by the page in short steps** (start or check one bulk job, or about 15 seconds of ledger events). A closed tab or a restarted machine only pauses it. Lines Shopify refuses are listed; a new run writes them, and creates nothing for products already opened (R7).
- **Taking the snapshot starts the sales pull at that moment** if it hasn't started, so later sales reach the ledger. If the pull started earlier, the page says so. Why: sales between the pull's start and the snapshot would otherwise be counted against the opening lot twice; at go-live the pull starts with the snapshot.
- **The app needs bulk mutations turned on in the Dev Dashboard.** Why: Shopify requires it for apps managed there.

## 2026-12-18: opening step, part 1 (core plan)

- **`planOpening` in core plans the go-live opening lots from a snapshot** (each product's on-hand and cost, plus its newest offer cost): one closed lot per product with stock, handle `opening-<item>`, at its on-hand count, with Shopify's cost, else the offer (estimate), else pending; and the ledger's opening event for each. It plans no stock change. For opening lots already written it plans no new lot, only their ledger events again (no-ops if recorded), so a re-run creates nothing new and a run that stopped between Shopify and the ledger still ends balanced (R7, L3). A product listed twice with different values makes it refuse the snapshot. Costs are rounded to the cent exactly; one that rounds to $0 counts as no cost. Why: the rules are the spec's (Dec 8); keeping them pure lets R7 be tested before the Shopify side exists.
- **A pending opening lot takes the first delivery's cost through a recost event** keyed `first-delivery-<opening lot>`, with cost basis `first_delivery`, so it applies once (L3) and sales already taken from that lot are re-costed like any recost. It uses the delivery's entered cost (before freight is spread at Close); confirmed Dec 19, because opening lots that take Shopify's Cost per item carry no freight either, and the fill needn't wait for Close. Why: the Dec 8 rule, reusing the ledger's existing recost path.

## 2026-12-18: backup and alert job routes (step 5b)

- **`POST /jobs/backup` dumps the database to the bucket from inside the app** (`pg_dump` custom format, key by date and time, SHA-256 returned), and **`POST /jobs/export` returns every app metaobject as JSON** with a manifest; the deployment's backups workflow commits that to its private repo. Why: the database is only reachable from the host's private network, so the dump runs where the database is; the export needs no write access anywhere, so the app never holds a git token.
- **Entries and fields are sorted in the export**, so a night with no changes gives identical files and git shows only real changes.
- **Customer contacts are left out of the export** (`customer_request.customer_contact`): they stay only in Shopify. Why: the request form never shows contacts back (Q3), and a git repo would keep them forever.
- **`pg_dump` gets its connection through libpq environment variables**, never on its command line, and any error text has the password removed. It uses `DIRECT_DATABASE_URL` when set, since a pooled address can't serve a dump.
- **The nightly check's report to the dead-man's switch is sent from the job route only**, not from the Margins page's "Run the stock check now" button, so a manual run in the day can't stand in for a missed night. A report that can't be sent never fails the check.

## 2026-12-18: Distributors page

- **Distributors are added and edited on a Distributors page in the app** (Ismael asked for it). Since receiving starts from an invoice opened by hand, a new distributor needs no template or reader setup, only its record, and Content → Metaobjects was the only way to make one. The page lists distributors with Add and Edit for every `distributor` field. Why: adding a distributor should take a minute and no Admin know-how.
- **A distributor's name is its products' Vendor, so Add offers the store's existing Vendor names** and allows a new one with a note. Names are unique ignoring case and spacing. Why: Quick add writes the name into Vendor and the cost import finds products by it, so a spelling that differs from the products' Vendor silently splits them.
- **The handle is made once from the name and never changes; a rename warns** that products keep the old Vendor and past invoices keep their old label. Why: receipt, lot and offer handles start with the distributor's handle, so changing it would break the one-record-per-invoice rule.
- **Delete only for a distributor nothing references yet** (no receipts, lots, offers or order plans), checked again just before deleting. Why: to undo a typo without ever leaving invoices or costs pointing at nothing. The reserved opening-stock distributor can't be changed on the page.

## 2026-12-18: hosting setup (Fly, Postgres, schedule)

- **The image is built from the repo root** (`Dockerfile`), with the workspace packages, and runs `prisma migrate deploy` on start. Why: the app imports the workspace packages, which the template's app-only Dockerfile can't see; migrating on start keeps the database in step with each deploy.
- **Postgres has its own Prisma schema copy and migrations** (`apps/shopify-admin/prisma/postgres/`), generated from the SQLite schema; local runs keep SQLite. CI checks the copy, applies the migrations to a real Postgres, and runs the ledger's SQL tests there through the same Prisma code the app uses. Why: Prisma can't switch providers at runtime, and the ledger's raw SQL must be proven on the database it runs on (Postgres returns SUM and COUNT as bigint, now turned into plain numbers).
- **The schedule runs in the deployment repo's GitHub Actions**, calling `/jobs/pull` hourly and `/jobs/nightly` nightly with the job secret. Why: it needs no extra Fly machine, a call wakes the stopped app, and the dead-man's switch catches a schedule that stops.
- **Each hosted deployment is its own Shopify app**, separate from the local development app. Why: `shopify app dev` rewrites its app's URLs to the developer's tunnel while it runs, which would break a hosted install that shares the app.

## 2026-12-18: staff request form, part 1 (records and rules)

- **A request's handle is `req-{id}`, with a random id (16+ lowercase letters, digits or dashes) made on the phone before the first save** and reused by every retry. If a record with that handle already exists, the save writes nothing. Why: all writes are upserts by handle, and a retry must never overwrite a saved request or reopen one that was ordered or closed.
- **The form's writer can only upload one photo and add one open request** (`requestFormWriter`), and has no read method. Photos are JPEG, PNG or WebP up to 5 MB (checked by their first bytes, not only the label), saved as images in Shopify Files. Descriptions and contacts are cut to one line of 200 characters; quantity is 1 to 999, default 1; a link must be an http or https address. Why: Q1 and Q3 hold by construction, and a phone can't fill a record with a pasted page.
- **The nightly job closes unconfirmed requests** after `ZEI_OPS_REQUEST_CLOSE_DAYS` (default 45), writing only the status. It runs after the ledger check, one after the other so they don't share the API limit, and each runs even if the other fails. A record whose status isn't open, ordered or closed is skipped. The `customer_request` definition uses the description as its display name. Why: Q2; a broken ledger check shouldn't stop requests closing.

## 2026-12-18: free goods, alert and backups for the first deployment

- **Free goods are received at $0.** Units a distributor sent at no charge are received with a cost of $0: that is what was paid, and the invoice still adds up line by line. Freight is spread by line value, so a $0 lot takes none. A $0 receipt never changes the distributor's offer, which stays their price for paid units (imports already leave free lines uncosted). If one product has both paid and free units on the same invoice, its one lot takes the paid amount divided by all units. Why: margins stay true to what was paid, and the paper invoice reconciles.
- **The nightly check reports to a dead-man's-switch URL set in deployment config** (`ZEI_OPS_HEALTHCHECK_URL`, a Healthchecks.io-style check): success when it finds no mismatch, `/fail` with a summary when it does. The service alerts the owner on a fail or when no report arrives on schedule. Why: an alert sent only by the app can't report that the app never ran; one URL covers both cases with no email provider in the app. Unset means no report (development).
- **Backups for the first deployment:** database dumps to an S3-compatible bucket outside the app's host (Cloudflare R2 for the first store, 30 days), and the metaobject JSON export committed to a private git repo of the deployment's choosing. Both are set in deployment config. Why: a copy outside the host survives losing the host account; git shows which records changed each night.
- **The app is deployed before go-live, against a development store,** so scheduled jobs run unattended and the restore test runs on a real deployment before any live store depends on them.

## 2026-12-18: Open invoices are continued, not typed again

- **Receive stock lists open invoices first, each with a Continue button, and Open invoice sits below them for a new delivery only.** The Open invoice page also lists what's already open. Why: a person coming back to a delivery shouldn't type its details again, since a typo in the invoice number starts a second invoice for the same order, and nobody notices until much later.
- **A number that looks like one of the distributor's invoices already in the app must be confirmed before it opens.** "Looks like" means the same once spaces, dashes, "INV" and leading zeros are dropped (open or closed invoices), or one keystroke apart, a wrong, missing, extra or swapped character in numbers of 4+ characters (open invoices only, since consecutive invoices like last week's 1009334 and this week's 1009335 are one keystroke apart by nature). The page names the look-alikes with links, and Open invoice stays off until "It's a different invoice" is ticked; the server checks again. Why: the exact same number already reopens the same invoice (one receipt per invoice), so only near-misses could make a duplicate. It warns rather than refuses, because two real invoices can be one digit apart.
- **The open and closed lists also check each receipt's status in the app,** so they stay right on a store whose status field isn't filterable yet (reading at most 5 pages there; Update store setup on Home makes it filterable).

## 2026-12-18: Import invoice is hidden

- **The Import invoice page is taken out of the app's menu and the Home page, but its code stays.** The page still opens at `/app/import` for testing, and the core import rules (O1–O4) and their tests are unchanged. Why: since the Dec 16 receiving rework, receiving starts from an invoice opened by hand, so the page is no longer part of any daily flow. Its only remaining use, loading a distributor's invoice to record current costs, isn't needed yet. It comes back to the menu when a process needs it again (for example vendor-cost import or filling in missing costs).

## 2026-12-17: Store setup runs from the Home page

- **Home checks the store's setup on every visit and offers "Update store setup" when it is out of date.** The check is a dry run of the setup script (no writes); the button runs it for real, on allowlisted stores only. Why: the setup script existed but nothing in the app ran it, so a store set up before the Dec 16 receiving rework kept the old `receipt` definition (required `lines`, no `history`), and saving an invoice failed with "Field definition "history" does not exist; Invoice lines can't be blank". New builds that add or drop fields now reach a store with one click.

## 2026-12-17: Margins page (step 5a, part 4)

Details chosen while building the Margins page:

- **Days are the store's own calendar days** (its time zone from Shopify), and the range defaults to the last 30 days.
- **The page starts when the app first read sales,** and says so. Before go-live that is the first pull on that store.
- **No column for Shopify's own cost beside FIFO cost** (decided Dec 17; was left open "to decide before go-live"). The page points to Shopify's own profit report in Admin analytics for that comparison. Why: the side-by-side view isn't needed when Shopify's analytics already shows its own figure; and the Admin API keeps no cost on an order line, so the column would need a new `read_reports` scope (ShopifyQL) or a cost recorded at each sale from go-live. Cost per item already stays equal to the oldest lot (L6, unchanged), so the gap between Shopify's report and FIFO is small and explainable (a sale spanning two lots, or the moment before an update); a broken sync is caught by the weekly cost spot-checks in the first weeks after go-live (the nightly check compares quantities only).
- **"Read sales now" and "Run the stock check now" buttons** run the pull and the nightly check by hand, so the ledger can be tried on the dev store before a scheduler exists (step 5b). Both may write Cost per item, so they work only on allowlisted stores.
- **The page shows the top 300 products by revenue;** the totals always cover every product. Losses and units with no cost are listed by product. A warning shows when the stock check hasn't run in 36 hours.

## 2026-12-17: Adjust stock screen (step 5a, part 3)

Details chosen while building Adjust stock:

- **The compare-and-swap count is the available count, and a new count is turned into a change from the on-hand count.** Shopify compares `changeFromQuantity` against the quantity being changed (available), while a shelf count matches on-hand (units on open orders are still on the shelf). So the screen shows both and sends each where it belongs. One gap remains: fulfilling an open order lowers on-hand without changing available, so a recount saved in that moment would be off by those units. It is rare, and the nightly check doesn't hide it.
- **Shopify answering with errors cancels the entry; no answer leaves it pending.** A refused change changed nothing, so it is cancelled and shown as "Not saved". A change with no answer may have been made, so it is retried with the same request, never cancelled. Retry is refused after 23 hours, as for receiving counts.
- **Damaged and lost or stolen only remove units; only Recount adds.** A change can't take on-hand below 0.
- **Who saved a change and an optional note (up to 500 characters) are kept on its ledger entry,** and the page lists the latest 30 changes. The ledger already keeps the reason.
- **A failed stock change from Shopify now throws `StockChangeRefused`** in the adapter. Receiving treats it as before (the count stays unconfirmed for Retry).

## 2026-12-17: cost ledger database, sales pull and nightly check (step 5a, part 2)

Details chosen while connecting the ledger to the app:

- **The ledger's tables are plain SQL in `packages/ledger-postgres`,** run through the app's own database connection (Prisma raw queries), and tested against SQLite. One set of SQL works locally (SQLite) and hosted (Postgres), and the ledger code doesn't depend on Prisma.
- **Each product's ledger has a version number.** A write that finds the version changed since it read is retried (up to 5 times). Why: a webhook pull, a scheduled pull and a receiving save can run at the same moment on one product, and none of them may overwrite the other.
- **A sale's key is its order line plus its fulfillment line,** and only successful fulfillments count. A restocked return is applied only for returns and restocks; a cancellation changes nothing for units never shipped.
- **Webhooks carry no data; they start the pull.** The pull reads orders from the Admin API, so a missed or repeated webhook changes nothing. Topics: `orders/updated` (fulfillments and edits), `orders/cancelled`, `refunds/create`. The orders webhooks may need protected customer data access to be requested for the app in the Dev Dashboard.
- **The scheduled pull and nightly check are routes the app exposes** (`POST /jobs/pull`, `POST /jobs/nightly`), protected by a shared secret, so any scheduler can call them. Which scheduler, and how the alert reaches the owner, are left for step 5b.
- **The nightly check compares only products the ledger knows** until the go-live opening step, because before that most products have no lots and every product would be a mismatch.
- **Receiving re-costs the ledger after each save that can change a lot's cost** (a cost change, Close, a later edit, Reopen): sales already taken from that lot are re-costed and Cost per item follows (L6). It compares first, so it changes nothing when the costs already match. A failure there is logged and put right by the next save; the receiving save itself has already succeeded.
- **Cost per item is written only to allowlisted stores,** like every other write (B2).

## 2026-12-17: cost ledger rules (step 5a, part 1)

Details chosen while writing the FIFO ledger rules in core:

- **Units with no lot are held in an "unlotted" pool per product,** as the spec's "held with no cost" units. They count toward the product's units in the ledger (L1). They are the oldest stock, so sales take them first, costed at the oldest lot's cost and flagged as an estimate (no cost at all if the product has no lot). The pool can go below 0 when more is sold than the ledger holds, and the nightly check settles it. Before go-live's opening lots exist (for example on a dev store), a product's earlier stock shows up here.
- **An increase (a recount, a shelf count, an unexplained increase, a return the ledger can't match) refills lots newest first, up to what each received, and holds the rest unlotted.** Why: the spec says increases go into the newest lot, but L4 requires every lot to keep 0 ≤ left ≤ received. Refilling the most recently emptied lots is the closest rule that keeps L4.
- **A mistyped count fixed after some of its units sold** takes back what is still in that lot, and the rest FIFO from the other lots, because the units that sold were really other units.
- **Sales are counted when an order line is fulfilled,** which is when Shopify's on-hand count goes down (a POS sale is fulfilled at once). So the ledger matches on-hand (L1) without having to subtract open orders. Cancelling an unfulfilled line changes nothing.
- **Returns:** restocked units go back to the lots their sale took them from, the last taken first. A refund with no restock only takes back revenue. A return of a sale the ledger never saw (one from before the ledger started) goes back in as found units.
- **Every applied event is logged in the order it was applied,** and a rebuild replays that log, so the rebuild comes out the same (L5). An event key that is already in the log is never applied again (L3).
- **Margins:** revenue is what each order line brought in after its discounts, split over the lots its units came from. Cost is FIFO cost less restocked returns. Refunds take back revenue.

## 2026-12-17: Close and Reopen on the invoice page (rework PR e)

Details chosen while building Close and Reopen:

- **Close sits at the bottom of the invoice page,** under the list of products received. It shows the units, the product total and the invoice total as freight and the discount are typed. An empty freight box means $0.00. Close stays disabled while any count is unconfirmed, and the page says which counts to retry.
- **On a closed invoice, "Change freight or discount" is Close pressed again with new values.** It is allowed and logged with the values it replaced (C5), and it starts from the values used last time.
- **Reopen is labelled "Reopen (move back to open invoices)",** since a closed invoice can already be edited without it.
- **Left for the ledger build (step 5a):** re-costing ledger entries already taken from a lot when Close changes its unit cost, and the Cost per item update that L6 needs. (Done in 5a part 2.)

## 2026-12-17: Quick add and the tag picker (rework PR d)

Details chosen while building Quick add:

- **The product is created with `productSet`, upserted by a handle made from the title and the barcode,** instead of `productCreate`. Why: Shopify's search can take a moment to show a new product, so looking the barcode up again isn't enough on its own to stop a retry from making a second product. Reading by handle is immediate. A handle that another product (with a different barcode) already holds is refused, never overwritten. The product's handle is therefore `{title}-{barcode}`, which also shows in its web address.
- **The new product is tracked and stocked at the receiving location with quantity 0** in the same call, as Admin does. The count that follows is its first stock change (N1, R2).
- **Sales channels come from `ZEI_OPS_PUBLICATIONS`** (names or ids, comma-separated, e.g. "Online Store,Point of Sale"). If it is empty, the product is published nowhere and shows only in Admin. The app now asks for the `read_publications` and `write_publications` scopes, so the app has to be approved again on each store.
- **The tag picker loads every product tag once, when Quick add first opens.** It suggests tags that are the same apart from capitals or spaces, close in spelling, or contain what was typed. "Create tag" is a separate button, and its box first asks the receiver to check the close matches. On save, the server loads the tags again and checks every tag against them, so a tag that wasn't picked from the store's list or created on purpose is refused (N1).
- **Quick add opens from "No product has this code"** with the scanned barcode filled in, and the barcode can be edited.

## 2026-12-17: receiving screens, Open invoice and Receive product (rework PR c)

Details chosen while building the screens:

- **The cost on the panel skips $0.00.** It starts from this invoice's lot cost, then the distributor's offer, then Shopify's "Cost per item", and a $0.00 offer or Cost per item counts as no cost, so the field is left empty for the receiver to type. The panel says where the cost came from.
- **Search by name uses Shopify's own product picker,** the same one Import invoice uses, for labels that won't scan.
- **A product that Shopify doesn't track, or that isn't stocked at the receiving location, can't be counted.** The panel says what to fix in Admin. Receiving never turns tracking on by itself.
- **The invoice page refreshes every 10 seconds** while nobody is typing, so people receiving the same invoice see each other's counts.
- **The invoice page shows the history** (closes, reopens, cost changes and edits after close), newest first.
- **Open invoice checks for the invoice before uploading the first scan,** so opening an invoice that already exists never uploads a second copy.
- **Not built yet, left for the ledger build (step 5a):** step 4b ("Cost per item" when a product had no units left) and step 6 (the opening lot's first-delivery cost). Both depend on the ledger's lot balances and opening lots.

## 2026-12-17: a closed invoice is completed, not locked (C5 reworded)

- **Closing an invoice marks it completed; it does not lock it.** Counts, corrections, cost changes and freight or discount changes can still be saved on a closed invoice by anyone who can receive, without reopening it. Each one is recorded in the invoice's history with what changed, the old and new values, who and when. Why: Ismael never wanted a closed invoice locked; edits after close happen (a late box, a mistyped count, a wrong cost) and must stay possible, with an audit trail. Close and Reopen still never change stock by themselves. Approved by Ismael Dec 17.
- **After every edit to a closed invoice, freight and the invoice discount are spread over its lots again,** and the offers follow, so C6 keeps holding. Details chosen in the build: a count saved after close is logged with the product's units received on the invoice before and after; a cost change is logged as before (old and new cost); pressing Close again with other freight or discount is allowed and logged with the values it replaced; a product first counted after close gets a lot that starts closed.
- **Opening an invoice that is already closed opens it as it is,** instead of reopening it. Reopen stays as a separate, logged action for moving an invoice back to the open list when it wasn't really done.
- **Invariant test change:** the C5 test that expected counts and cost changes on a closed invoice to be refused is replaced by tests that save them, retry them and kill them at every write, and check each is logged once with old and new values. The Quick add test that expected a closed invoice to refuse it now expects it to work and be logged. C6 adds "after every later edit to a closed invoice".

## 2026-12-17: receiving rework, core rules and setup (rework PR b)

Details chosen while writing the simplified receiving rules; flagged for review.

- **C6 is worded "within half a cent per unit received"** instead of "within $0.01 per lot". Why: unit costs are kept in cents, so a lot of 100 units can be up to 50 cents off its exact share; the rule now says what rounding once per lot actually guarantees. The test is a property test over random invoices.
- **Close also updates each product's distributor offer to the closed unit cost** (freight and discount spread in), unless the offer has a newer price date (O2). Why: offers hold the landed unit cost, the same rule as invoice imports.
- **Every saved count creates or updates the distributor's offer for the product** with the lot's cost and the invoice date (step 5), so offers fill in from new receiving from day one. When a count creates a new offer, the lot is written once more so it links to that offer.
- **Reopen sets the lots back to open as well as the receipt,** following the lot status rule; costs and stock stay as they are.
- **Cost changes are logged on the receipt before the lot takes the new cost,** and a retry doesn't log the same change twice.
- **A count needs a cost on a product's first count on an invoice;** later counts may leave it out and keep the lot's cost.
- **Quick add's rules live in core now** (one product per barcode, no stock at creation, tags only from the store or by explicit Create tag, close spellings shown first). Creating the product in Shopify (`productCreate`) and loading the store's tags come with the Quick add screen PR.
- **Setup deletes the fields the data model has dropped** (listed per type in setup's definitions) and never any other field. On a store that already has receiving records, their values in those fields go with them.
- **The old invoice-first receive screens (Start receipt, the receipt page) are removed** in this PR; the open-invoices list stays. Open invoice and the receive page come back, simplified, in the next PR. `ZEI_OPS_NOT_ON_INVOICE_DECIDERS` is no longer read.

## 2026-12-16 (later): receiving simplified

- **The app replaces only the POS step of receiving; the store's paper flow stays.** Delivery stamps, first and second scans, ink check-offs, page sign-offs and settling short or over with the distributor stay manual. Why: asking staff to change their whole receiving routine at once was too much; this still gets lots tied to invoices and distributors.
- **The invoice-first design stays the long-term direction,** not the first release: reading the first scan into lines, scan to check off, Price OK, not-on-invoice holds, short/over statuses, completion report and received record PDF. Invoice import function B is dropped for now.
- **Open invoice** takes distributor, invoice number and invoice date (first scan optional, nothing pre-filled). **Receive product:** scan, type count and cost (pre-filled from this invoice's lot, then the distributor's offer, then Cost per item); stock goes up right away. One lot per product per invoice. A changed cost updates the lot and the offer (O2). The optional shelf count stays.
- **Close invoice** asks for freight and an optional invoice-level discount, spreads both over the lots by line value, and needs a confirmation that the paper was checked. Reopen is allowed and logged. Why: freight belongs in unit cost; most discounts are already in the per-line price.
- **Quick add** creates a new product from the receiving page (barcode from the scan, vendor from the invoice, title, retail price, cost, count, tags) with no stock, then receives it. **Tag picker** reuses existing store tags and creates a new one only on an explicit "Create tag". Why: receiving needs a way to add new products, without duplicate tags from misspellings.
- **AI reading leaves receiving;** it stays for importing distributor costs and back-filling missing costs from old invoices.
- **Invariants:** C1–C3 retired; C4, C5, C6 and N1 added; R3 drops `held`; R6 covers products created by Quick add. Receipt and lot fields simplified; unused fields are removed by setup in the rework.

## 2026-12-16

The fourth receiving PR (price check and counting) fills in these details:

- **The USB scanner types into one scan box at the top of the receipt.** A code that matches one line's product (barcode first, then SKU) opens that line's count panel with the cursor in "How many in this box", and Enter saves. A code on more than one line asks which line. A code on no line is looked up in the catalog and counted as not on the invoice (held). Each line also has a Count link for counting without the scanner. Why: the spec's flow, with a way through for a box whose label won't scan.
- **The shelf count is offered only in the panel for a line's first count,** next to Shopify's current on-hand. Why: R8 and the Dec 16 rule that a shelf count comes before the line's first count.
- **A mistyped count is fixed with a Fix link next to it:** the person types the right number for that box, and the app saves the difference as a correction. A higher number is refused with "scan the product and add a new count". Why: the spec's correction count, and raising a count is a new count.
- **Price OK and "Page says different" sit in each line's price cell;** a line whose price couldn't be read shows the typed-price field straight away. Why: the paper wins, and a count can't be saved on that line until its price is typed.
- **The receipt refreshes every 10 seconds while nobody is typing,** so everyone counting the same receipt sees the others' counts. Why: the spec's "the screen refreshes so everyone sees the others' counts".
- **Retry stops on a count still pending after 23 hours** and tells the person to check the product's stock history in Admin first. Why: Shopify recognizes a repeated idempotency key for 24 hours only, so a later retry could add the stock twice (R1). How such a count is resolved is still open (see Open).
- **The cost ledger's pending-then-confirm entries live in a `LedgerEntry` table in the app's database** from this PR on, one row per stock change, keyed like the change. Lot balances, sales and the nightly check come with the ledger build (build step 5a), which takes the table over. Why: L2 needs the entry written before Shopify changes stock, and Receive stock now changes stock.
- **A lot's counts are read from Shopify's search plus the ledger's keys.** Shopify's search can lag a write by a moment, so every count that changed stock is also found through its ledger entry (written before the change), invoice-line lots are read by handle, and the page sets a lot's received quantity again from its counts if they disagree once the lot has been quiet for 30 seconds. Why: R5 must hold even when two people count the same line at once.
- **`receipt` on `receiving_lot` and `receipt` and `lot` on `receiving_count` are now Admin-filterable;** setup turns this on for existing stores. Why: the app finds a receipt's lots and a lot's counts by these fields, and Admin users can filter by them too.
- **Stock changes go to the location named by `ZEI_OPS_LOCATION` (id or name), or the store's only active location if it isn't set;** with more than one location and no setting, counting is refused. **`ZEI_OPS_NOT_ON_INVOICE_DECIDERS`** lists the staff names, as Shopify gives them, who may receive a product that isn't on the invoice (C3). Why: the spec's "store location set in config" and "a person named in deployment config".
- **The stock change's reference is `gid://zei-ops/ReceivingCount/<count handle>`** (or `ReceivingLot/<lot handle>` for a shelf count). Why: R2 asks for every change to point at its count or lot, and Shopify recommends a URI in that form.
- **Each count and Price OK adds the offer and the lot to the variant's lists (step 5).** Cost per item (step 4b) and the opening lot's first-delivery cost (step 6) still come with the ledger build. Why: both need the ledger's lot balances, which don't exist yet; on the dev store there are no opening lots.

The third receiving PR (Start receipt) fills in these details:

- **Start receipt loads the reader's `.json` for now.** AI reading in the app server isn't built yet (it is still to do after the Dec 14 accuracy test); when it is, it feeds the same review. Why: one build step per PR, and the receipt only needs an `ExtractionResult`.
- **The receipt's `lines` json holds a version, the cost factor and the lines,** with each matched product kept as a variant reference. Why: counting needs the same freight and discount spread the import uses, and the receipt definition has no other place for it.
- **Line numbers are the order of the lines as read, from 1, and the page comes from where the reader found the line.** Read prices and line totals are kept in cents. Why: lot prices, Price OK and the completion report all work in cents, and the reader can return up to 4 decimals.
- **A matched line whose quantity couldn't be read needs the quantity typed from the page before the receipt starts;** a skipped line doesn't. Why: counts are checked against the invoiced quantity (C1), and the paper wins.
- **Starting an invoice that already has a receipt opens that receipt unchanged and uploads nothing.** Why: one receipt per invoice, and nothing counted against its lines may be replaced.
- **The first scan is optional at Start receipt** (a PDF up to 20 MB), and "received at the door by" starts filled with the signed-in name and the stamp date with today. Why: the field is optional in the spec, and a delivery can be started before the scan exists.
- **The app now uses online access tokens** (an offline token is still stored for webhooks and background work), so the signed-in staff member's name is known; a receipt can't be started without it. Admin API calls from the screens now run with that person's own permissions. Why: the staff name stands in for signatures and initials, and only an online token carries it.
- **The line review table is shared by Import invoice and Start receipt.** Why: the spec says receipt lines are reviewed the same way as the import (O5).

The second receiving PR (core rules and tests) fills in details the spec left open:

- **C2 reworded (Ismael): a lot for a product not on the invoice stays `not_on_invoice` at Finish,** whatever was received, and the completion report lists it under "not on the invoice". Short and over apply only to invoice lines. This changes the C2 invariant and its test. Why: it keeps the lot's own status saying why it is there, for the call to the distributor. Replaces the earlier Dec 16 entry that made it `over`. Its unit cost is the price the decider enters, with no freight spread in.
- **Ledger entries are written pending before the shelf-count change, not after it.** The "What one count does" table now has the ledger as step 2a and the shelf-count change as 2b. Why: L2 and the inventory rule say every app stock change saves its ledger entry as pending first; the old order put the shelf-count change ahead of its entry.
- **A count can't be saved on a line whose price couldn't be read** until someone types the price from the page. Why: stock goes up at each count, and R5 needs every receiving lot to have a cost.
- **A correction** is negative, points at a saved count (not a correction) on the same line, and together with that count's other corrections, pending ones included, never takes back more than the count added. Why: a lot can then never go below 0 (R5), and a pending correction can't be doubled by a second one.
- **A shelf count is entered only before the line's first count.** The on-hand count it replaces is read once and kept on the lot, so a retry uses the same number, and the change is made with the line's first stock change under the key `count-<lot handle>`. Why: R8; reading on-hand again on a retry would see the count's own stock.
- **At Finish, a shipped line nobody counted gets no lot** and is listed short in full in the completion report. A line finished without a confirmed price stays `open` and is listed under "prices not confirmed"; Finish doesn't refuse it. Why: lots are made only on first touch, and the spec doesn't make price confirmation a condition for Finish.
- **The core receiving code covers the count, Price OK, not-on-invoice and Mark page done sequences, and the Finish plan with its completion report.** Cost per item, the variant's offer and lot lists, the opening lot's first-delivery cost (steps 4b, 5 and 6) and ledger re-costing come with the screens and the ledger. Why: one build step per PR.

## 2026-12-15

The first receiving PR (spec and setup) writes the receiving design decided Dec 14 into `docs/architecture.md` and `docs/invariants.md`. The details below fill in what that design left to the build.

- **The Receive stock section of the architecture doc is rewritten** and is now the source of truth for receiving. R1 and R3 apply per count, R5 says a lot's received quantity equals the sum of its posted counts, R6 covers receipts and counts, and C1 to C3 are added. Why: the next PRs build from it.
- **Receiving records, field by field.** `receipt` holds the delivery stamp, the first scan, the invoice's read lines (json), pages done, status (open, finished), the received record PDF and a corrections log. `receiving_count` holds kind (count or correction), quantity, who and when, and status (pending, posted, held). `receiving_lot` gains receipt, line number, page, quantity invoiced, invoice price, confirmed price and who confirmed it. Why: these are the fields the Dec 14 design lists, in the shapes Shopify supports.
- **Handles are made from the invoice:** `receipt-{distributor}-{invoice number}`, `lot-{distributor}-{invoice number}-{line}` (or `-x{variant id}` for a product not on the invoice), and `rc-{id}` for a count, with the id made on screen before the first save. Why: starting the same invoice twice opens the same receipt, and every retry reuses the same handle and idempotency key.
- **Pending and posted move from the lot to each count.** A lot's status is now open, checked, short, over or not_on_invoice (opening lots are checked). Why: stock now changes at each count, not once per lot.
- **A lot is created the first time a count or Price OK touches its line,** with `quantity_received` 0, so a lot's `quantity_received` minimum drops from 1 to 0. Lines never touched get no lot. Why: lots are created on first touch, and a price can be confirmed before anything is counted.
- **Until its price is confirmed, a lot's unit cost comes from the price as read.** Confirming re-costs it, and the ledger re-costs any sales already made from it. Why: stock goes up at each count, so the lot needs a cost before someone gets to Price OK.
- **A product not on the invoice gets its own lot (status not_on_invoice), and its counts are saved as held:** no stock until a person named in deployment config receives it at a price they enter, which posts the held counts. Why: C3, and the count is kept for the call to the distributor.
- **Finish is refused while any count is still pending.** Why: a short or over decision needs every count's stock change confirmed.
- **The `offer`, `unit_cost_paid` and `quantity_left` lot fields are optional in Shopify.** The app still requires an offer and a cost on receiving lots. `quantity_left` is no longer used and is removed when the ledger is built. Why: Shopify can't require a field for only some entries, and opening lots have no offer.
- **The setup script now upgrades existing definitions:** it adds missing fields and updates a field's required flag and validations to match the spec. It never deletes a field or changes a field's type; a type difference stops it. Why: stores that ran an earlier setup already have the older definitions, and setup must bring them up to date without anyone editing them by hand.
- **The app asks for `write_files`** from this PR on, for the first scans and received record PDFs. A store accepts it the next time the app is opened.

Also decided Dec 15, from a discussion on how much checking the build needs:

- **Backups before go-live.** Point-in-time restore plus a nightly `pg_dump` stored with a different provider, a nightly JSON export of the app's metaobjects, a product and inventory snapshot just before the opening step, and one restore test before go-live. Why: the ledger's adjustment reasons and cost history exist only in Postgres, and a rebuild (L5) needs them; Shopify has no undo for metaobject entries; and go-live is the first bulk write of Cost per item, which only the snapshot can undo.
- **Go-live checks.** The opening step is rehearsed at the store's real catalog size on a development store; the nightly check alerts the owner on any mismatch or missed run; costs are spot-checked against paper invoices for the first weeks; and a PR that changes an invariant test says so in its first line. Why: hand testing covers each feature as it's built, but after go-live nothing tests continuously, and the nightly check compares quantities only.

## 2026-12-14

- **AI reading is the main invoice reader; the template reader is optional.** The recommended default model is Claude Haiku (`claude-haiku-5-5`), set in deployment config. When AI reading fails (no API key, an outage, an error), the Import invoice screen shows the error and offers Retry or entering the sheet by hand; it does not fall back to another reader. The template reader stays an optional local tool: for accuracy checks, and for a deployment that has written templates for its distributors and wants to load their `.json` output. It is still not deployed. Why: a deployment's accuracy test on hand-checked scans found Haiku as accurate as Sonnet (every line exact) at about 1/14 of the cost (about $0.002 an invoice), and more accurate than the template reader; and a new installer has no templates, so the template reader can't serve as everyone's fallback.
- **No `FallbackExtractor` for now.** Why: it adds complexity, and an automatic fallback to the template reader would mean deploying the Python reader (against Dec 10) and would only help distributors that have a template. To be revisited (see Open).
- **The AI reading accuracy test uses a Python `VisionModelExtractor` in the extractor service.** It plugs into the same `Extractor` contract, checks and scorer as the template reader, so both are scored the same way on a deployment's hand-checked invoices. The production AI reading still runs in the app server (decided Dec 8) and will be ported to TypeScript with the same prompt and output shape once the test picks a model. Why: the scorer, schema and checks already exist in Python, and the test only needs to measure the model.
- **Receiving starts from the invoice that arrived, and copies the paper check-off.** Staff scan items from the boxes to confirm each invoice line. A line is checked off once a person confirms the extracted price against the page and the physical count against the invoice. The price on the page and the physical count win over what was extracted, and a difference between count and invoiced quantity is recorded. Anyone with Products access in Admin can receive. Why: it is a digital version of how small stores check deliveries off on paper today.
- **Receiving is partial, box by box.** Whatever is in a box is received right away; stock goes up at each count, not when the line is checked off. Lines not yet found stay open on the receipt until a later box or day, and an open receipt is shared by everyone with receiving access. Why: deliveries are unpacked one box at a time, and a box often holds only some of the invoice's products.
- **A shortage is confirmed only when the receipt is finished.** Pressing Finish confirms every line still short (or over) and always produces a completion report: totals against the invoice, short and over lines, items not on the invoice, and prices corrected from the page. Why: the rest of a line is often in another box, and the report is what the distributor is called about.
- **Finishing produces a received record.** It replaces a scan of the checked-off paper invoice: viewable in the app (each count, who received it and when, who confirmed each price), correctable afterwards with the old value, new value, person and time kept, and exported as a PDF saved to Shopify Files with a Download PDF button. The PDF is named like the invoice's first scan with "_2" added (the suffix can be set in deployment config). Why: the record must stay easy to open outside the system while a store moves off paper. Needs `write_files`.
- **Receiving records:** one `receipt` per invoice received, one `receiving_lot` per invoice line, and one `receiving_count` per count, whose handle is the idempotency key for that count's stock change. R1, R3 and R5 will apply per count, and C1 to C3 are added, in the first receiving PR. Why: two people counting the same receipt never overwrite each other, and a retried save never adds stock twice.
- **A mistyped count is fixed on the receipt screen.** The person who spots it corrects the count; the app records a correcting entry with reason `correction` and lowers stock by that amount itself. R2 widens to allow it. Why: the fix stays on the receipt with who made it, instead of a separate edit in Shopify.
- **Receiving defaults:** anyone receiving can confirm a price; a confirmed price updates the distributor's offer, and an older invoice never overwrites a newer price; a product not on the invoice adds no stock until someone decides; the signed-in staff name and time stand in for signatures and initials; a line short but charged in full keeps the invoice price as its unit cost until the distributor's credit; "Mark page done" is a record only. "Price" in receiving means the cost price on the invoice.
- **The AI reading accuracy test comes before any receiving build step,** including for distributors that already have a working template. Why: receiving starts from the extracted invoice, so the reading has to be good first.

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

- Whether to add an automatic fallback reader (`FallbackExtractor`) when AI reading fails, and what it would fall back to. Set aside on Dec 14 to keep things simple.
- How a receiving count still pending after 24 hours is resolved (Shopify no longer recognizes its idempotency key), for example a person checks the stock history and marks it posted or cancelled. Retry refuses it for now (Dec 16).
