/**
 * The one-time opening step at go-live (architecture.md, "Opening lots, once,
 * at go-live"; invariant R7). From a snapshot of every product's on-hand
 * count and cost, and what past invoices say was delivered, it plans each
 * product's opening stock in layers (decided Dec 26): one lot per past
 * delivery, newest first, until the units on hand are covered. Units no
 * delivery explains go in one older lot. A product's opening lots add up to
 * its on-hand count. It never plans an inventory change: that stock is
 * already counted. A product already opened gets nothing new on a re-run.
 */

import { OPENING_STOCK_DISTRIBUTOR } from "./distributors";
import type { LedgerEvent, LotBalance } from "./ledger";
import { recordEvent, type LedgerRepository } from "./ledgerBook";
import { fromMicros, toMicros } from "./money";
import { pastInvoiceKey, type PastDelivery } from "./pastDeliveries";
import type { CostBasis, ReceivingLot } from "./types";

export const OPENING_RECEIVED_BY = "Opening stock";

/** The lot for units no past delivery explains: all of them when the product has no deliveries on record. */
export const openingLotHandle = (itemId: string) => `opening-${itemId}`;

/** The lot for what is left of one past delivery. Slugs never hold a double dash, so two deliveries can't share a handle. */
export const openingLayerHandle = (d: Pick<PastDelivery, "itemId" | "distributorHandle" | "invoiceNumber">) =>
  `${openingLotHandle(d.itemId)}-${d.distributorHandle}--${pastInvoiceKey(d.invoiceNumber)}`;

/** The distributor and invoice a delivery's lot handle names, or null for any other lot. The invoice number comes back as its slug. */
const handleDelivery = (itemId: string, handle: string): Pick<PastDelivery, "distributorHandle" | "invoiceNumber"> | null => {
  const base = `${openingLotHandle(itemId)}-`;
  const cut = handle.lastIndexOf("--");
  return handle.startsWith(base) && cut > base.length ? { distributorHandle: handle.slice(base.length, cut), invoiceNumber: handle.slice(cut + 2) } : null;
};

/** The product an opening lot is for, or null when the handle isn't an opening lot's. */
export const openingItemId = (handle: string): string | null => /^opening-(\d+)(?:-|$)/.exec(handle)?.[1] ?? null;

/** One product in the go-live snapshot. */
export interface OpeningSnapshotRow {
  itemId: string;
  /** On-hand at the store's location; null when the product doesn't track stock there. */
  onHand: number | null;
  /** Shopify's "Cost per item", as decimal text, if set. */
  shopifyCost?: string | null;
  /** The newest supplier offer's unit cost, if any. */
  newestOfferCost?: string | null;
  /** What past invoices say was delivered of this product, in any order. */
  deliveries?: PastDelivery[];
}

export interface OpeningPlanItem {
  lot: ReceivingLot;
  event: Extract<LedgerEvent, { kind: "opening" }>;
  /** True when the cost is an estimate (an offer's or an older invoice's) or still unknown (pending). */
  estimated: boolean;
  /** A lot the ledger already has and the store refused earlier: only the store's entry is written. */
  rewrite?: true;
}

/** What the ledger holds just before the snapshot. */
export interface OpeningLedger {
  /** The opening lots of each product already opened. */
  opened: ReadonlyMap<string, OpenedLot[]>;
  /** Units left in received lots of products not opened, already accounted for. */
  received: ReadonlyMap<string, number>;
}
export type OpenedLot = Pick<LotBalance, "lotHandle" | "received" | "unitCost" | "costBasis" | "dateReceived">;

/** An opening lot already written to the store (a re-run, or a run that stopped part way). */
export interface ExistingOpeningLot {
  quantityReceived: number;
  unitCost: string | null;
  costBasis: CostBasis;
  /** Go-live's date when missing. */
  dateReceived?: string;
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
    /** Lots of opened products the store refused in an earlier run, written again. */
    rewritten: number;
    alreadyOpened: number;
    units: number;
    /** The lots for units no delivery explains, by where their cost comes from. */
    byCostBasis: Record<"shopify_cost" | "offer" | "pending", number>;
    /** Lots from past deliveries: how many, their units, and the products that have any. */
    layers: { lots: number; units: number; products: number };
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

interface Layer {
  handle: string;
  quantity: number;
  cost: string | null;
  basis: CostBasis;
  date: string;
  delivery?: Pick<PastDelivery, "distributorHandle" | "invoiceNumber">;
}

const dayBefore = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * Lots for `units` of one product, newest first. The oldest units sell
 * first, so what is on hand came from the latest deliveries. Whatever they
 * don't cover is older: it goes in one lot dated the day before the oldest
 * delivery used, at that delivery's cost as an estimate. With no deliveries
 * on record it is all one lot at the go-live date, costed as in
 * `openingCost`. `written` holds the product's lots already in the store:
 * their deliveries are used up, and they are never changed.
 */
function layersFor(row: OpeningSnapshotRow, units: number, goLiveDate: string, written: ReadonlyMap<string, ExistingOpeningLot>): Layer[] {
  const out: Layer[] = [];
  let left = units;
  const newestFirst = (row.deliveries ?? [])
    .filter((d) => d.units > 0 && d.invoiceDate <= goLiveDate && !written.has(openingLayerHandle(d)))
    .sort((a, b) => b.invoiceDate.localeCompare(a.invoiceDate) || openingLayerHandle(a).localeCompare(openingLayerHandle(b)));
  for (const d of newestFirst) {
    if (left <= 0) break;
    const quantity = Math.min(left, d.units);
    out.push({ handle: openingLayerHandle(d), quantity, cost: d.unitCost, basis: "invoice", date: d.invoiceDate, delivery: d });
    left -= quantity;
  }
  if (left > 0) {
    const base = openingLotHandle(row.itemId);
    if (written.has(base)) return out;
    const used = [...out, ...[...written.values()].filter((l) => l.costBasis === "invoice").map((l) => ({ cost: l.unitCost, date: l.dateReceived ?? goLiveDate }))].sort((a, b) => a.date.localeCompare(b.date));
    // Free goods say nothing about what older units cost.
    const known = usableCost(used.find((l) => usableCost(l.cost))?.cost);
    const { cost, basis } = known ? { cost: known, basis: "offer" as const } : openingCost(row);
    out.push({ handle: base, quantity: left, cost, basis, date: used[0] ? dayBefore(used[0].date) : goLiveDate });
  }
  return out;
}

function planItem(itemId: string, { handle, quantity, cost, basis, date, delivery }: Layer, at: string): OpeningPlanItem {
  const lot: ReceivingLot = {
    handle,
    itemId,
    distributorHandle: delivery?.distributorHandle ?? OPENING_STOCK_DISTRIBUTOR,
    quantityReceived: quantity,
    ...(cost ? { unitCostPaid: { amount: cost, currencyCode: "USD" } } : {}),
    dateReceived: date,
    ...(delivery ? { invoiceNumber: delivery.invoiceNumber } : {}),
    receivedBy: OPENING_RECEIVED_BY,
    status: "closed",
    source: "opening",
    costBasis: basis,
  };
  const event = { kind: "opening" as const, key: handle, itemId, lotHandle: handle, quantity, unitCost: cost, costBasis: basis, dateReceived: date, at };
  return { lot, event, estimated: basis !== "invoice" && basis !== "shopify_cost" };
}

/**
 * Plans the opening step. `existing` holds the opening lots already written,
 * by handle: they are not planned again and only get a resume event (R7).
 * `ledger` says what the ledger holds. A product it has opened gets nothing
 * new; a lot of it that is missing from the store is written again as the
 * ledger has it. Units in received lots are already accounted for, so opening
 * lots cover only the rest. A product with some lots written and no balance
 * gets its missing units planned. A product
 * listed twice with the same values is planned once; listed twice
 * with different values, the snapshot is refused.
 */
export function planOpening(
  rows: OpeningSnapshotRow[],
  goLiveDate: string,
  at: string,
  existing: ReadonlyMap<string, ExistingOpeningLot> = new Map(),
  ledger: OpeningLedger = { opened: new Map(), received: new Map() },
): OpeningPlan {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(goLiveDate)) throw new Error(`Go-live date must be YYYY-MM-DD: ${goLiveDate}`);
  const summary: OpeningPlan["summary"] = {
    products: 0,
    withStock: 0,
    lotsPlanned: 0,
    rewritten: 0,
    alreadyOpened: 0,
    units: 0,
    byCostBasis: { shopify_cost: 0, offer: 0, pending: 0 },
    layers: { lots: 0, units: 0, products: 0 },
    skippedNoStock: 0,
    skippedUntracked: 0,
  };
  const items: OpeningPlanItem[] = [];
  const resumeEvents: OpeningPlan["resumeEvents"] = [];
  const seen = new Map<string, string>();
  const writtenByItem = new Map<string, [string, ExistingOpeningLot][]>();
  for (const entry of existing) {
    const itemId = openingItemId(entry[0]);
    if (itemId) writtenByItem.set(itemId, [...(writtenByItem.get(itemId) ?? []), entry]);
  }
  for (const row of rows) {
    const sig = JSON.stringify([row.onHand, row.shopifyCost ?? null, row.newestOfferCost ?? null]);
    const before = seen.get(row.itemId);
    if (before !== undefined) {
      if (before !== sig) throw new Error(`Product ${row.itemId} is in the snapshot twice with different values`);
      continue;
    }
    seen.set(row.itemId, sig);
    summary.products++;
    const opened = ledger.opened.get(row.itemId);
    for (const l of opened ?? []) {
      if (existing.has(l.lotHandle)) continue;
      // The invoice may have been imported again under another number since; the handle still says where the lot came from.
      const delivery = row.deliveries?.find((d) => openingLayerHandle(d) === l.lotHandle) ?? handleDelivery(row.itemId, l.lotHandle) ?? undefined;
      items.push({ ...planItem(row.itemId, { handle: l.lotHandle, quantity: l.received, cost: l.unitCost, basis: l.costBasis, date: l.dateReceived, delivery }, at), rewrite: true });
      summary.rewritten++;
    }
    if (row.onHand === null) {
      summary.skippedUntracked++;
      continue;
    }
    if (!Number.isInteger(row.onHand) || row.onHand <= 0) {
      summary.skippedNoStock++;
      continue;
    }
    summary.withStock++;
    const written = writtenByItem.get(row.itemId) ?? [];
    for (const [handle, lot] of written) {
      resumeEvents.push({
        kind: "opening",
        key: handle,
        itemId: row.itemId,
        lotHandle: handle,
        quantity: lot.quantityReceived,
        unitCost: lot.unitCost,
        costBasis: lot.costBasis,
        dateReceived: lot.dateReceived ?? goLiveDate,
        at,
      });
    }
    const missing = row.onHand - (ledger.received.get(row.itemId) ?? 0) - written.reduce((n, [, l]) => n + l.quantityReceived, 0);
    if (opened || missing <= 0) {
      summary.alreadyOpened++;
      continue;
    }
    let layered = false;
    for (const layer of layersFor(row, missing, goLiveDate, new Map(written))) {
      const { quantity, basis, delivery } = layer;
      items.push(planItem(row.itemId, layer, at));
      summary.lotsPlanned++;
      summary.units += quantity;
      if (delivery) {
        summary.layers.lots++;
        summary.layers.units += quantity;
        layered = true;
      } else {
        summary.byCostBasis[basis as keyof typeof summary.byCostBasis]++;
      }
    }
    if (layered) summary.layers.products++;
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
