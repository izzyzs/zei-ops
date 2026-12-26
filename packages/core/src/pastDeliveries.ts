/**
 * What a past invoice says was delivered: units and landed unit cost per
 * product. Kept when an invoice is imported, so the go-live opening step can
 * build each product's opening stock from its latest deliveries (decided
 * Dec 26). A record of the past only: no stock, no lots, no ledger entry.
 */

import { slugify } from "./handles";
import { amountAgrees, isShipped, type PlanInput } from "./importPlan";
import { landedUnitCosts } from "./landedCost";
import { fromMicros, toMicros } from "./money";

export interface PastDelivery {
  distributorHandle: string;
  /** As printed. */
  invoiceNumber: string;
  invoiceDate: string; // YYYY-MM-DD
  itemId: string;
  /** Sellable units: a line priced per pack counts packs × pack size (O6). */
  units: number;
  /** Per unit, with freight and discounts spread in. "0.00" for free goods. */
  unitCost: string;
}

/** Two spellings of one invoice number ("INV-12", "inv 12") are the same invoice. */
export const pastInvoiceKey = (invoiceNumber: string): string => slugify(invoiceNumber);

/**
 * One delivery per product on the invoice, from the lines a person gave a
 * product. Lines of the same product add up, at their average cost. Empty
 * when the invoice has no number or date to file it under.
 *
 * `leftOut` lists the lines whose units or cost would be a guess: quantity or
 * price not read, an amount that isn't quantity × price (so one of them is
 * misread), or a credit bigger than the invoice, which leaves no real cost.
 */
export function pastDeliveries({ invoice, distributorHandle, decisions }: Pick<PlanInput, "invoice" | "distributorHandle" | "decisions">): { deliveries: PastDelivery[]; leftOut: number[] } {
  const { invoice_number: number, invoice_date: date } = invoice.header;
  if (!number || !pastInvoiceKey(number) || !date) return { deliveries: [], leftOut: [] };
  const costs = landedUnitCosts(
    invoice.lines.map((l) => ({ unitPrice: l.unit_cost ?? "0", lineTotal: l.line_total, packSize: l.pack_size })),
    invoice.header.freight,
    invoice.adjustments.map((a) => a.amount ?? "0"),
  );
  const picked = new Map(decisions.map((d) => [d.lineIndex, d.itemId]));
  const leftOut: number[] = [];
  const byItem = new Map<string, { units: number; value: bigint }>();
  invoice.lines.forEach((line, i) => {
    const itemId = picked.get(i);
    if (!itemId || !isShipped(line)) return;
    // No price read is not the same as free: its cost is unknown.
    const cost = toMicros(costs.unitCosts[i] ?? "0");
    if (line.quantity == null || line.unit_cost == null || cost < 0n || !amountAgrees(line)) return void leftOut.push(i);
    const units = line.quantity * (line.pack_size && line.pack_size > 1 ? line.pack_size : 1);
    const sum = byItem.get(itemId) ?? { units: 0, value: 0n };
    byItem.set(itemId, { units: sum.units + units, value: sum.value + BigInt(units) * cost });
  });
  const deliveries = [...byItem].map(([itemId, { units, value }]) => ({
    distributorHandle,
    invoiceNumber: number.trim(),
    invoiceDate: date,
    itemId,
    units,
    unitCost: fromMicros(value / BigInt(units), 2),
  }));
  return { deliveries, leftOut };
}
