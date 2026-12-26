/**
 * Receive stock save sequences (docs/architecture.md, "Receive stock screen":
 * "What one count does, in order", "What Close does"; simplified Dec 16).
 * Each one is safe to repeat with the same input: every record write is an
 * upsert by handle or sets values, and every stock change carries an
 * idempotency key, so Retry repeats the whole sequence (R1, R3, R8).
 *
 * Order for a count: lot (one per product per invoice, C4), count as pending,
 * ledger entries as pending, shelf-count change, count change, count posted,
 * lot recomputed, ledger confirmed, offer. The ledger entries are written
 * before the stock changes they stand for (L2).
 *
 * Not here yet: the variant's offer and lot lists (the adapter), Cost per
 * item, the opening lot's first-delivery cost, and ledger re-costing at
 * Close. They belong to the screens and the ledger build.
 */

import { lotHandle, offerHandle, receiptHandle, shelfCountKey } from "./handles";
import { toMicros } from "./money";
import type { InventoryChange, InventoryStore, LedgerEntry, LedgerStore, RecordStore } from "./ports";
import {
  checkCorrection,
  checkPrice,
  checkReceivingChange,
  planClose,
  planReopen,
  quantityReceived,
  ReceivingError,
  shelfAdjustment,
  spreadLots,
  usd,
  type CloseInput,
  type CloseSummary,
} from "./receiving";
import type { HistoryEntry, Receipt, ReceivingCount, ReceivingLot, SupplierOffer } from "./types";

export interface ReceivingDeps {
  records: RecordStore;
  inventory: InventoryStore;
  ledger: LedgerStore;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function loadReceipt(records: RecordStore, handle: string): Promise<Receipt> {
  const receipt = await records.getReceipt(handle);
  if (!receipt) throw new ReceivingError(`No invoice ${handle}`);
  return receipt;
}

// ---------------------------------------------------------------- Open invoice

export interface OpenInvoiceInput {
  distributorHandle: string;
  invoiceNumber: string;
  invoiceDate: string; // YYYY-MM-DD
  firstScanFile?: string;
  by: string;
  at: string; // ISO date-time
}

export type OpenInvoiceResult = { receipt: Receipt; existed: boolean };

/**
 * Open invoice (flow step 2). Saves a new open receipt, or opens the one this
 * distributor and invoice number already have, as it is. Writes only the
 * receipt (R6).
 */
export async function openInvoice(records: RecordStore, input: OpenInvoiceInput): Promise<OpenInvoiceResult> {
  const invoiceNumber = input.invoiceNumber.trim();
  if (!invoiceNumber) throw new ReceivingError("Type the invoice number.");
  let handle: string;
  try {
    handle = receiptHandle(input.distributorHandle, invoiceNumber);
  } catch {
    throw new ReceivingError("Pick the distributor, and type an invoice number with at least one letter or digit.");
  }
  const invoiceDate = input.invoiceDate.trim();
  if (!DATE.test(invoiceDate) || Number.isNaN(Date.parse(invoiceDate))) {
    throw new ReceivingError("The invoice date must look like 2026-12-15.");
  }
  if (!input.by.trim()) throw new ReceivingError("No staff name came with your Shopify sign-in.");

  // The same invoice has one receipt. A closed one opens as it is: it can be edited, and edits are logged (C5).
  const existing = await records.getReceipt(handle);
  if (existing) return { receipt: existing, existed: true };
  const receipt: Receipt = {
    handle,
    distributorHandle: input.distributorHandle,
    invoiceNumber,
    invoiceDate,
    firstScanFile: input.firstScanFile,
    status: "open",
    startedBy: input.by.trim(),
    startedAt: input.at,
    history: [],
  };
  await records.upsertReceipt(receipt);
  return { receipt, existed: false };
}

// ---------------------------------------------------------------- Receive product

export interface CountInput {
  receiptHandle: string;
  /** The scanned product. */
  itemId: string;
  /**
   * The distributor's code for the product. Pass the code of the
   * distributor's existing offer for this product, when there is one, so the
   * count updates that offer and never makes a second one (O1).
   */
  vendorItemId?: string;
  /**
   * That offer's handle. An offer first saved without a code keeps its handle
   * when an invoice later gives it one, so the code alone may not find it (O1).
   */
  offerHandle?: string;
  /** Made on screen before the first attempt and reused by every retry. */
  countHandle: string;
  kind: "count" | "correction";
  quantity: number;
  corrects?: string;
  /**
   * Cost per unit from the invoice line. Required on a product's first count
   * on an invoice; when it differs from the lot's, the lot and offer take it.
   */
  cost?: string;
  enteredBy: string;
  enteredAt: string; // ISO date-time
  today: string; // YYYY-MM-DD, the store's date
  /** Optional, before a product's first count on this invoice: what is on the shelf now (R8). */
  shelfCount?: number;
}

export interface CountResult {
  count: ReceivingCount;
  lot: ReceivingLot;
  offer: OfferOutcome;
}

function newLot(receipt: Receipt, input: CountInput, cost: string): ReceivingLot {
  const vendorItemId = input.vendorItemId?.trim().toUpperCase() || undefined;
  if (input.offerHandle && !input.offerHandle.startsWith(`${receipt.distributorHandle}--`)) {
    throw new ReceivingError(`Offer ${input.offerHandle} isn't from this invoice's distributor`);
  }
  return {
    handle: lotHandle(receipt.distributorHandle, receipt.invoiceNumber, input.itemId),
    receiptHandle: receipt.handle,
    itemId: input.itemId.trim(),
    distributorHandle: receipt.distributorHandle,
    offerHandle: input.offerHandle ?? offerHandle(receipt.distributorHandle, { vendorItemId, itemId: input.itemId.trim() }),
    vendorItemId,
    enteredCost: usd(cost),
    // Until the invoice is closed, the unit cost is the cost as typed.
    unitCostPaid: usd(cost),
    quantityReceived: 0,
    dateReceived: input.today,
    invoiceNumber: receipt.invoiceNumber,
    receivedBy: input.enteredBy,
    status: receipt.status === "closed" ? "closed" : "open",
    source: "receiving",
    costBasis: "invoice",
  };
}

function sameCount(a: ReceivingCount, b: ReceivingCount): boolean {
  return a.lotHandle === b.lotHandle && a.kind === b.kind && a.quantity === b.quantity && a.corrects === b.corrects;
}

/**
 * The cost change, logged on the receipt before the lot takes it. A retry
 * finds the same change already logged as the lot's latest and doesn't log it twice.
 */
async function logCostChange(records: RecordStore, receipt: Receipt, entry: Extract<HistoryEntry, { what: "cost" }>): Promise<Receipt> {
  const latest = [...receipt.history].reverse().find((h) => h.what === "cost" && h.lotHandle === entry.lotHandle);
  if (latest && latest.what === "cost" && latest.old === entry.old && latest.new === entry.new) return receipt;
  const next = { ...receipt, history: [...receipt.history, entry] };
  await records.upsertReceipt(next);
  return next;
}

/** Save one count or correction. Call again with the same input to retry. */
export async function saveCount(deps: ReceivingDeps, input: CountInput): Promise<CountResult> {
  const { records, inventory } = deps;
  let receipt = await loadReceipt(records, input.receiptHandle);
  // A closed invoice is completed, not locked: the count is saved and logged (C5).
  if (input.kind === "count" && (!Number.isInteger(input.quantity) || input.quantity <= 0)) {
    throw new ReceivingError("A count is a whole number above 0.");
  }
  const cost = input.cost === undefined || input.cost.trim() === "" ? undefined : checkPrice(input.cost);
  const handle = lotHandle(receipt.distributorHandle, receipt.invoiceNumber, input.itemId);

  // Step 1: the product's lot on this invoice (C4), created by its first count.
  let lot = await records.getLot(handle);
  const lotCounts = lot ? await records.countsForLot(handle) : [];
  const otherCounts = lotCounts.filter((c) => c.handle !== input.countHandle);
  if (!lot) {
    if (input.kind === "correction") throw new ReceivingError("This product has no count on this invoice to correct.");
    if (!cost) throw new ReceivingError("Type the cost from the invoice line before saving the count.");
    lot = newLot(receipt, input, cost);
  } else if (lot.receiptHandle !== receipt.handle) {
    throw new ReceivingError(`Lot ${handle} belongs to another invoice.`);
  } else if (cost && (!lot.enteredCost || toMicros(lot.enteredCost.amount) !== toMicros(cost))) {
    receipt = await logCostChange(records, receipt, {
      what: "cost",
      lotHandle: handle,
      old: lot.enteredCost?.amount ?? "",
      new: cost,
      by: input.enteredBy,
      at: input.enteredAt,
    });
    lot = { ...lot, enteredCost: usd(cost), unitCostPaid: usd(cost) };
  }
  if (input.shelfCount !== undefined && lot.shelfCount === undefined) {
    if (otherCounts.length) throw new ReceivingError("A shelf count is entered before the product's first count on this invoice.");
    if (!Number.isInteger(input.shelfCount) || input.shelfCount < 0) {
      throw new ReceivingError("A shelf count is a whole number, 0 or more.");
    }
    // Kept on the lot, so a retry uses the same on-hand count it replaced (R8).
    lot = { ...lot, shelfCount: input.shelfCount, onHandBefore: await inventory.onHand(lot.itemId) };
  }
  await records.upsertLot(lot);

  // Step 2: the count, pending.
  const count: ReceivingCount = {
    handle: input.countHandle,
    receiptHandle: receipt.handle,
    lotHandle: lot.handle,
    kind: input.kind,
    quantity: input.quantity,
    corrects: input.corrects,
    enteredBy: input.enteredBy,
    enteredAt: input.enteredAt,
    status: "pending",
  };
  const saved = lotCounts.find((c) => c.handle === count.handle) ?? (await records.getCount(count.handle));
  if (saved && !sameCount(saved, count)) throw new ReceivingError(`Count ${count.handle} was already saved differently.`);
  let result: { count: ReceivingCount; lot: ReceivingLot };
  if (saved?.status === "posted") {
    result = await finishPosting(deps, receipt, lot, saved);
  } else {
    checkCorrection(count, lotCounts);
    if (!saved) await records.upsertCount(count);
    result = await postCount(deps, receipt, lot, saved ?? count);
  }
  if (receipt.status === "closed") {
    // C5: an edit to a completed invoice is logged, then its freight is spread again (C6).
    receipt = await logCountAfterClose(records, receipt, result.count, result.lot);
    result = { ...result, lot: await respread(records, receipt, result.lot.handle) };
  }
  // Step 5: the distributor's offer takes the lot's cost, unless it has a newer price (O2).
  const offer = await updateOffer(records, receipt, result.lot);
  // A new offer: write the lot again so the store can link it to the offer that now exists.
  if (offer === "created") await records.upsertLot(result.lot);
  return { ...result, offer };
}

/** Steps 2a to 4b for a pending count. */
async function postCount(
  deps: ReceivingDeps,
  receipt: Receipt,
  lot: ReceivingLot,
  count: ReceivingCount,
): Promise<{ count: ReceivingCount; lot: ReceivingLot }> {
  const { records, inventory, ledger } = deps;
  const others = (await records.countsForLot(lot.handle)).filter((c) => c.handle !== count.handle);
  // The shelf count is applied with the lot's first stock change, keyed by the lot so it happens once.
  const shelf = others.some((c) => c.status === "posted") ? null : shelfAdjustment(lot);
  const changes: InventoryChange[] = [];
  if (shelf) {
    changes.push({ itemId: lot.itemId, ...shelf, idempotencyKey: shelfCountKey(lot.handle), referenceId: lot.handle });
  }
  changes.push({
    itemId: lot.itemId,
    delta: count.quantity,
    reason: count.kind === "count" ? "received" : "correction",
    idempotencyKey: count.handle,
    referenceId: count.handle,
  });
  changes.forEach(checkReceivingChange);

  // Step 2a: ledger entries pending, before Shopify changes anything (L2).
  await ledger.writePending(changes.map((c) => ledgerEntry(c, lot)));
  // Steps 2b and 3: the stock changes.
  for (const change of changes) await inventory.adjust(change);
  // Step 4: the count is posted.
  const posted = { ...count, status: "posted" as const };
  await records.upsertCount(posted);
  return finishPosting(deps, receipt, lot, posted);
}

/** Steps 4a and 4b. Safe to repeat. */
async function finishPosting(
  deps: ReceivingDeps,
  receipt: Receipt,
  lot: ReceivingLot,
  count: ReceivingCount,
): Promise<{ count: ReceivingCount; lot: ReceivingLot }> {
  const updated = await recomputeLot(deps.records, receipt, lot);
  // The shelf entry was written with the lot's first posted count; confirming it again changes nothing.
  const keys = shelfAdjustment(lot) ? [shelfCountKey(lot.handle), count.handle] : [count.handle];
  await deps.ledger.confirm(keys);
  return { count, lot: updated };
}

function ledgerEntry(change: InventoryChange, lot: ReceivingLot): LedgerEntry {
  const entry: LedgerEntry = { key: change.idempotencyKey, itemId: change.itemId, lotHandle: lot.handle, delta: change.delta, reason: change.reason };
  // A count or correction goes into its lot, so the ledger needs the lot's cost and date (5a).
  if (change.idempotencyKey === change.referenceId && lot.unitCostPaid) {
    return { ...entry, unitCost: lot.unitCostPaid.amount, dateReceived: lot.dateReceived };
  }
  return entry;
}

/** R5: the lot's received quantity from its posted counts. Its status follows the receipt. */
async function recomputeLot(records: RecordStore, receipt: Receipt, lot: ReceivingLot): Promise<ReceivingLot> {
  const received = quantityReceived(await records.countsForLot(lot.handle));
  const next: ReceivingLot = { ...lot, quantityReceived: received, status: receipt.status === "closed" ? "closed" : "open" };
  if (next.quantityReceived !== lot.quantityReceived || next.status !== lot.status) await records.upsertLot(next);
  return next;
}

/**
 * C5: a count or correction saved on a closed invoice goes in its history,
 * with the lot's units before and after, who and when. A retry finds it
 * already logged by the count's handle and doesn't log it twice.
 */
async function logCountAfterClose(records: RecordStore, receipt: Receipt, count: ReceivingCount, lot: ReceivingLot): Promise<Receipt> {
  if (count.status !== "posted") return receipt;
  if (receipt.history.some((h) => h.what === "count" && h.countHandle === count.handle)) return receipt;
  const entry: HistoryEntry = {
    what: "count",
    lotHandle: lot.handle,
    countHandle: count.handle,
    kind: count.kind,
    old: lot.quantityReceived - count.quantity,
    new: lot.quantityReceived,
    by: count.enteredBy,
    at: count.enteredAt,
  };
  const next = { ...receipt, history: [...receipt.history, entry] };
  await records.upsertReceipt(next);
  return next;
}

/**
 * After an edit to a closed invoice: every lot's unit cost with the
 * receipt's freight and discount spread in again, and their offers (C6).
 * Sets values only, so it is safe to repeat. Returns the named lot.
 */
async function respread(records: RecordStore, receipt: Receipt, lotHandle: string): Promise<ReceivingLot> {
  const lots = await records.lotsForReceipt(receipt.handle);
  const changed = spreadLots(lots, receipt.freight?.amount ?? "0.00", receipt.invoiceDiscount?.amount ?? "0.00", "closed");
  for (const lot of changed) await records.upsertLot(lot);
  for (const lot of changed) if (lot.handle !== lotHandle) await updateOffer(records, receipt, lot);
  const all = lots.map((l) => changed.find((c) => c.handle === l.handle) ?? l);
  const mine = all.find((l) => l.handle === lotHandle);
  if (!mine) throw new ReceivingError(`No lot ${lotHandle} on this invoice`);
  return mine;
}

/**
 * created: the distributor had no offer for the product yet. free: the lot
 * cost $0 (free goods, decided Dec 18), which never changes an offer.
 */
export type OfferOutcome = "created" | "written" | "unchanged" | "older" | "free";

/**
 * The lot's unit cost → the distributor's offer, unless the offer has a newer
 * price (O2) or the lot is free goods: a $0 lot is what was paid for those
 * units, not the distributor's price, so the offer keeps its cost.
 */
async function updateOffer(records: RecordStore, receipt: Receipt, lot: ReceivingLot): Promise<OfferOutcome> {
  if (!lot.offerHandle || !lot.unitCostPaid) return "unchanged";
  if (toMicros(lot.unitCostPaid.amount) === 0n) return "free";
  const before = await records.getOffer(lot.offerHandle);
  if (before && before.priceDate > receipt.invoiceDate) return "older";
  const offer: SupplierOffer = {
    handle: lot.offerHandle,
    itemId: lot.itemId,
    distributorHandle: lot.distributorHandle,
    vendorItemId: lot.vendorItemId ?? before?.vendorItemId,
    unitCost: lot.unitCostPaid,
    packSize: before?.packSize ?? 1,
    moq: before?.moq,
    priceSource: "invoice",
    priceDate: receipt.invoiceDate,
    status: "active",
  };
  if (before && JSON.stringify(before) === JSON.stringify({ ...before, ...offer })) return "unchanged";
  await records.upsertOffer(offer);
  return before ? "written" : "created";
}

/**
 * A cost typed on a product already received on this invoice, without a new
 * count. Logged with who and when, open or closed (C5).
 */
export async function changeCost(
  deps: Pick<ReceivingDeps, "records">,
  input: { receiptHandle: string; lotHandle: string; cost: string; by: string; at: string },
): Promise<{ lot: ReceivingLot; offer: OfferOutcome }> {
  const { records } = deps;
  let receipt = await loadReceipt(records, input.receiptHandle);
  const cost = checkPrice(input.cost);
  const lot = await records.getLot(input.lotHandle);
  if (!lot || lot.receiptHandle !== receipt.handle) throw new ReceivingError(`No lot ${input.lotHandle} on this invoice`);
  if (lot.enteredCost && toMicros(lot.enteredCost.amount) === toMicros(cost)) {
    // A retry after a failure part way: finish the spread a closed invoice needs.
    const same = receipt.status === "closed" ? await respread(records, receipt, lot.handle) : lot;
    return { lot: same, offer: await updateOffer(records, receipt, same) };
  }
  receipt = await logCostChange(records, receipt, {
    what: "cost",
    lotHandle: lot.handle,
    old: lot.enteredCost?.amount ?? "",
    new: cost,
    by: input.by,
    at: input.at,
  });
  let next: ReceivingLot = { ...lot, enteredCost: usd(cost), unitCostPaid: usd(cost) };
  await records.upsertLot(next);
  // On a closed invoice the change is logged above, and freight is spread again (C5, C6).
  if (receipt.status === "closed") next = await respread(records, receipt, next.handle);
  return { lot: next, offer: await updateOffer(records, receipt, next) };
}

// ---------------------------------------------------------------- Close and Reopen

async function countsByLot(records: RecordStore, lots: ReceivingLot[]): Promise<Map<string, ReceivingCount[]>> {
  return new Map(await Promise.all(lots.map(async (l) => [l.handle, await records.countsForLot(l.handle)] as const)));
}

export type CloseResult =
  | { ok: false; reason: string; pendingCounts: string[] }
  | { ok: true; changed: boolean; receipt: Receipt; lots: ReceivingLot[]; summary: CloseSummary };

/**
 * Close invoice (flow step 5, C5, C6): the lots' unit costs with freight and
 * any invoice discount spread in, then the offers, then the receipt last, so
 * a failed Close is simply pressed again. No stock change.
 */
export async function closeInvoice(
  deps: Pick<ReceivingDeps, "records">,
  input: CloseInput & { receiptHandle: string },
): Promise<CloseResult> {
  const { records } = deps;
  const receipt = await loadReceipt(records, input.receiptHandle);
  const lots = await records.lotsForReceipt(receipt.handle);
  const plan = planClose(receipt, lots, await countsByLot(records, lots), input);
  if (!plan.ok) return plan;
  for (const lot of plan.lots) await records.upsertLot(lot);
  for (const lot of plan.lots) await updateOffer(records, plan.receipt, lot);
  if (plan.receipt !== receipt) await records.upsertReceipt(plan.receipt);
  const all = lots.map((l) => plan.lots.find((x) => x.handle === l.handle) ?? l);
  return { ok: true, changed: plan.changed, receipt: plan.receipt, lots: all, summary: plan.summary };
}

/** Reopen (flow step 6): the receipt first, then its lots. No stock or cost change (C5). */
export async function reopenInvoice(
  records: RecordStore,
  input: { receiptHandle: string; by: string; at: string },
): Promise<Receipt> {
  const receipt = await loadReceipt(records, input.receiptHandle);
  const lots = await records.lotsForReceipt(receipt.handle);
  const plan = planReopen(receipt, lots, input);
  if (plan.receipt !== receipt) await records.upsertReceipt(plan.receipt);
  for (const lot of plan.lots) await records.upsertLot(lot);
  return plan.receipt;
}

// ---------------------------------------------------------------- repair and retry

/**
 * R5 repair: sets a lot's received quantity from its counts again. The
 * screen calls it when a lot it shows disagrees with its posted counts,
 * which can happen when two people count the same product at the same
 * moment. It only sets values, so it is safe to repeat.
 */
export async function refreshLot(
  deps: Pick<ReceivingDeps, "records">,
  input: { receiptHandle: string; lotHandle: string },
): Promise<ReceivingLot> {
  const receipt = await loadReceipt(deps.records, input.receiptHandle);
  const lot = await deps.records.getLot(input.lotHandle);
  if (!lot || lot.receiptHandle !== receipt.handle) throw new ReceivingError(`No lot ${input.lotHandle} on this invoice`);
  return recomputeLot(deps.records, receipt, lot);
}

/** The input that retries a saved count exactly as it was first sent (Retry on a pending count). */
export function retryInput(count: ReceivingCount, lot: ReceivingLot, today: string): CountInput {
  return {
    receiptHandle: count.receiptHandle,
    itemId: lot.itemId,
    vendorItemId: lot.vendorItemId,
    offerHandle: lot.offerHandle,
    countHandle: count.handle,
    kind: count.kind,
    quantity: count.quantity,
    corrects: count.corrects,
    cost: lot.enteredCost?.amount,
    enteredBy: count.enteredBy,
    enteredAt: count.enteredAt,
    today,
  };
}
