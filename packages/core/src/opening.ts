/**
 * The one-time opening step at go-live (architecture.md, "Opening lots, once,
 * at go-live"; invariant R7). From a snapshot of every product's on-hand
 * count and cost, it plans one opening lot per product with stock, and the
 * ledger's opening event for it. It never plans an inventory change: that
 * stock is already counted. Planning against lots that already exist plans
 * nothing for them, so a re-run creates nothing new.
 */

import { OPENING_STOCK_DISTRIBUTOR } from "./distributors";
import type { LedgerEvent } from "./ledger";
import { recordEvent, type LedgerRepository } from "./ledgerBook";
import { fromMicros, toMicros } from "./money";
import type { CostBasis, ReceivingLot } from "./types";

export const OPENING_RECEIVED_BY = "Opening stock";

export const openingLotHandle = (itemId: string) => `opening-${itemId}`;

/** One product in the go-live snapshot. */
export interface OpeningSnapshotRow {
  itemId: string;
  /** On-hand at the store's location; null when the product doesn't track stock there. */
  onHand: number | null;
  /** Shopify's "Cost per item", as decimal text, if set. */
  shopifyCost?: string | null;
  /** The newest supplier offer's unit cost, if any. */
  newestOfferCost?: string | null;
}

export interface OpeningPlanItem {
  lot: ReceivingLot;
  event: Extract<LedgerEvent, { kind: "opening" }>;
  /** True when the cost is an estimate (offer) or still unknown (pending). */
  estimated: boolean;
}

/** An opening lot already written to the store (a re-run, or a run that stopped part way). */
export interface ExistingOpeningLot {
  quantityReceived: number;
  unitCost: string | null;
  costBasis: CostBasis;
}

export interface OpeningPlan {
  items: OpeningPlanItem[];
  /**
   * Ledger events for opening lots already written: recording them again is
   * a no-op if the ledger has them (L3), and starts the balance if a run
   * stopped between writing the lot and recording its event.
   */
  resumeEvents: Extract<LedgerEvent, { kind: "opening" }>[];
  summary: {
    products: number;
    withStock: number;
    lotsPlanned: number;
    alreadyOpened: number;
    units: number;
    byCostBasis: Record<"shopify_cost" | "offer" | "pending", number>;
    skippedNoStock: number;
    skippedUntracked: number;
  };
}

const usableCost = (c: string | null | undefined): string | null => {
  if (c === null || c === undefined) return null;
  const t = c.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const cents = fromMicros(toMicros(t), 2); // rounded to the cent, exactly
  return toMicros(cents) > 0n ? cents : null;
};

/** The opening lot's cost: Shopify's cost, else the newest offer (estimate), else pending. */
export function openingCost(row: Pick<OpeningSnapshotRow, "shopifyCost" | "newestOfferCost">): { cost: string | null; basis: Extract<CostBasis, "shopify_cost" | "offer" | "pending"> } {
  const shopify = usableCost(row.shopifyCost);
  if (shopify) return { cost: shopify, basis: "shopify_cost" };
  const offer = usableCost(row.newestOfferCost);
  if (offer) return { cost: offer, basis: "offer" };
  return { cost: null, basis: "pending" };
}

/**
 * Plans the opening step. `existing` holds the opening lots already written,
 * by handle: those products get no new lot, only a resume event (R7). A
 * product listed twice with the same values is planned once; listed twice
 * with different values, the snapshot is refused.
 */
export function planOpening(
  rows: OpeningSnapshotRow[],
  goLiveDate: string,
  at: string,
  existing: ReadonlyMap<string, ExistingOpeningLot> = new Map(),
): OpeningPlan {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(goLiveDate)) throw new Error(`Go-live date must be YYYY-MM-DD: ${goLiveDate}`);
  const summary: OpeningPlan["summary"] = {
    products: 0,
    withStock: 0,
    lotsPlanned: 0,
    alreadyOpened: 0,
    units: 0,
    byCostBasis: { shopify_cost: 0, offer: 0, pending: 0 },
    skippedNoStock: 0,
    skippedUntracked: 0,
  };
  const items: OpeningPlanItem[] = [];
  const resumeEvents: OpeningPlan["resumeEvents"] = [];
  const seen = new Map<string, string>();
  for (const row of rows) {
    const sig = JSON.stringify([row.onHand, row.shopifyCost ?? null, row.newestOfferCost ?? null]);
    const before = seen.get(row.itemId);
    if (before !== undefined) {
      if (before !== sig) throw new Error(`Product ${row.itemId} is in the snapshot twice with different values`);
      continue;
    }
    seen.set(row.itemId, sig);
    summary.products++;
    if (row.onHand === null) {
      summary.skippedUntracked++;
      continue;
    }
    if (!Number.isInteger(row.onHand) || row.onHand <= 0) {
      summary.skippedNoStock++;
      continue;
    }
    summary.withStock++;
    const handle = openingLotHandle(row.itemId);
    const written = existing.get(handle);
    if (written) {
      summary.alreadyOpened++;
      resumeEvents.push({
        kind: "opening",
        key: handle,
        itemId: row.itemId,
        lotHandle: handle,
        quantity: written.quantityReceived,
        unitCost: written.unitCost,
        costBasis: written.costBasis,
        dateReceived: goLiveDate,
        at,
      });
      continue;
    }
    const { cost, basis } = openingCost(row);
    const lot: ReceivingLot = {
      handle,
      itemId: row.itemId,
      distributorHandle: OPENING_STOCK_DISTRIBUTOR,
      quantityReceived: row.onHand,
      ...(cost ? { unitCostPaid: { amount: cost, currencyCode: "USD" } } : {}),
      dateReceived: goLiveDate,
      receivedBy: OPENING_RECEIVED_BY,
      status: "closed",
      source: "opening",
      costBasis: basis,
    };
    items.push({
      lot,
      event: { kind: "opening", key: handle, itemId: row.itemId, lotHandle: handle, quantity: row.onHand, unitCost: cost, costBasis: basis, dateReceived: goLiveDate, at },
      estimated: basis !== "shopify_cost",
    });
    summary.lotsPlanned++;
    summary.units += row.onHand;
    summary.byCostBasis[basis]++;
  }
  return { items, resumeEvents, summary };
}

/**
 * A pending opening lot (no cost at go-live, no offer) takes the cost of the
 * product's first delivery after go-live, flagged `first_delivery` (decided
 * Dec 8). Returns the recost event to record after a receive event, or null
 * when there is nothing to fill. Its key is fixed per opening lot, so it
 * applies once however often it is offered (L3).
 */
export function firstDeliveryRecost(
  ledger: { lots: { lotHandle: string; opening: boolean; unitCost: string | null }[] } | null,
  receive: LedgerEvent,
): Extract<LedgerEvent, { kind: "recost" }> | null {
  if (!ledger || receive.kind !== "receive" || receive.quantity <= 0 || receive.unitCost === null) return null;
  const pending = ledger.lots.find((l) => l.opening && l.unitCost === null);
  if (!pending) return null;
  return {
    kind: "recost",
    key: `first-delivery-${pending.lotHandle}`,
    itemId: receive.itemId,
    lotHandle: pending.lotHandle,
    unitCost: receive.unitCost,
    costBasis: "first_delivery",
    at: receive.at,
  };
}

/**
 * After a receive event is recorded: fills the product's pending opening lot
 * with that delivery's cost. The lot in the store is written first (writeLot
 * must be safe to repeat), then the recost is recorded once (L3). If writeLot
 * fails, the ledger still shows the lot pending and the next delivery tries
 * again. Returns the recost recorded, or null.
 */
export async function fillPendingOpening(
  repo: LedgerRepository,
  receive: LedgerEvent,
  writeLot: (lotHandle: string, unitCost: string) => Promise<void>,
): Promise<Extract<LedgerEvent, { kind: "recost" }> | null> {
  const fill = firstDeliveryRecost(await repo.load(receive.itemId), receive);
  if (!fill) return null;
  await writeLot(fill.lotHandle, fill.unitCost);
  await recordEvent(repo, fill);
  return fill;
}
