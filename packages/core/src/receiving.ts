/**
 * Receive stock rules (docs/architecture.md, "Receive stock screen").
 *
 * The pure rules: lot status (C1, C2), what a lot has received (R5),
 * corrections, shelf counts (R8), which inventory changes receiving may make
 * (R2), Mark page done and the Finish plan with its completion report. The
 * save sequences that use them are in receivingSave.ts.
 */

import { lineValue, scalePrice, sumMoney, toMicros } from "./money";
import type { AdjustReason, InventoryChange } from "./ports";
import type { LotStatus, Receipt, ReceiptLine, ReceivingCount, ReceivingLot } from "./types";

const MONEY = /^\d+\.\d{2}$/;

export class ReceivingError extends Error {
  override name = "ReceivingError";
}

/** A price as a person or the reader gave it, checked: USD, two decimals, never negative (O6). */
export function checkPrice(price: string): string {
  const p = price.trim();
  if (!MONEY.test(p)) throw new ReceivingError(`Price must look like 12.50: ${price}`);
  return p;
}

/** Unit cost: the price with freight and invoice discounts spread in by the receipt's cost factor. */
export function unitCostFor(receipt: Pick<Receipt, "costFactor">, price: string): string {
  return scalePrice(checkPrice(price), receipt.costFactor);
}

export function isOnInvoice(lot: Pick<ReceivingLot, "lineNumber">): boolean {
  return lot.lineNumber !== undefined;
}

/** A not-on-invoice lot is decided once someone allowed by config has received it at a price (C3). */
export function isDecided(lot: ReceivingLot): boolean {
  return isOnInvoice(lot) || lot.confirmedPrice !== undefined;
}

/**
 * C1 and C2. While the receipt is open a lot is checked only when its price
 * is confirmed and it has received exactly what was invoiced; it is never
 * short or over. Once finished, an invoice-line lot whose received quantity
 * differs from the invoiced one is short or over. A lot for a product not on
 * the invoice is always not_on_invoice.
 */
export function lotStatus(lot: ReceivingLot, receiptStatus: Receipt["status"]): LotStatus {
  // A product not on the invoice keeps saying so, open or finished (C2, reworded Dec 16).
  if (!isOnInvoice(lot)) return "not_on_invoice";
  const matches = lot.quantityReceived === lot.quantityInvoiced;
  if (receiptStatus === "finished" && !matches) {
    return lot.quantityReceived < lot.quantityInvoiced ? "short" : "over";
  }
  return matches && lot.confirmedPrice ? "checked" : "open";
}

/** R5: a lot has received the sum of its posted counts, corrections included. */
export function quantityReceived(counts: ReceivingCount[]): number {
  return counts.filter((c) => c.status === "posted").reduce((sum, c) => sum + c.quantity, 0);
}

/**
 * A correction fixes one mistyped count: it is negative, points at a count
 * (not a correction) on the same lot, and with the other corrections of that
 * count never takes back more than the count added. So a lot never goes
 * below 0 (R5).
 */
export function checkCorrection(correction: ReceivingCount, lotCounts: ReceivingCount[]): void {
  if (correction.kind !== "correction") return;
  if (!Number.isInteger(correction.quantity) || correction.quantity >= 0) {
    throw new ReceivingError("A correction lowers a count, so its quantity is negative.");
  }
  const target = lotCounts.find((c) => c.handle === correction.corrects);
  if (!target || target.kind !== "count" || target.lotHandle !== correction.lotHandle) {
    throw new ReceivingError("A correction must point at a count on the same line.");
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

/** Lines that need counting on a page: shipped and matched to a product. */
function countableLines(receipt: Receipt, page?: number): ReceiptLine[] {
  return receipt.lines.filter((l) => l.itemId && l.quantityInvoiced > 0 && (page === undefined || l.page === page));
}

/** Mark page done is enabled once every product on the page has at least one count. */
export function canMarkPageDone(
  receipt: Receipt,
  page: number,
  lots: ReceivingLot[],
  countsByLot: Map<string, ReceivingCount[]>,
): boolean {
  const byLine = new Map(lots.filter(isOnInvoice).map((l) => [l.lineNumber!, l]));
  const lines = countableLines(receipt, page);
  return (
    lines.length > 0 &&
    lines.every((line) => {
      const lot = byLine.get(line.lineNumber);
      return !!lot && (countsByLot.get(lot.handle) ?? []).some((c) => c.kind === "count" && c.status !== "held");
    })
  );
}

export interface Discrepancy {
  lineNumber: number;
  vendorItemId?: string;
  description: string;
  invoiced: number;
  received: number;
  /** received − invoiced: negative when short. */
  difference: number;
  kind: "short" | "over";
}

export interface CompletionReport {
  totals: {
    lines: number;
    linesChecked: number;
    unitsInvoiced: number;
    unitsReceived: number;
    /** Units received × their price (confirmed, or as read). */
    valueReceived: string;
    /** Each line's total as read, or quantity × price. */
    valueInvoiced: string;
    invoiceTotal?: string;
  };
  /** Lines short or over: the list for the call to the distributor. */
  discrepancies: Discrepancy[];
  notOnInvoice: { itemId: string; lotHandle: string; received: number; held: number }[];
  /** Lines where the price on the page replaced the price as read. */
  priceChanges: { lineNumber: number; readPrice: string | null; confirmedPrice: string; by?: string }[];
  /** Lines finished without a confirmed price. */
  unconfirmedPrices: number[];
}

export type FinishPlan =
  | { ok: false; reason: string; pendingCounts: string[] }
  | { ok: true; lots: ReceivingLot[]; report: CompletionReport };

/**
 * What Finish does to the lots, and the completion report (C2). Refused while
 * any count is pending, because short or over needs every stock change
 * confirmed. A line never touched has no lot and is reported short in full.
 */
export function planFinish(
  receipt: Receipt,
  lots: ReceivingLot[],
  countsByLot: Map<string, ReceivingCount[]>,
): FinishPlan {
  const pendingCounts = lots.flatMap((l) => (countsByLot.get(l.handle) ?? []).filter((c) => c.status === "pending"));
  if (pendingCounts.length) {
    return {
      ok: false,
      reason: `${pendingCounts.length} count${pendingCounts.length === 1 ? " is" : "s are"} not saved yet. Retry ${pendingCounts.length === 1 ? "it" : "them"} before finishing.`,
      pendingCounts: pendingCounts.map((c) => c.handle),
    };
  }

  const finished = lots.map((l) => ({ ...l, status: lotStatus(l, "finished") }));
  const byLine = new Map(finished.filter(isOnInvoice).map((l) => [l.lineNumber!, l]));
  const discrepancies: Discrepancy[] = [];
  const priceChanges: CompletionReport["priceChanges"] = [];
  const unconfirmedPrices: number[] = [];
  const received: string[] = [];
  const invoiced: string[] = [];
  let unitsInvoiced = 0;
  let unitsReceived = 0;
  let linesChecked = 0;

  for (const line of receipt.lines) {
    const lot = byLine.get(line.lineNumber);
    const got = lot?.quantityReceived ?? 0;
    unitsInvoiced += line.quantityInvoiced;
    unitsReceived += got;
    if (line.lineTotal) invoiced.push(line.lineTotal);
    else if (line.price) invoiced.push(lineValue(line.quantityInvoiced, line.price));
    const price = lot?.confirmedPrice?.amount ?? line.price;
    if (price && got) received.push(lineValue(got, price));
    if (lot?.status === "checked") linesChecked++;
    if (got !== line.quantityInvoiced) {
      discrepancies.push({
        lineNumber: line.lineNumber,
        vendorItemId: line.vendorItemId,
        description: line.description,
        invoiced: line.quantityInvoiced,
        received: got,
        difference: got - line.quantityInvoiced,
        kind: got < line.quantityInvoiced ? "short" : "over",
      });
    }
    if (lot?.confirmedPrice) {
      const read = line.price;
      if (read === null || toMicros(read) !== toMicros(lot.confirmedPrice.amount)) {
        priceChanges.push({ lineNumber: line.lineNumber, readPrice: read, confirmedPrice: lot.confirmedPrice.amount, by: lot.priceConfirmedBy });
      }
    } else if (got > 0 || line.quantityInvoiced > 0) {
      if (line.itemId) unconfirmedPrices.push(line.lineNumber);
    }
  }

  const notOnInvoice = finished
    .filter((l) => !isOnInvoice(l))
    .map((l) => {
      const counts = countsByLot.get(l.handle) ?? [];
      if (l.confirmedPrice && l.quantityReceived) received.push(lineValue(l.quantityReceived, l.confirmedPrice.amount));
      unitsReceived += l.quantityReceived;
      return {
        itemId: l.itemId,
        lotHandle: l.handle,
        received: l.quantityReceived,
        held: counts.filter((c) => c.status === "held").reduce((s, c) => s + c.quantity, 0),
      };
    });

  return {
    ok: true,
    lots: finished,
    report: {
      totals: {
        lines: receipt.lines.length,
        linesChecked,
        unitsInvoiced,
        unitsReceived,
        valueReceived: sumMoney(received),
        valueInvoiced: sumMoney(invoiced),
        invoiceTotal: receipt.invoiceTotal?.amount,
      },
      discrepancies,
      notOnInvoice,
      priceChanges,
      unconfirmedPrices,
    },
  };
}
