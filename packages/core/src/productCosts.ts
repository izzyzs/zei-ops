/**
 * The Product costs page: for one product, what each distributor charges now
 * and what was paid for the units in stock. Only puts together what the
 * records and the ledger already hold; nothing here writes.
 */

import type { LotBalance, ProductLedger } from "./ledger";
import { toMicros } from "./money";
import type { ReceivingLot, SupplierOffer } from "./types";

/** An offer whose price is older than this is marked. */
export const OLD_PRICE_DAYS = 90;

export interface OfferRow<O extends SupplierOffer = SupplierOffer> {
  offer: O;
  /** The price is more than OLD_PRICE_DAYS old. */
  oldPrice: boolean;
  /** The same distributor's other offers for this product (another item number, or none), newest first. */
  others: O[];
}

export interface LotRow {
  lotHandle: string;
  distributorHandle: string;
  dateReceived: string;
  invoiceNumber?: string;
  opening: boolean;
  received: number;
  /** From the cost ledger; null when the ledger doesn't know the lot. */
  left: number | null;
  /** Null while an opening lot's cost is pending. */
  unitCost: string | null;
  /** The cost is an estimate, not from an invoice or Shopify's own cost. */
  estimated: boolean;
}

export interface ProductCosts<O extends SupplierOffer = SupplierOffer> {
  offers: OfferRow<O>[];
  lots: LotRow[];
  /** Units the ledger holds with no lot, so with no cost. Below 0 when more sold than the lots held: the lots then show that many too many left. */
  unlotted: number;
}

const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;
const byCost = (a: SupplierOffer, b: SupplierOffer) => {
  const d = toMicros(a.unitCost.amount) - toMicros(b.unitCost.amount);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
};

/**
 * One row per distributor, on its newest active offer (O1 allows one offer
 * per item number, so a distributor can have several for a product). A
 * distributor with only discontinued offers comes after the others. Cheapest
 * first within each group.
 */
export function offerRows<O extends SupplierOffer>(offers: O[], today: string): OfferRow<O>[] {
  const groups = new Map<string, O[]>();
  for (const o of offers) groups.set(o.distributorHandle, [...(groups.get(o.distributorHandle) ?? []), o]);
  const off = (o: O) => Number(o.status === "discontinued");
  return [...groups.values()]
    .map((group) => {
      const [offer, ...others] = [...group].sort((a, b) => off(a) - off(b) || b.priceDate.localeCompare(a.priceDate) || a.handle.localeCompare(b.handle));
      return { offer: offer!, others, oldPrice: !offer!.priceDate || days(offer!.priceDate, today) > OLD_PRICE_DAYS };
    })
    .sort((a, b) => off(a.offer) - off(b.offer) || byCost(a.offer, b.offer) || a.offer.handle.localeCompare(b.offer.handle));
}

const estimated = (basis: LotBalance["costBasis"]) => basis !== "invoice" && basis !== "shopify_cost";

/**
 * Every lot, newest first, opening lots last. The lot record says what came
 * in and from whom; the ledger says what is left. A lot only the ledger knows
 * (its record isn't on the product's list) is still shown, with no distributor.
 */
export function lotRows(lots: ReceivingLot[], ledger: ProductLedger | null): LotRow[] {
  const balances = new Map((ledger?.lots ?? []).map((l) => [l.lotHandle, l]));
  const rows: (LotRow & { seq: number })[] = lots.map((l) => {
    const b = balances.get(l.handle);
    balances.delete(l.handle);
    return {
      lotHandle: l.handle,
      distributorHandle: l.distributorHandle,
      dateReceived: l.dateReceived,
      ...(l.invoiceNumber ? { invoiceNumber: l.invoiceNumber } : {}),
      opening: l.source === "opening",
      received: l.quantityReceived,
      left: b ? b.left : null,
      unitCost: l.unitCostPaid?.amount ?? b?.unitCost ?? null,
      estimated: estimated(l.costBasis),
      seq: b?.seq ?? 0,
    };
  });
  for (const b of balances.values()) {
    rows.push({
      lotHandle: b.lotHandle,
      distributorHandle: "",
      dateReceived: b.dateReceived,
      opening: b.opening,
      received: b.received,
      left: b.left,
      unitCost: b.unitCost,
      estimated: estimated(b.costBasis),
      seq: b.seq,
    });
  }
  return rows
    .sort((a, b) => Number(a.opening) - Number(b.opening) || b.dateReceived.localeCompare(a.dateReceived) || b.seq - a.seq)
    .map(({ seq: _seq, ...row }) => row);
}

export function productCosts<O extends SupplierOffer>(input: { offers: O[]; lots: ReceivingLot[]; ledger: ProductLedger | null; today: string }): ProductCosts<O> {
  return { offers: offerRows(input.offers, input.today), lots: lotRows(input.lots, input.ledger), unlotted: input.ledger?.unlotted ?? 0 };
}
