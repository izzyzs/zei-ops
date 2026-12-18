/**
 * The one-time opening step at go-live (architecture.md, "Opening lots, once,
 * at go-live"; invariant R7). From a snapshot of every product's on-hand
 * count and cost, it plans one opening lot per product with stock, and the
 * ledger's opening event for it. It never plans an inventory change: that
 * stock is already counted. Planning against lots that already exist plans
 * nothing for them, so a re-run creates nothing new.
 */

import type { LedgerEvent } from "./ledger";
import { toMicros } from "./money";
import type { CostBasis, ReceivingLot } from "./types";

/** The reserved distributor of opening lots. */
export const OPENING_DISTRIBUTOR = "unknown-opening-stock";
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

export interface OpeningPlan {
  items: OpeningPlanItem[];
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
  return toMicros(t) > 0n ? Number(t).toFixed(2) : null;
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
 * Plans the opening step. `existing` holds the handles of opening lots already
 * written (a re-run, or a run that stopped part way): those products get
 * nothing new. A product appearing twice in the snapshot is planned once.
 */
export function planOpening(rows: OpeningSnapshotRow[], goLiveDate: string, at: string, existing: ReadonlySet<string> = new Set()): OpeningPlan {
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
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.itemId)) continue;
    seen.add(row.itemId);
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
    if (existing.has(handle)) {
      summary.alreadyOpened++;
      continue;
    }
    const { cost, basis } = openingCost(row);
    const lot: ReceivingLot = {
      handle,
      itemId: row.itemId,
      distributorHandle: OPENING_DISTRIBUTOR,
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
  return { items, summary };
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
