/**
 * Receive stock rules (docs/architecture.md, "Receive stock screen";
 * simplified Dec 16: receiving keeps the paper flow).
 *
 * The pure rules: prices, what a lot has received (R5), corrections, shelf
 * counts (R8), which inventory changes receiving may make (R2), and the
 * Close and Reopen plans with the freight spread (C5, C6). A closed invoice
 * is completed, not locked: edits to it are saved and logged (C5, Dec 17). The save
 * sequences that use them are in receivingSave.ts.
 */

import { fromMicros, toMicros } from "./money";
import type { AdjustReason, InventoryChange } from "./ports";
import type { Money, Receipt, ReceivingCount, ReceivingLot } from "./types";

const MONEY = /^\d+\.\d{2}$/;

export class ReceivingError extends Error {
  override name = "ReceivingError";
}

/** A price as a person gave it, checked: USD, two decimals, never negative (O6). */
export function checkPrice(price: string): string {
  const p = price.trim();
  if (!MONEY.test(p)) throw new ReceivingError(`Price must look like 12.50: ${price}`);
  return p;
}

export const usd = (amount: string): Money => ({ amount, currencyCode: "USD" });

const sameMoney = (a: Money | undefined, b: string) => !!a && toMicros(a.amount) === toMicros(b);

/** R5: a lot has received the sum of its posted counts, corrections included. */
export function quantityReceived(counts: ReceivingCount[]): number {
  return counts.filter((c) => c.status === "posted").reduce((sum, c) => sum + c.quantity, 0);
}

/**
 * A correction fixes one mistyped count: it is negative, points at a count
 * (not a correction) of the same product on the same invoice, and with the
 * other corrections of that count never takes back more than the count
 * added. So a lot never goes below 0 (R5).
 */
export function checkCorrection(correction: ReceivingCount, lotCounts: ReceivingCount[]): void {
  if (correction.kind !== "correction") return;
  if (!Number.isInteger(correction.quantity) || correction.quantity >= 0) {
    throw new ReceivingError("A correction lowers a count, so its quantity is negative.");
  }
  const target = lotCounts.find((c) => c.handle === correction.corrects);
  if (!target || target.kind !== "count" || target.lotHandle !== correction.lotHandle) {
    throw new ReceivingError("A correction must point at a count of the same product on this invoice.");
  }
  if (target.status !== "posted") {
    throw new ReceivingError("Only a saved count can be corrected. Retry or wait for the count first.");
  }
  const alreadyTaken = lotCounts
    .filter((c) => c.kind === "correction" && c.corrects === target.handle && c.handle !== correction.handle)
    .reduce((sum, c) => sum - c.quantity, 0);
  if (alreadyTaken - correction.quantity > target.quantity) {
    throw new ReceivingError(
      `That takes back more than the count added: ${target.quantity} counted, ${alreadyTaken} already corrected.`,
    );
  }
}

/** R8: what a shelf count changes, or null when it matches on-hand or wasn't entered. */
export function shelfAdjustment(lot: ReceivingLot): { delta: number; reason: AdjustReason } | null {
  if (lot.shelfCount === undefined || lot.onHandBefore === undefined) return null;
  const delta = lot.shelfCount - lot.onHandBefore;
  if (delta === 0) return null;
  return { delta, reason: delta > 0 ? "correction" : "shrinkage" };
}

/**
 * R2, for Receive stock: a count adds stock (received, positive, keyed and
 * referenced by its count), a correction count lowers it (correction,
 * negative), and a shelf count changes it by its difference (correction or
 * shrinkage, keyed `count-<lot>`, referenced by the lot). Nothing else.
 */
export function checkReceivingChange(change: InventoryChange): void {
  const { delta, reason, idempotencyKey: key, referenceId: ref } = change;
  if (!Number.isInteger(delta) || delta === 0) throw new ReceivingError("A stock change must be a whole number, not 0.");
  const countKey = key.startsWith("rc-") && ref === key;
  const shelfKey = key === `count-${ref}` && ref.startsWith("lot-");
  const ok =
    (countKey && reason === "received" && delta > 0) ||
    (countKey && reason === "correction" && delta < 0) ||
    (shelfKey && reason === "correction" && delta > 0) ||
    (shelfKey && reason === "shrinkage" && delta < 0);
  if (!ok) throw new ReceivingError(`Receive stock can't make this stock change: ${reason} ${delta} (${key})`);
}

/** Σ entered cost × units received over the invoice's lots: what freight is spread over. */
export function invoiceSubtotal(lots: ReceivingLot[]): string {
  return fromMicros(lots.reduce((s, l) => s + BigInt(l.quantityReceived) * toMicros(l.enteredCost?.amount ?? "0"), 0n), 2);
}

/**
 * C6: each lot's unit cost with freight and any invoice discount spread in by
 * value, `entered_cost × (subtotal + freight − discount) ÷ subtotal`, computed
 * exactly and rounded once to the cent. So the lots add up to the invoice
 * total to within half a cent per unit received.
 */
export function spreadUnitCost(enteredCost: string, subtotal: string, freight: string, discount: string): string {
  const sub = toMicros(subtotal);
  const entered = toMicros(enteredCost);
  if (sub <= 0n) return fromMicros(entered, 2);
  const total = sub + toMicros(freight) - toMicros(discount);
  return fromMicros((entered * total) / sub, 2);
}

/**
 * C6: every lot's unit cost with the receipt's freight and invoice discount
 * spread in, and its status following the receipt. Returns only the lots
 * whose values change. Used by Close, and after every edit to a closed
 * invoice, so its lots always add up to the invoice (C5, C6).
 */
export function spreadLots(lots: ReceivingLot[], freight: string, discount: string, status: ReceivingLot["status"]): ReceivingLot[] {
  const subtotal = invoiceSubtotal(lots);
  return lots
    .filter((l) => l.enteredCost)
    .map((l) => ({ before: l, next: { ...l, unitCostPaid: usd(spreadUnitCost(l.enteredCost!.amount, subtotal, freight, discount)), status } }))
    .filter(({ before, next }) => before.status !== next.status || !sameMoney(before.unitCostPaid, next.unitCostPaid.amount))
    .map(({ next }) => next);
}

export interface CloseInput {
  /** Freight on the invoice: "0.00" when none. */
  freight: string;
  /** Only for a discount printed for the whole invoice. */
  invoiceDiscount?: string;
  /** "I've checked the paper invoice and everything physically received has been received here." */
  confirmed: boolean;
  by: string;
  at: string;
}

export interface CloseSummary {
  products: number;
  units: number;
  subtotal: string;
  freight: string;
  invoiceDiscount: string;
  /** subtotal + freight − discount. */
  total: string;
}

export type ClosePlan =
  | { ok: false; reason: string; pendingCounts: string[] }
  | {
      ok: true;
      /** False when the receipt is already closed with these values: nothing to write (C6). */
      changed: boolean;
      receipt: Receipt;
      /** Only the lots whose values change. */
      lots: ReceivingLot[];
      summary: CloseSummary;
    };

const refuse = (reason: string, pendingCounts: string[] = []): ClosePlan => ({ ok: false, reason, pendingCounts });


/**
 * What Close does (C5, C6). Refused without the confirmation or while any
 * count is pending. Closing a closed invoice again with other freight or
 * discount is an edit: it is allowed and logged with the values it replaces
 * (C5; a closed invoice is completed, not locked). It sets each lot's unit cost from its entered cost, never from its
 * previous unit cost, so a Close pressed again after a failure gives the same
 * result. It changes no stock.
 */
export function planClose(
  receipt: Receipt,
  lots: ReceivingLot[],
  countsByLot: Map<string, ReceivingCount[]>,
  input: CloseInput,
): ClosePlan {
  if (!input.confirmed) {
    return refuse("Confirm that the paper invoice is checked and everything physically received has been received here.");
  }
  if (!input.by.trim()) return refuse("No staff name came with your Shopify sign-in.");
  let freight: string;
  let discount: string;
  try {
    freight = checkPrice(input.freight);
    discount = checkPrice(input.invoiceDiscount?.trim() || "0.00");
  } catch {
    return refuse("Type freight and the invoice discount like 12.50 (0.00 when there is none).");
  }
  const pending = lots.flatMap((l) => (countsByLot.get(l.handle) ?? []).filter((c) => c.status === "pending"));
  if (pending.length) {
    const n = pending.length;
    return refuse(
      `${n} count${n === 1 ? " is" : "s are"} not saved yet. Retry ${n === 1 ? "it" : "them"} before closing.`,
      pending.map((c) => c.handle),
    );
  }
  const noCost = lots.filter((l) => !l.enteredCost);
  if (noCost.length) return refuse(`${noCost.length} product${noCost.length === 1 ? " has" : "s have"} no cost yet.`);

  const subtotal = invoiceSubtotal(lots);
  const total = fromMicros(toMicros(subtotal) + toMicros(freight) - toMicros(discount), 2);
  if (toMicros(subtotal) === 0n && (toMicros(freight) > 0n || toMicros(discount) > 0n)) {
    return refuse("Everything received on this invoice is at $0 (free goods), so freight or a discount has nothing to spread over. Close with 0 freight and no discount, or fix a cost.");
  }
  if (toMicros(total) < 0n) return refuse("The invoice discount is more than the products and freight together.");

  const summary: CloseSummary = {
    products: lots.length,
    units: lots.reduce((s, l) => s + l.quantityReceived, 0),
    subtotal,
    freight,
    invoiceDiscount: discount,
    total,
  };

  const changedLots = spreadLots(lots, freight, discount, "closed");
  const by = input.by.trim();

  if (receipt.status === "closed") {
    const oldFreight = receipt.freight?.amount ?? "0.00";
    const oldDiscount = receipt.invoiceDiscount?.amount ?? "0.00";
    const same = sameMoney(receipt.freight ?? usd("0.00"), freight) && sameMoney(receipt.invoiceDiscount ?? usd("0.00"), discount);
    // Same values: put right any lot a failed Close left behind, and write nothing else.
    if (same) return { ok: true, changed: changedLots.length > 0, receipt, lots: changedLots, summary };
    // Other values on a completed invoice: an edit, logged with what it replaces.
    const edited: Receipt = {
      ...receipt,
      freight: usd(freight),
      invoiceDiscount: toMicros(discount) > 0n ? usd(discount) : undefined,
      closedBy: by,
      closedAt: input.at,
      history: [
        ...receipt.history,
        { what: "close", freight, invoiceDiscount: discount, previous: { freight: oldFreight, invoiceDiscount: oldDiscount }, by, at: input.at },
      ],
    };
    return { ok: true, changed: true, receipt: edited, lots: changedLots, summary };
  }

  const closed: Receipt = {
    ...receipt,
    freight: usd(freight),
    invoiceDiscount: toMicros(discount) > 0n ? usd(discount) : undefined,
    status: "closed",
    closedBy: by,
    closedAt: input.at,
    history: [...receipt.history, { what: "close", freight, invoiceDiscount: discount, by, at: input.at }],
  };
  return { ok: true, changed: true, receipt: closed, lots: changedLots, summary };
}

/**
 * Reopen: the receipt and its lots go back to open, logged with who and when.
 * Costs and stock are left as they are until someone counts or changes a cost.
 * Reopening an open receipt only puts right any lot a failed Reopen left closed.
 */
export function planReopen(
  receipt: Receipt,
  lots: ReceivingLot[],
  input: { by: string; at: string },
): { receipt: Receipt; lots: ReceivingLot[]; changed: boolean } {
  const reopenedLots = lots.filter((l) => l.status !== "open").map((l) => ({ ...l, status: "open" as const }));
  if (receipt.status === "open") return { receipt, lots: reopenedLots, changed: reopenedLots.length > 0 };
  if (!input.by.trim()) throw new ReceivingError("No staff name came with your Shopify sign-in.");
  return {
    receipt: { ...receipt, status: "open", history: [...receipt.history, { what: "reopen", by: input.by.trim(), at: input.at }] },
    lots: reopenedLots,
    changed: true,
  };
}

/** Where the cost on the Receive product panel came from. */
export type CostSource = "lot" | "offer" | "shopify" | "none";

/**
 * The cost the Receive product panel starts with (flow step 3): this
 * invoice's lot cost if the product was already received on it, else the
 * distributor's offer cost, else Shopify's "Cost per item", else empty. The
 * receiver changes it when the invoice line says otherwise.
 */
export function startingCost(sources: { lotCost?: string; offerCost?: string; shopifyCost?: string }): { cost: string; source: CostSource } {
  const usable = (c: string | undefined) => (c !== undefined && /^\d+(\.\d+)?$/.test(c.trim()) ? Number(c).toFixed(2) : undefined);
  const lot = usable(sources.lotCost);
  if (lot) return { cost: lot, source: "lot" };
  const offer = usable(sources.offerCost);
  if (offer && Number(offer) > 0) return { cost: offer, source: "offer" };
  const shopify = usable(sources.shopifyCost);
  if (shopify && Number(shopify) > 0) return { cost: shopify, source: "shopify" };
  return { cost: "", source: "none" };
}
