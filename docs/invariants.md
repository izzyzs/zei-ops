# Invariants

These must always hold. Each one gets at least one automated test before the feature it covers ships, and a failing invariant test blocks the build. Never loosen or skip one of these tests to make a build pass; change the invariant here first, with a `docs/decisions.md` entry.

**Stock and receiving**

With the receiving redesign (Dec 14), R1, R3 and R5 will be reworded to apply per count entry, and C1 to C3 will be added (a line is checked only when its price is confirmed and its counts equal the invoiced quantity; Finish confirms every line that differs as short or over and lists it in the completion report; a product not on the invoice never adds stock without a decision). They change in the first receiving PR, with their tests.

| ID | Invariant | Test |
| --- | --- | --- |
| R1 | Saving a receiving line changes on-hand by exactly `quantity_received`, once, however many times the save is retried | Save the same line 1, 2 and 5 times with injected failures between steps; on-hand delta is always equal to the quantity |
| R2 | The app's only inventory writes are `inventoryAdjustQuantities` from Receive stock (reason `received` with a positive delta, or a shelf-count correction tied to a receiving lot, reason `correction` or `shrinkage`, or a mistyped count fixed on the receipt screen, reason `correction`, added Dec 14) and from the Adjust stock screen (reason `damaged`, `shrinkage` or `correction`, tied to a ledger entry). It never changes stock any other way | Adapter call log across all test suites contains no other inventory mutation, and every change references a lot or an adjust entry |
| R8 | A shelf count changes on-hand by exactly `shelf_count − on_hand_before`, once, however many times the save is retried, and only when a count was entered | Save a line with a shelf count 1, 2 and 5 times with injected failures; the correction delta is applied once |
| R3 | A receiving lot with status `posted` has exactly one matching inventory adjustment that references it. A `pending` lot has none or one, and retrying resolves it to `posted` | Kill the save after each step; after retry, check lot status against adjustments |
| R4 | Every receiving lot's `offer` belongs to the same variant and distributor as the lot | Property test on generated receipts |
| R5 | A lot's `unit_cost_paid` is empty only on an opening lot with `cost_basis` pending. (What is left of each lot is covered by L4) | Schema check on every lot write |
| R6 | Only the Receive stock flow and the one-time opening step create lots. Import, setup and order code never do | Call log in import, setup and order test suites contains no lot create |
| R7 | The opening step makes no inventory change, creates at most one opening lot per variant with `quantity_received` equal to on-hand at the snapshot, and a re-run creates nothing new | Run it twice on test products; the adapter call log has no inventory mutation and the lot count is unchanged |

**Offers and import**

| ID | Invariant | Test |
| --- | --- | --- |
| O1 | At most one offer per distributor + vendor item ID (or per distributor + variant when there's no vendor item ID) | Import the same item from two invoices; one offer exists |
| O2 | An older price never overwrites a newer one: an offer's `price_date` never goes backwards | Import a newer invoice, then an older one; cost and date stay at the newer |
| O3 | Importing never changes inventory and never creates lots | Call log for an import run contains only offer, distributor and metafield writes |
| O4 | Importing the same invoice twice changes nothing the second time | Second run reports 0 changes; record versions unchanged |
| O5 | Nothing is written to Shopify from an invoice whose line totals don't match the invoice total (within $0.01), or from any line below the confidence threshold, unmatched, or with a new distributor, until a person confirms it | Feed invoices that break each rule; adapter call log is empty until a confirmation is given |
| O6 | Money amounts are USD and never negative. Unit cost is per single sellable unit, and packs × pack size = units | Property tests on conversion and on every money field write |

**Extraction**

| ID | Invariant | Test |
| --- | --- | --- |
| E1 | Every extractor returns output that validates against the `ExtractionResult` JSON Schema, including on unreadable input (empty lines plus an error, never a crash or a different shape) | One contract test suite run against every implementation, including corrupt and blank files |
| E2 | Every result names the extractor and version that produced it, with its cost | Same contract suite |
| E3 | `checks` are computed by shared code, not by each extractor, so the total check means the same thing for every implementation | Contract suite feeds one fixed result through every extractor's post-processing |

**Ordering**

| ID | Invariant | Test |
| --- | --- | --- |
| P1 | MOQ never changes suggested quantities; it only sets flags | Suggestions are identical with MOQ values set and with them removed |
| P2 | Suggested quantity is ≥ 0 and a whole multiple of pack size | Property test |
| P3 | With a budget set, the approved total is ≤ the budget. Needed quantities are never changed by the budget | Property test over random budgets |
| P4 | Build order writes only `order_plan` and `order_plan_line` records. No stock, offers or lots | Call log |

**Cost ledger**

| ID | Invariant | Test |
| --- | --- | --- |
| L1 | After the nightly check, every product's Shopify on-hand count equals the total left across its lots in the ledger, and every difference found was booked as an entry | Simulate missed webhooks and counts edited directly in Admin; after the check, totals match and each difference is an unexplained entry |
| L2 | The ledger never changes Shopify inventory. Only Receive stock and Adjust stock change stock, and each saves its ledger entry as pending before the Shopify change, with the same key | Call log: ledger, pull and check code make no inventory mutation; every app inventory change has a pending entry with the same key written first |
| L3 | Each order line, refund line and adjustment is applied to the ledger once, however many times it arrives (webhook, pull or retry) | Feed the same order and refund through webhook and pull 1, 2 and 5 times; the entries are the same |
| L4 | Sales take units from the oldest lot with units left, a sale that spans lots gets one entry per lot, and every lot keeps 0 ≤ left ≤ received | Property test on random sequences of lots, sales, returns and adjustments |
| L5 | Rebuilding the ledger from go-live, from Shopify's lots, orders and refunds plus the recorded adjustments, gives the same balances and entries | Build a ledger, rebuild it from scratch, compare |
| L6 | Shopify's "Cost per item" equals the unit cost of the oldest lot with units left, and the app writes it only when that changes | After each test sequence, compare Cost per item with the ledger; the call log has a cost write only where a lot ran out or an empty product was received |

**Customer requests**

| ID | Invariant | Test |
| --- | --- | --- |
| Q1 | The request form writes only `customer_request` records and the photo file attached to one. It never changes stock, products, offers or lots | Call log in the request form's test suite contains no other mutation |
| Q2 | A request with only a description (no product, barcode, photo or link) never adds to a suggested quantity or a not-in-catalog count, and is set to `closed` the configured number of days after `requested_at` | Build order output is the same with and without unconfirmed requests; run the nightly close one day before and on the configured day |
| Q3 | The request form's pages and responses never return a saved request or a customer contact | Every response in the request form's test suite is checked for saved request data |

**Boundaries and safety**

| ID | Invariant | Test |
| --- | --- | --- |
| B1 | `packages/core` imports nothing from adapters or apps | Dependency lint rule in CI |
| B2 | Tests and CI never talk to a live store; the adapter refuses any store domain not on an allowlist that only the deployment config sets | Adapter test with a non-allowlisted domain fails closed |
| B3 | No store-specific names, IDs, invoices or costs in this repo | CI grep against a denylist that each deployment repo supplies |
| B4 | No secrets in git | Secret scanner in CI and as a pre-commit hook |

