/**
 * Receive stock save sequences (docs/architecture.md, "What one count does,
 * in order", "What Price OK does"). Each one is safe to repeat with the same
 * input: every record write is an upsert by handle and every stock change
 * carries an idempotency key, so Retry repeats the whole sequence (R1, R3, R8).
 *
 * Order for a count: lot (first count only), count as pending (or held),
 * ledger entries as pending, shelf-count change, count change, count posted,
 * lot recomputed, ledger confirmed. The ledger entries are written before the
 * stock changes they stand for (L2).
 *
 * Not here yet: the variant's offer and lot lists, Cost per item, the opening
 * lot's first-delivery cost (steps 4b, 5 and 6) and ledger re-costing. They
 * belong to the screens and the ledger build.
 */

import { notOnInvoiceLotHandle, lotHandle, offerHandle, shelfCountKey } from "./handles";
import type { InventoryChange, InventoryStore, LedgerEntry, LedgerStore, RecordStore } from "./ports";
import {
  canMarkPageDone,
  checkCorrection,
  checkPrice,
  checkReceivingChange,
  isDecided,
  isOnInvoice,
  lotStatus,
  quantityReceived,
  ReceivingError,
  shelfAdjustment,
  unitCostFor,
} from "./receiving";
import type { Receipt, ReceiptLine, ReceivingCount, ReceivingLot, SupplierOffer } from "./types";

export interface ReceivingDeps {
  records: RecordStore;
  inventory: InventoryStore;
  ledger: LedgerStore;
}

/** The invoice line being counted, or a scanned product that isn't on the invoice. */
export type CountTarget = { lineNumber: number } | { notOnInvoice: string };

export interface CountInput {
  receiptHandle: string;
  target: CountTarget;
  /** Made on screen before the first attempt and reused by every retry. */
  countHandle: string;
  kind: "count" | "correction";
  quantity: number;
  corrects?: string;
  enteredBy: string;
  enteredAt: string; // ISO date-time
  today: string; // YYYY-MM-DD, the store's date
  /** Optional, before a line's first count: what is on the shelf now (R8). */
  shelfCount?: number;
}

export interface CountResult {
  count: ReceivingCount;
  lot: ReceivingLot;
}

async function loadReceipt(records: RecordStore, handle: string): Promise<Receipt> {
  const receipt = await records.getReceipt(handle);
  if (!receipt) throw new ReceivingError(`No receipt ${handle}`);
  return receipt;
}

function findLine(receipt: Receipt, lineNumber: number): ReceiptLine & { itemId: string } {
  const line = receipt.lines.find((l) => l.lineNumber === lineNumber);
  if (!line) throw new ReceivingError(`The invoice has no line ${lineNumber}`);
  if (!line.itemId) throw new ReceivingError(`Line ${lineNumber} isn't matched to a product`);
  return line as ReceiptLine & { itemId: string };
}

function targetLotHandle(receipt: Receipt, target: CountTarget): string {
  return "lineNumber" in target
    ? lotHandle(receipt.distributorHandle, receipt.invoiceNumber, target.lineNumber)
    : notOnInvoiceLotHandle(receipt.distributorHandle, receipt.invoiceNumber, target.notOnInvoice);
}

/** A lot as made the first time a count or Price OK touches its line. */
function newLot(receipt: Receipt, target: CountTarget, by: string, today: string): ReceivingLot {
  const base = {
    handle: targetLotHandle(receipt, target),
    receiptHandle: receipt.handle,
    distributorHandle: receipt.distributorHandle,
    quantityReceived: 0,
    dateReceived: today,
    invoiceNumber: receipt.invoiceNumber,
    receivedBy: by,
    source: "receiving" as const,
    costBasis: "invoice" as const,
  };
  if ("notOnInvoice" in target) {
    return { ...base, itemId: target.notOnInvoice, quantityInvoiced: 0, status: "not_on_invoice" };
  }
  const line = findLine(receipt, target.lineNumber);
  const vendorItemId = line.vendorItemId?.trim().toUpperCase() || undefined;
  return {
    ...base,
    lineNumber: line.lineNumber,
    page: line.page,
    itemId: line.itemId,
    vendorItemId,
    offerHandle: offerHandle(receipt.distributorHandle, { vendorItemId, itemId: line.itemId }),
    quantityInvoiced: line.quantityInvoiced,
    invoicePrice: line.price === null ? undefined : { amount: checkPrice(line.price), currencyCode: "USD" },
    // Until the price is confirmed, the cost comes from the price as read.
    unitCostPaid: line.price === null ? undefined : { amount: unitCostFor(receipt, line.price), currencyCode: "USD" },
    status: "open",
  };
}

function sameCount(a: ReceivingCount, b: ReceivingCount): boolean {
  return a.lotHandle === b.lotHandle && a.kind === b.kind && a.quantity === b.quantity && a.corrects === b.corrects;
}

/** Save one count or correction. Call again with the same input to retry. */
export async function saveCount(deps: ReceivingDeps, input: CountInput): Promise<CountResult> {
  const { records, inventory } = deps;
  const receipt = await loadReceipt(records, input.receiptHandle);
  const handle = targetLotHandle(receipt, input.target);
  if (input.kind === "count" && (!Number.isInteger(input.quantity) || input.quantity <= 0)) {
    throw new ReceivingError("A count is a whole number above 0.");
  }

  // Step 1: the line's lot, on its first touch.
  let lot = await records.getLot(handle);
  const lotCounts = lot ? await records.countsForLot(handle) : [];
  const otherCounts = lotCounts.filter((c) => c.handle !== input.countHandle);
  if (!lot) {
    if (input.kind === "correction") throw new ReceivingError("There is no count on this line to correct.");
    lot = newLot(receipt, input.target, input.enteredBy, input.today);
  }
  if (input.shelfCount !== undefined && lot.shelfCount === undefined) {
    if (otherCounts.length) throw new ReceivingError("A shelf count is entered before the line's first count.");
    if (!Number.isInteger(input.shelfCount) || input.shelfCount < 0) {
      throw new ReceivingError("A shelf count is a whole number, 0 or more.");
    }
    // Kept on the lot, so a retry uses the same on-hand count it replaced (R8).
    lot = { ...lot, shelfCount: input.shelfCount, onHandBefore: await inventory.onHand(lot.itemId) };
  }
  if (isOnInvoice(lot) && !lot.unitCostPaid) {
    throw new ReceivingError("This line's price couldn't be read. Enter the price from the page first.");
  }
  await records.upsertLot(lot);

  // Step 2: the count, pending (or held for an undecided product not on the invoice, C3).
  const count: ReceivingCount = {
    handle: input.countHandle,
    receiptHandle: receipt.handle,
    lotHandle: lot.handle,
    kind: input.kind,
    quantity: input.quantity,
    corrects: input.corrects,
    enteredBy: input.enteredBy,
    enteredAt: input.enteredAt,
    status: isDecided(lot) ? "pending" : "held",
  };
  const saved = lotCounts.find((c) => c.handle === count.handle) ?? (await records.getCount(count.handle));
  if (saved && !sameCount(saved, count)) throw new ReceivingError(`Count ${count.handle} was already saved differently.`);
  if (saved?.status === "posted") return finishPosting(deps, receipt, lot, saved);
  if (saved?.status === "held" && count.status === "held") return { count: saved, lot };
  checkCorrection(count, lotCounts);
  await records.upsertCount(saved ? { ...saved, status: count.status } : count);
  if (count.status === "held") return { count, lot };

  return postCount(deps, receipt, lot, { ...(saved ?? count), status: "pending" });
}

/** Steps 2b to 4b for a pending count. */
async function postCount(
  deps: ReceivingDeps,
  receipt: Receipt,
  lot: ReceivingLot,
  count: ReceivingCount,
): Promise<CountResult> {
  const { records, inventory, ledger } = deps;
  const others = (await records.countsForLot(lot.handle)).filter((c) => c.handle !== count.handle);
  // The shelf count is applied with the line's first stock change, keyed by the lot so it happens once.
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

  // Step 2b: ledger entries pending, before Shopify changes anything (L2).
  await ledger.writePending(changes.map((c) => ledgerEntry(c, lot.handle)));
  // Steps 2a and 3: the stock changes.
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
): Promise<CountResult> {
  const updated = await recomputeLot(deps.records, receipt, lot);
  // The shelf entry was written with the line's first posted count; confirming it again changes nothing.
  const keys = shelfAdjustment(lot) ? [shelfCountKey(lot.handle), count.handle] : [count.handle];
  await deps.ledger.confirm(keys);
  return { count, lot: updated };
}

function ledgerEntry(change: InventoryChange, lotHandle: string): LedgerEntry {
  return { key: change.idempotencyKey, itemId: change.itemId, lotHandle, delta: change.delta, reason: change.reason };
}

/** R5 and C1: the lot's received quantity from its posted counts, and its status from that. */
async function recomputeLot(records: RecordStore, receipt: Receipt, lot: ReceivingLot): Promise<ReceivingLot> {
  const received = quantityReceived(await records.countsForLot(lot.handle));
  const next = { ...lot, quantityReceived: received };
  next.status = lotStatus(next, receipt.status);
  await records.upsertLot(next);
  return next;
}

export type OfferOutcome = "written" | "older" | "no_invoice_date";

/** Confirmed price → the distributor's offer, unless the offer has a newer price (O2). */
async function updateOffer(records: RecordStore, receipt: Receipt, lot: ReceivingLot): Promise<OfferOutcome> {
  if (!receipt.invoiceDate) return "no_invoice_date";
  const handle = lot.offerHandle!;
  const before = await records.getOffer(handle);
  if (before && before.priceDate > receipt.invoiceDate) return "older";
  const offer: SupplierOffer = {
    handle,
    itemId: lot.itemId,
    distributorHandle: lot.distributorHandle,
    vendorItemId: lot.vendorItemId,
    unitCost: lot.unitCostPaid!,
    packSize: before?.packSize ?? 1,
    moq: before?.moq,
    priceSource: "invoice",
    priceDate: receipt.invoiceDate,
    status: "active",
  };
  await records.upsertOffer(offer);
  return "written";
}

export interface PriceInput {
  receiptHandle: string;
  lineNumber: number;
  /** The price written on the page, when it differs from the one read. The paper wins. */
  typedPrice?: string;
  by: string;
  at: string;
  today: string;
}

/** Price OK, or a price typed from the page. Re-costing posted counts in the ledger comes with the ledger. */
export async function confirmPrice(
  deps: ReceivingDeps,
  input: PriceInput,
): Promise<{ lot: ReceivingLot; offer: OfferOutcome }> {
  const { records } = deps;
  const receipt = await loadReceipt(records, input.receiptHandle);
  const target = { lineNumber: input.lineNumber };
  findLine(receipt, input.lineNumber);
  const lot = (await records.getLot(targetLotHandle(receipt, target))) ?? newLot(receipt, target, input.by, input.today);
  const price = input.typedPrice ?? lot.invoicePrice?.amount;
  if (price === undefined) throw new ReceivingError("The price couldn't be read. Type the price from the page.");
  const confirmed: ReceivingLot = {
    ...lot,
    confirmedPrice: { amount: checkPrice(price), currencyCode: "USD" },
    priceConfirmedBy: input.by,
    priceConfirmedAt: input.at,
    unitCostPaid: { amount: unitCostFor(receipt, price), currencyCode: "USD" },
    costBasis: "invoice",
  };
  await records.upsertLot(confirmed);
  const offer = await updateOffer(records, receipt, confirmed);
  return { lot: await recomputeLot(records, receipt, confirmed), offer };
}

export interface NotOnInvoiceDecision {
  receiptHandle: string;
  itemId: string;
  price: string;
  decidedBy: string;
  /** Who may decide, from deployment config (C3). */
  allowed: string[];
  at: string;
}

/**
 * C3: a person named in deployment config receives a product that wasn't on
 * the invoice, at the price they enter. That posts its held counts. Call
 * again to retry.
 */
export async function receiveNotOnInvoice(
  deps: ReceivingDeps,
  input: NotOnInvoiceDecision,
): Promise<{ lot: ReceivingLot; posted: string[]; offer: OfferOutcome }> {
  const { records } = deps;
  if (!input.allowed.includes(input.decidedBy)) {
    throw new ReceivingError(`${input.decidedBy} can't receive products that aren't on the invoice.`);
  }
  const receipt = await loadReceipt(records, input.receiptHandle);
  const handle = targetLotHandle(receipt, { notOnInvoice: input.itemId });
  const lot = await records.getLot(handle);
  if (!lot) throw new ReceivingError("This product hasn't been counted on this receipt.");
  const price = checkPrice(input.price);
  const decided: ReceivingLot = {
    ...lot,
    offerHandle: lot.offerHandle ?? offerHandle(receipt.distributorHandle, { itemId: lot.itemId }),
    confirmedPrice: lot.confirmedPrice ?? { amount: price, currencyCode: "USD" },
    priceConfirmedBy: lot.priceConfirmedBy ?? input.decidedBy,
    priceConfirmedAt: lot.priceConfirmedAt ?? input.at,
    unitCostPaid: lot.unitCostPaid ?? { amount: price, currencyCode: "USD" },
  };
  await records.upsertLot(decided);
  const offer = await updateOffer(records, receipt, decided);

  const posted: string[] = [];
  let current = decided;
  for (const count of await records.countsForLot(handle)) {
    if (count.status === "posted") continue;
    const pending = { ...count, status: "pending" as const };
    await records.upsertCount(pending);
    current = (await postCount(deps, receipt, current, pending)).lot;
    posted.push(count.handle);
  }
  return { lot: await recomputeLot(records, receipt, current), posted, offer };
}

/** Mark page done: a record of who and when. It closes nothing, and marking a page twice keeps the first. */
export async function markPageDone(
  deps: Pick<ReceivingDeps, "records">,
  input: { receiptHandle: string; page: number; by: string; at: string },
): Promise<Receipt> {
  const { records } = deps;
  const receipt = await loadReceipt(records, input.receiptHandle);
  if (receipt.pagesDone.some((p) => p.page === input.page)) return receipt;
  const lots = await records.lotsForReceipt(receipt.handle);
  const counts = new Map(await Promise.all(lots.map(async (l) => [l.handle, await records.countsForLot(l.handle)] as const)));
  if (!canMarkPageDone(receipt, input.page, lots, counts)) {
    throw new ReceivingError(`Every product on page ${input.page} needs a count first.`);
  }
  const next = { ...receipt, pagesDone: [...receipt.pagesDone, { page: input.page, by: input.by, at: input.at }] };
  await records.upsertReceipt(next);
  return next;
}

/**
 * R5 repair: sets a lot's received quantity and status from its counts again.
 * The screen calls it when a lot it shows disagrees with its posted counts,
 * which can happen when two people count the same line at the same moment.
 * It only sets values, so it is safe to repeat.
 */
export async function refreshLot(
  deps: Pick<ReceivingDeps, "records">,
  input: { receiptHandle: string; lotHandle: string },
): Promise<ReceivingLot> {
  const receipt = await loadReceipt(deps.records, input.receiptHandle);
  const lot = await deps.records.getLot(input.lotHandle);
  if (!lot || lot.receiptHandle !== receipt.handle) throw new ReceivingError(`No lot ${input.lotHandle} on this receipt`);
  return recomputeLot(deps.records, receipt, lot);
}

/** The input that retries a saved count exactly as it was first sent (Retry on a pending count). */
export function retryInput(count: ReceivingCount, lot: ReceivingLot, today: string): CountInput {
  return {
    receiptHandle: count.receiptHandle,
    target: lot.lineNumber !== undefined ? { lineNumber: lot.lineNumber } : { notOnInvoice: lot.itemId },
    countHandle: count.handle,
    kind: count.kind,
    quantity: count.quantity,
    corrects: count.corrects,
    enteredBy: count.enteredBy,
    enteredAt: count.enteredAt,
    today,
  };
}
