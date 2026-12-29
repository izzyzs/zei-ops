/**
 * Invoice import, function A (docs/architecture.md): turn a reviewed invoice
 * into supplier offer writes. Offers only: no stock and no lots (O3, R6).
 *
 * The plan is pure. The review screen builds it, shows it, and the adapter
 * writes only `plan.writes`, so every rule here is tested without a store.
 */

import { landedUnitCosts } from "./landedCost";
import { Matcher, type KnownOffer, type MatchKind } from "./matching";
import type { CatalogItem } from "./ports";
import { offerHandle } from "./handles";
import { toMicros } from "./money";
import type { SupplierOffer } from "./types";

/** The parts of an ExtractionResult (services/invoice-extract schema) the import uses. */
export interface InvoiceLine {
  vendor_item_id: string | null;
  barcode: string | null;
  description: string;
  quantity: number | null;
  backordered?: number | null;
  pack_size?: number | null;
  unit_cost: string | null;
  line_total: string | null;
  confidence: number;
  /** Where the line was read. Receiving shows the page next to each line. */
  source?: { page: number } | null;
}

export interface InvoiceResult {
  schema_version: string;
  header: {
    distributor?: string | null;
    invoice_number: string | null;
    invoice_date: string | null;
    subtotal?: string | null;
    freight: string | null;
    invoice_total: string | null;
  };
  lines: InvoiceLine[];
  /** An amount that couldn't be read is null; the total check then fails, so a person confirms (O5). */
  adjustments: { description: string | null; amount: string | null }[];
  checks: { total_matches: boolean; difference?: string | null };
}

/** A person's decision for one line: the item it is, or skip it. */
export type LineDecision = { lineIndex: number; itemId: string | null };

export interface PlanInput {
  invoice: InvoiceResult;
  distributorHandle: string;
  decisions: LineDecision[];
  /** Offers already in the store for this distributor, by handle. */
  existing: Map<string, SupplierOffer>;
  /** O5: the person ticked "I checked the totals" on an invoice that doesn't add up. */
  totalsConfirmed: boolean;
}

export type LineOutcome =
  | "write" // creates or updates an offer
  | "unchanged" // the offer already has this cost and date (O4)
  | "older" // the offer has a newer price; left alone (O2)
  | "duplicate" // same item code earlier on this invoice (O1)
  | "skipped" // the person chose to skip it
  | "not_shipped" // quantity 0 (out of stock or backordered): its price is ignored
  | "free" // printed price 0: never written to an offer (free goods are received at $0, decided Dec 18)
  | "undecided"; // no decision yet: blocks the save (O5)

export interface ImportPlan {
  /** Empty while anything blocks the save. */
  writes: SupplierOffer[];
  outcomes: LineOutcome[];
  unitCosts: (string | null)[];
  blockers: string[];
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONEY = /^\d+\.\d{2}$/;

const codeOf = (o: SupplierOffer) => o.vendorItemId?.trim().toUpperCase() || undefined;

/**
 * The offer a line's price belongs to (O1). A product may have been received
 * before its item code was known, or be printed without one now; either way
 * the price goes to the offer the distributor already has for it. An offer
 * with a different code stays separate: it is another item of theirs.
 */
function offerFor(offers: SupplierOffer[], handle: string, vendorItemId: string | undefined, taken: Set<string>): SupplierOffer | undefined {
  const newest = (list: SupplierOffer[]) => list.reduce<SupplierOffer | undefined>((a, b) => (!a || b.priceDate > a.priceDate ? b : a), undefined);
  if (!vendorItemId) return offers.find((o) => o.handle === handle) ?? newest(offers);
  return (
    offers.find((o) => o.handle === handle) ??
    offers.find((o) => codeOf(o) === vendorItemId) ??
    offers.find((o) => !o.vendorItemId && !taken.has(o.handle))
  );
}

export function planImport(input: PlanInput): ImportPlan {
  const { invoice, distributorHandle, existing } = input;
  const blockers: string[] = [];
  const date = invoice.header.invoice_date;
  if (!date || !DATE.test(date)) blockers.push("The invoice has no date, so its prices can't be dated.");
  if (!invoice.checks.total_matches && !input.totalsConfirmed) {
    blockers.push("The lines don't add up to the invoice total. Check the totals and confirm before saving.");
  }

  const costs = landedUnitCosts(
    invoice.lines.map((l) => ({ unitPrice: l.unit_cost ?? "0", lineTotal: l.line_total, packSize: l.pack_size })),
    invoice.header.freight,
    invoice.adjustments.map((a) => a.amount ?? "0"),
  );

  const decided = new Map<number, string | null>();
  for (const d of input.decisions) decided.set(d.lineIndex, d.itemId);

  const outcomes: LineOutcome[] = [];
  const writes: SupplierOffer[] = [];
  const seen = new Set<string>();
  /** Item and code pairs already on this invoice, so a repeated line is seen even when its offer has no code yet. */
  const lines = new Set<string>();
  const byItem = new Map<string, SupplierOffer[]>();
  for (const o of existing.values()) byItem.set(o.itemId, [...(byItem.get(o.itemId) ?? []), o]);
  let undecided = 0;

  invoice.lines.forEach((line, i) => {
    if (!isShipped(line)) return void outcomes.push("not_shipped");
    if (!decided.has(i)) {
      undecided++;
      outcomes.push("undecided");
      return;
    }
    const itemId = decided.get(i);
    if (!itemId) return void outcomes.push("skipped");
    const cost = costs.unitCosts[i];
    if (cost == null || !MONEY.test(cost) || Number(cost) <= 0) return void outcomes.push("free");

    const vendorItemId = line.vendor_item_id?.trim().toUpperCase() || undefined;
    const own = offerHandle(distributorHandle, { vendorItemId, itemId });
    const handle = offerFor(byItem.get(itemId) ?? [], own, vendorItemId, seen)?.handle ?? own;
    const lineKey = `${itemId}|${vendorItemId ?? ""}`;
    if (seen.has(handle) || lines.has(lineKey)) return void outcomes.push("duplicate");
    seen.add(handle);
    lines.add(lineKey);

    const before = existing.get(handle);
    if (before && date && before.priceDate > date) return void outcomes.push("older");
    if (before && before.priceDate === date && before.unitCost.amount === cost && before.itemId === itemId && (!vendorItemId || before.vendorItemId === vendorItemId)) {
      return void outcomes.push("unchanged");
    }
    writes.push({
      handle,
      itemId,
      distributorHandle,
      vendorItemId: vendorItemId ?? (before?.itemId === itemId ? before.vendorItemId : undefined),
      unitCost: { amount: cost, currencyCode: "USD" },
      packSize: before?.packSize ?? 1,
      moq: before?.moq,
      priceSource: "invoice",
      priceDate: date ?? "",
      status: "active",
    });
    outcomes.push("write");
    // A code belongs to one offer (O1). When it was picked for another product before, that product's offer gives it up.
    if (vendorItemId) {
      for (const o of existing.values()) {
        if (o.handle !== handle && o.itemId !== itemId && codeOf(o) === vendorItemId && !seen.has(o.handle)) {
          writes.push({ ...o, vendorItemId: undefined });
        }
      }
    }
  });

  if (undecided) blockers.push(`${undecided} line${undecided === 1 ? "" : "s"} still need a product or Skip.`);
  return { writes: blockers.length ? [] : writes, outcomes, unitCosts: costs.unitCosts, blockers };
}

/**
 * A line with quantity 0 shipped nothing (out of stock or backordered), so its
 * printed price never becomes an offer and it needs no decision. An unread
 * quantity (null) is not treated as 0.
 */
export function isShipped(line: InvoiceLine): boolean {
  return line.quantity !== 0;
}

/**
 * Whether the printed amount is quantity × price, give or take the rounding of
 * a printed price. When it isn't, one of the three was misread. True when
 * there is nothing to compare.
 */
export function amountAgrees(line: InvoiceLine): boolean {
  if (line.quantity == null || line.unit_cost == null || line.line_total == null) return true;
  const off = BigInt(line.quantity) * toMicros(line.unit_cost) - toMicros(line.line_total);
  const allowed = 10_000n + BigInt(line.quantity) * 5_000n; // a cent, plus half a cent a unit
  return (off < 0n ? -off : off) <= allowed;
}

/* ------------------------------------------------------------------------ */
/* Review: what the screen shows for each line before the person decides.    */

export interface ReviewOptions {
  /** Lines read with less confidence than this are never pre-selected. */
  confidenceThreshold: number;
  /** A unit cost this far (as a fraction) from the store's current cost is flagged. */
  costTolerance: number;
}

export const DEFAULT_REVIEW: ReviewOptions = { confidenceThreshold: 0.8, costTolerance: 0.5 };

export interface ReviewCandidate {
  itemId: string;
  title: string;
  storeCost?: string;
}

export interface ReviewRow {
  lineIndex: number;
  match: MatchKind;
  candidates: ReviewCandidate[];
  /** The item to tick in advance, or null when the person has to choose. */
  preselect: string | null;
  unitCost: string | null;
  /** Plain-language reasons the line needs a look. Empty for a sure match. */
  flags: string[];
  /** False when nothing was shipped: the line is shown but never decided or saved. */
  shipped: boolean;
}

const SURE: MatchKind[] = ["barcode", "sku", "offer", "title_code"];
/** Sure without anyone looking: a code of the product itself, not one found in a title. */
const SURE_UNSEEN: MatchKind[] = ["barcode", "sku", "offer"];

export function reviewInvoice(
  invoice: InvoiceResult,
  distributorHandle: string,
  catalog: CatalogItem[],
  offers: KnownOffer[],
  options: ReviewOptions = DEFAULT_REVIEW,
  /** Products of other distributors, matched by code only. */
  others: CatalogItem[] = [],
): ReviewRow[] {
  const matcher = new Matcher(catalog, offers, others);
  const byId = new Map([...catalog, ...others].map((c) => [c.itemId, c]));
  const costs = landedUnitCosts(
    invoice.lines.map((l) => ({ unitPrice: l.unit_cost ?? "0", lineTotal: l.line_total, packSize: l.pack_size })),
    invoice.header.freight,
    invoice.adjustments.map((a) => a.amount ?? "0"),
  );

  return invoice.lines.map((line, i) => {
    if (!isShipped(line)) {
      return { lineIndex: i, match: "none" as MatchKind, candidates: [], preselect: null, unitCost: null, flags: [], shipped: false };
    }
    const r = matcher.match({ vendorItemId: line.vendor_item_id, barcode: line.barcode, description: line.description }, distributorHandle);
    const candidates = r.candidates.map((c) => ({ itemId: c.itemId, title: c.title, storeCost: byId.get(c.itemId)?.unitCost }));
    const unitCost = costs.unitCosts[i] ?? null;
    const flags: string[] = [];

    if (!r.candidates.length) flags.push("No product found");
    else if (r.ambiguous) flags.push(`${r.candidates.length} products fit`);
    else if (!SURE.includes(r.kind)) flags.push(r.kind === "title_code_near" ? "Item code is close, not exact" : "Matched on words only");
    if (!line.vendor_item_id && !line.barcode) flags.push("No item code read");
    if (line.confidence < options.confidenceThreshold) flags.push("Price or quantity hard to read");
    if (!amountAgrees(line)) flags.push("Quantity × price isn't the line's amount");
    if (line.pack_size && line.pack_size > 1 && unitCost != null) {
      flags.push(`Read as a price per pack of ${line.pack_size}, so unit cost is the price ÷ ${line.pack_size}`);
    }
    if (unitCost == null) flags.push("Free on this invoice, so it won't be costed");

    const only = candidates.length === 1 ? candidates[0]! : null;
    const store = only?.storeCost ? Number(only.storeCost) : 0;
    if (only && unitCost && store > 0 && Math.abs(Number(unitCost) - store) / store > options.costTolerance) {
      flags.push(`Cost ${unitCost} is far from the store's ${only.storeCost}`);
    }

    const sure = only && SURE.includes(r.kind) && !r.ambiguous;
    return { lineIndex: i, match: r.kind, candidates, preselect: sure && !flags.length ? only!.itemId : null, unitCost, flags, shipped: true };
  });
}

/**
 * What an invoice needs from outside the distributor's own products: barcodes
 * none of them has, and items this distributor sold before under a code on
 * the invoice. A product names one distributor in the store, but several sell it.
 */
export function lookupsBeyondCatalog(invoice: InvoiceResult, distributorHandle: string, catalog: CatalogItem[], offers: KnownOffer[]): { barcodes: string[]; itemIds: string[] } {
  const digits = (s: string) => s.replace(/\D/g, "");
  const codeOf = (s: string) => s.trim().toUpperCase();
  const have = new Set(catalog.flatMap((c) => [...c.barcodes.map(digits), ...(c.sku ? [c.sku.trim()] : [])]));
  const ids = new Set(catalog.map((c) => c.itemId));
  const lines = invoice.lines.filter(isShipped);
  const codes = new Set(lines.flatMap((l) => (l.vendor_item_id ? [codeOf(l.vendor_item_id)] : [])));
  return {
    // Shorter than 8 digits is no product barcode, only a scrap of one.
    barcodes: [...new Set(lines.map((l) => digits(l.barcode ?? "")))].filter((b) => b.length >= 8 && !have.has(b)),
    itemIds: [...new Set(offers.filter((o) => o.distributorHandle === distributorHandle && codes.has(codeOf(o.vendorItemId)) && !ids.has(o.itemId)).map((o) => o.itemId))],
  };
}

/**
 * A person's pick for one line of a bulk-loaded invoice: a variant id, or null
 * to skip it. Lines count from 0. `packSize` says how many of the item the
 * printed price buys, when the reader took a box for one piece (O6).
 */
export type BulkPick = { line: number; itemId: string | null; packSize?: number };

/** The invoice with the pack sizes a person gave. */
export function withPackSizes(invoice: InvoiceResult, picks: BulkPick[]): InvoiceResult {
  const sizes = new Map<number, number>();
  for (const p of picks) {
    if (p?.packSize === undefined) continue;
    if (!Number.isInteger(p.packSize) || p.packSize < 1) throw new Error(`Line ${p.line} needs a whole pack size of 1 or more.`);
    sizes.set(p.line, p.packSize);
  }
  return sizes.size ? { ...invoice, lines: invoice.lines.map((l, i) => (sizes.has(i) ? { ...l, pack_size: sizes.get(i)! } : l)) } : invoice;
}

/**
 * The decisions for an invoice loaded without the review screen: the lines
 * matched by barcode, SKU or a known item code take their match, a person's
 * picks come first, and every other shipped line is skipped and named in
 * `left` (O5). A title match is left too: on the screen a person sees it.
 */
export function bulkDecisions(rows: ReviewRow[], picks: BulkPick[] = []): { decisions: LineDecision[]; left: number[] } {
  if (!Array.isArray(picks)) throw new Error("`picks` must be a list.");
  const shipped = new Set(rows.filter((r) => r.shipped).map((r) => r.lineIndex));
  const picked = new Map<number, string | null>();
  for (const p of picks) {
    if (!shipped.has(p?.line)) throw new Error(`Line ${p?.line} isn't a shipped line of this invoice.`);
    if (picked.has(p.line)) throw new Error(`Line ${p.line} is picked twice.`);
    if (p.itemId !== null && !(typeof p.itemId === "string" && /^\d+$/.test(p.itemId))) throw new Error(`Line ${p.line} needs a variant id, or null to skip it.`);
    picked.set(p.line, p.itemId);
  }
  const left: number[] = [];
  const decisions = [...shipped].map((lineIndex) => {
    const pick = picked.get(lineIndex);
    const row = rows.find((r) => r.lineIndex === lineIndex)!;
    const itemId = pick !== undefined ? pick : SURE_UNSEEN.includes(row.match) ? row.preselect : null;
    if (!itemId && pick === undefined) left.push(lineIndex);
    return { lineIndex, itemId };
  });
  return { decisions, left };
}

/**
 * Whether subtotal, freight and invoice total agree. The total check compares
 * the lines with the subtotal only, so a misread freight would pass it and
 * still be spread over every cost. False when freight can't be checked.
 */
export function freightAgrees({ subtotal, freight, invoice_total: total }: InvoiceResult["header"]): boolean {
  if (subtotal == null) return total != null; // the total check used the total less freight
  if (total == null) return toMicros(freight ?? "0") === 0n;
  const off = toMicros(subtotal) + toMicros(freight ?? "0") - toMicros(total);
  return off <= 10_000n && off >= -10_000n;
}
