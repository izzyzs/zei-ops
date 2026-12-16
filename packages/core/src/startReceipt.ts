/**
 * Start receipt (docs/architecture.md, Receive stock screen, flow step 2).
 *
 * A read invoice, reviewed line by line the same way as Import invoice (O5),
 * becomes one open `receipt` holding its lines. Nothing else is written: no
 * lots, counts, offers or stock. Lots come on a line's first count or Price OK.
 *
 * The plan is pure so every rule is tested without a store; `startReceipt`
 * saves it, and opens the existing receipt instead when the invoice was
 * already started (one receipt per invoice).
 */

import { receiptHandle } from "./handles";
import { isShipped, type InvoiceResult, type LineDecision } from "./importPlan";
import { landedUnitCosts } from "./landedCost";
import { fromMicros, toMicros } from "./money";
import type { RecordStore } from "./ports";
import type { DeliveryStamp, Receipt, ReceiptLine } from "./types";

export interface ReceiptPlanInput {
  invoice: InvoiceResult;
  distributorHandle: string;
  /** As entered on the Start receipt form (pre-filled from the reading). */
  invoiceNumber: string;
  /** As entered (pre-filled from the reading). Empty when the invoice has none. */
  invoiceDate?: string | null;
  /** A product or Skip for every shipped line (O5). */
  decisions: LineDecision[];
  /** Quantities typed from the page for lines whose quantity couldn't be read, by line index. */
  quantities?: Record<number, number>;
  /** O5: the person ticked "I checked the totals" on an invoice that doesn't add up. */
  totalsConfirmed: boolean;
  stamp?: DeliveryStamp;
  startedBy: string;
  startedAt: string; // ISO date-time
}

export type ReceiptPlan = { ok: true; receipt: Receipt } | { ok: false; blockers: string[] };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A read amount (2 to 4 decimals) rounded to cents, the precision prices are kept and checked in. */
function cents(value: string | null | undefined): string | null {
  if (value == null || value.trim() === "") return null;
  const micros = toMicros(value);
  if (micros < 0n) return null;
  return fromMicros(micros, 2);
}

export function planReceipt(input: ReceiptPlanInput): ReceiptPlan {
  const { invoice } = input;
  const blockers: string[] = [];

  const invoiceNumber = input.invoiceNumber.trim();
  let handle = "";
  if (!invoiceNumber) blockers.push("Enter the invoice number.");
  else {
    try {
      handle = receiptHandle(input.distributorHandle, invoiceNumber);
    } catch {
      blockers.push("The invoice number needs at least one letter or digit.");
    }
  }
  const invoiceDate = input.invoiceDate?.trim() || undefined;
  if (invoiceDate && !DATE.test(invoiceDate)) blockers.push("The invoice date must look like 2026-12-15.");
  if (input.stamp?.date && !DATE.test(input.stamp.date)) blockers.push("The stamp date must look like 2026-12-15.");
  if (input.stamp?.boxes !== undefined && (!Number.isInteger(input.stamp.boxes) || input.stamp.boxes < 0)) {
    blockers.push("Boxes must be a whole number, 0 or more.");
  }
  if (!invoice.checks.total_matches && !input.totalsConfirmed) {
    blockers.push("The lines don't add up to the invoice total. Check the totals and confirm before starting.");
  }
  if (!input.startedBy.trim()) blockers.push("No staff name came with your Shopify sign-in.");

  const decided = new Map<number, string | null>();
  for (const d of input.decisions) decided.set(d.lineIndex, d.itemId);
  const typed = input.quantities ?? {};

  let undecided = 0;
  const unreadQuantity: number[] = [];
  const lines: ReceiptLine[] = invoice.lines.map((line, i) => {
    const shipped = isShipped(line);
    const itemId = shipped ? (decided.get(i) ?? null) : null;
    if (shipped && !decided.has(i)) undecided++;

    let quantity = line.quantity ?? typed[i];
    if (quantity == null) {
      // Unread: needed only on a line that will be counted against.
      if (itemId) unreadQuantity.push(i + 1);
      quantity = 0;
    } else if (!Number.isInteger(quantity) || quantity < 0) {
      blockers.push(`Line ${i + 1}: the quantity must be a whole number, 0 or more.`);
      quantity = 0;
    }

    return {
      lineNumber: i + 1,
      page: line.source?.page ?? undefined,
      vendorItemId: line.vendor_item_id?.trim() || undefined,
      description: line.description ?? "",
      quantityInvoiced: quantity,
      price: cents(line.unit_cost),
      lineTotal: cents(line.line_total),
      itemId,
    };
  });

  if (undecided) blockers.push(`${undecided} line${undecided === 1 ? "" : "s"} still need a product or Skip.`);
  if (unreadQuantity.length) {
    blockers.push(`Type the quantity from the page for line${unreadQuantity.length === 1 ? "" : "s"} ${unreadQuantity.join(", ")}.`);
  }
  if (!lines.some((l) => l.itemId && l.quantityInvoiced > 0)) blockers.push("No line on this invoice has a product to count.");
  if (blockers.length) return { ok: false, blockers };

  const { factor } = landedUnitCosts(
    invoice.lines.map((l) => ({ unitPrice: l.unit_cost ?? "0", lineTotal: l.line_total })),
    invoice.header.freight,
    invoice.adjustments.map((a) => a.amount),
  );
  const total = cents(invoice.header.invoice_total);

  return {
    ok: true,
    receipt: {
      handle,
      distributorHandle: input.distributorHandle,
      invoiceNumber,
      invoiceDate,
      invoiceTotal: total ? { amount: total, currencyCode: "USD" } : undefined,
      costFactor: factor,
      lines,
      pagesDone: [],
      stamp: input.stamp,
      status: "open",
      startedBy: input.startedBy.trim(),
      startedAt: input.startedAt,
    },
  };
}

export type StartResult = { receipt: Receipt; existed: boolean };

/**
 * Saves a planned receipt, unless this invoice already has one: then the
 * existing receipt is opened as it is, so its lines and anything counted
 * against them are never replaced. Writes only the receipt (R6).
 */
export async function startReceipt(records: Pick<RecordStore, "getReceipt" | "upsertReceipt">, receipt: Receipt): Promise<StartResult> {
  const existing = await records.getReceipt(receipt.handle);
  if (existing) return { receipt: existing, existed: true };
  await records.upsertReceipt(receipt);
  return { receipt, existed: false };
}
