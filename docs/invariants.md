# Invariants

These must always hold. Each one gets at least one automated test before the feature it covers ships, and a failing invariant test blocks the build. Never loosen or skip one of these tests to make a build pass; change the invariant here first, with a `docs/decisions.md` entry.

**Stock and receiving**

| ID | Invariant | Test |
| --- | --- | --- |
| R1 | Saving a receiving line changes on-hand by exactly `quantity_received`, once, however many times the save is retried | Save the same line 1, 2 and 5 times with injected failures between steps; on-hand delta is always equal to the quantity |
| R2 | The app's only inventory writes are `inventoryAdjustQuantities` with reason `received` and a positive delta, and a shelf-count correction tied to a receiving lot (reason `correction` or `shrinkage`). It never decreases stock any other way | Adapter call log across all test suites contains no other inventory mutation, and every delta ≤ 0 is a shelf-count correction referencing a lot |
| R8 | A shelf count changes on-hand by exactly `shelf_count − on_hand_before`, once, however many times the save is retried, and only when a count was entered | Save a line with a shelf count 1, 2 and 5 times with injected failures; the correction delta is applied once |
| R3 | A receiving lot with status `posted` has exactly one matching inventory adjustment that references it. A `pending` lot has none or one, and retrying resolves it to `posted` | Kill the save after each step; after retry, check lot status against adjustments |
| R4 | Every receiving lot's `offer` belongs to the same variant and distributor as the lot | Property test on generated receipts |
| R5 | `0 ≤ quantity_left ≤ quantity_received`, and a lot's `unit_cost_paid` is empty only on an opening lot with `cost_basis` pending. In phase 1 they are equal | Schema check on every lot write |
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

**Customer requests**

| ID | Invariant | Test |
| --- | --- | --- |
| Q1 | The request form writes only `customer_request` records. It never changes stock, products, offers or lots | Call log in the request form's test suite contains no other mutation |

**Boundaries and safety**

| ID | Invariant | Test |
| --- | --- | --- |
| B1 | `packages/core` imports nothing from adapters or apps | Dependency lint rule in CI |
| B2 | Tests and CI never talk to a live store; the adapter refuses any store domain not on an allowlist that only the deployment config sets | Adapter test with a non-allowlisted domain fails closed |
| B3 | No store-specific names, IDs, invoices or costs in this repo | CI grep against a denylist that each deployment repo supplies |
| B4 | No secrets in git | Secret scanner in CI and as a pre-commit hook |

