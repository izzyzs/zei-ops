import {
  changeCost,
  closeInvoice,
  countHandle,
  openInvoice,
  quickAdd,
  type TagPick,
  quantityReceived,
  refreshLot,
  reopenInvoice,
  retryInput,
  saveCount,
  ReceivingError,
  type ReceivingCount,
  type ReceivingLot,
} from "@zei-ops/core";
import {
  findVariantsByCode,
  linkVariantLists,
  loadDistributors,
  loadProductTags,
  shopifyProducts,
  receivingLocation,
  receivingProduct,
  receivingRecords,
  shopifyInventory,
  type ReceivingProduct,
  type AdminGraphql,
  type DistributorRecord,
  type ReceivingRecords,
} from "@zei-ops/adapter-shopify";
import { appLedger, syncLotCosts, ledgerCountHandles, ledgerCountHandlesByPrefix, ledgerLotHandlesByPrefix } from "./ledger.server";
import { receivingConfig } from "./zei.server";

/**
 * Receive stock's saves (simplified Dec 16: receiving keeps the paper flow):
 * Open invoice, a count or correction with its cost, its Retry, a cost
 * change, Close and Reopen. Each calls the core sequence, then adds the offer
 * and lot to the variant's lists (step 5). Every one is safe to send again
 * with the same input. A closed invoice is completed, not locked: the same
 * saves work on it, and core logs each one (C5).
 */

/**
 * Shopify remembers an idempotency key for 24 hours. A count still pending
 * after that could add its stock a second time if retried, so Retry stops
 * short of it and asks a person to look.
 */
export const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

export type ReceivingAction =
  | {
      intent: "count";
      id: string;
      itemId: string;
      vendorItemId?: string;
      offerHandle?: string;
      kind: "count" | "correction";
      quantity: number;
      corrects?: string;
      cost?: string;
      shelfCount?: number;
      today: string;
    }
  | { intent: "retry"; countHandle: string; today: string }
  | { intent: "cost"; lotHandle: string; cost: string }
  | { intent: "close"; freight: string; invoiceDiscount?: string; confirmed: boolean }
  | { intent: "reopen" }
  | { intent: "lookup"; code: string }
  | { intent: "product"; itemId: string }
  | { intent: "tags" }
  | {
      intent: "quickAdd";
      id: string;
      barcode: string;
      title: string;
      price: string;
      cost: string;
      quantity: number;
      tags: TagPick[];
      today: string;
    };

export interface Context {
  graphql: AdminGraphql;
  shop: string;
  staff: string;
  receiptHandle: string;
}

/** A price as typed: 12, 12.5 or 12.50 → "12.50". */
export function normalizePrice(text: string): string {
  const t = text.trim().replace(/^\$/, "");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) throw new ReceivingError(`Type the price like 12.50 (got "${text}").`);
  return Number(t).toFixed(2);
}

function recordsFor(graphql: AdminGraphql, shop: string, distributor: DistributorRecord) {
  return receivingRecords(graphql, distributor, {
    ledgerCounts: (lot) => ledgerCountHandles(shop, lot),
    ledgerCountsByPrefix: (prefix) => ledgerCountHandlesByPrefix(shop, prefix),
    ledgerLotsByPrefix: (prefix) => ledgerLotHandlesByPrefix(shop, prefix),
  });
}

/** Open invoice (flow step 2): a new open receipt, or the existing one as it is (a closed one stays editable, C5). */
export async function openInvoiceFor(
  graphql: AdminGraphql,
  shop: string,
  staff: string,
  input: { distributorHandle: string; invoiceNumber: string; invoiceDate: string; firstScanFile?: string },
) {
  if (!staff) throw new ReceivingError("Your Shopify sign-in didn't give a staff name. Reload the app.");
  const distributor = (await loadDistributors(graphql)).find((d) => d.handle === input.distributorHandle);
  if (!distributor) throw new ReceivingError("Pick the distributor.");
  return openInvoice(recordsFor(graphql, shop, distributor), { ...input, by: staff, at: new Date().toISOString() });
}

export async function receivingRecordsFor(graphql: AdminGraphql, shop: string, receiptHandle: string) {
  const prefix = receiptHandle.startsWith("receipt-") ? receiptHandle.slice("receipt-".length) : "";
  const distributors = await loadDistributors(graphql);
  // The receipt's handle starts with its distributor's handle; take the longest that fits.
  const distributor = distributors
    .filter((d) => prefix.startsWith(`${d.handle}-`))
    .sort((a, b) => b.handle.length - a.handle.length)[0];
  if (!distributor) throw new ReceivingError("This invoice's distributor wasn't found.");
  const records = recordsFor(graphql, shop, distributor);
  const receipt = await records.getReceipt(receiptHandle);
  if (!receipt) throw new ReceivingError("No such invoice.");
  if (receipt.distributorHandle !== distributor.handle) throw new ReceivingError("This invoice's distributor doesn't match its handle.");
  return { records, receipt, distributor };
}

async function depsFor(ctx: Context) {
  const r = await receivingRecordsFor(ctx.graphql, ctx.shop, ctx.receiptHandle);
  const location = await receivingLocation(ctx.graphql, receivingConfig.location());
  return { ...r, locationId: location.id, inventory: shopifyInventory(ctx.graphql, location.id), ledger: appLedger(ctx.shop, ctx.graphql) };
}

/** Step 5, after a count or a cost: the offer and the lot on the variant's lists. */
async function linkLists(graphql: AdminGraphql, records: ReceivingRecords, lot: ReceivingLot) {
  const [offerId, lotId] = await Promise.all([
    lot.offerHandle ? records.idOf("supplier_offer", lot.offerHandle) : null,
    records.idOf("receiving_lot", lot.handle),
  ]);
  await linkVariantLists(graphql, lot.itemId, { offerId, lotId });
}

/**
 * After anything that can change a lot's unit cost (a cost change, Close,
 * a later edit that re-spreads freight, Reopen): the ledger's lots and
 * every sale that used them are re-costed to match, and Cost per item
 * follows (L6). The receiving save has already succeeded by now, so a
 * failure here is logged, not shown: running it again (any later save on
 * the invoice) puts it right, since it only changes lots that differ.
 */
async function recostReceipt(ctx: Context, records: ReceivingRecords) {
  try {
    await syncLotCosts(ctx.shop, ctx.graphql, await records.lotsForReceipt(ctx.receiptHandle));
  } catch (e) {
    console.error("Ledger re-cost after a receiving save failed", e);
  }
}

export async function runAction(ctx: Context, a: ReceivingAction) {
  const result = await runReceivingAction(ctx, a);
  if (["count", "retry", "cost", "close", "quickAdd", "reopen"].includes(a.intent)) {
    await recostReceipt(ctx, (await receivingRecordsFor(ctx.graphql, ctx.shop, ctx.receiptHandle)).records);
  }
  return result;
}

async function runReceivingAction(ctx: Context, a: ReceivingAction) {
  if (a.intent === "lookup" || a.intent === "product") {
    // Reads only: what the Receive product panel shows for a scan or a pick.
    const { distributor } = await receivingRecordsFor(ctx.graphql, ctx.shop, ctx.receiptHandle);
    const location = await receivingLocation(ctx.graphql, receivingConfig.location());
    const ids = a.intent === "lookup" ? (await findVariantsByCode(ctx.graphql, a.code)).map((i) => i.itemId) : [a.itemId];
    const items: ReceivingProduct[] = [];
    for (const id of ids) {
      const p = await receivingProduct(ctx.graphql, id, distributor, location.id);
      if (p) items.push(p);
    }
    return { intent: a.intent, items };
  }
  if (a.intent === "tags") {
    return { intent: a.intent, tags: await loadProductTags(ctx.graphql) };
  }
  if (!ctx.staff) throw new ReceivingError("Your Shopify sign-in didn't give a staff name. Reload the app.");
  const deps = await depsFor(ctx);
  const now = new Date().toISOString();

  switch (a.intent) {
    case "count": {
      const r = await saveCount(deps, {
        receiptHandle: ctx.receiptHandle,
        itemId: a.itemId,
        vendorItemId: a.vendorItemId,
        offerHandle: a.offerHandle,
        countHandle: countHandle(a.id),
        kind: a.kind,
        quantity: a.quantity,
        corrects: a.corrects,
        cost: a.cost === undefined || a.cost.trim() === "" ? undefined : normalizePrice(a.cost),
        enteredBy: ctx.staff,
        enteredAt: now,
        today: a.today,
        shelfCount: a.shelfCount,
      });
      if (r.count.status === "posted") await linkLists(ctx.graphql, deps.records, r.lot);
      return { intent: a.intent, count: r.count, lot: r.lot, offer: r.offer };
    }
    case "retry": {
      const count = await deps.records.getCount(a.countHandle);
      if (!count || count.receiptHandle !== ctx.receiptHandle) throw new ReceivingError("No such count on this invoice.");
      const lot = await deps.records.getLot(count.lotHandle);
      if (!lot) throw new ReceivingError("This count's product has no lot.");
      if (count.status === "pending" && Date.now() - Date.parse(count.enteredAt) > RETRY_WINDOW_MS) {
        throw new ReceivingError(
          "This count is more than 23 hours old. Shopify only recognizes a repeated save for 24 hours, so a retry could add its stock twice. Check the product's stock history in Admin before anything else is done with it.",
        );
      }
      const r = await saveCount(deps, retryInput(count, lot, a.today));
      if (r.count.status === "posted") await linkLists(ctx.graphql, deps.records, r.lot);
      return { intent: a.intent, count: r.count, lot: r.lot, offer: r.offer };
    }
    case "cost": {
      const r = await changeCost(deps, { receiptHandle: ctx.receiptHandle, lotHandle: a.lotHandle, cost: normalizePrice(a.cost), by: ctx.staff, at: now });
      await linkLists(ctx.graphql, deps.records, r.lot);
      return { intent: a.intent, lot: r.lot, offer: r.offer };
    }
    case "close": {
      const r = await closeInvoice(deps, {
        receiptHandle: ctx.receiptHandle,
        freight: normalizePrice(a.freight || "0"),
        invoiceDiscount: a.invoiceDiscount?.trim() ? normalizePrice(a.invoiceDiscount) : undefined,
        confirmed: a.confirmed,
        by: ctx.staff,
        at: now,
      });
      return { intent: a.intent, result: r };
    }
    case "quickAdd": {
      // N1: the barcode is looked up again before creating, and the create is an upsert by handle.
      const products = shopifyProducts(ctx.graphql, { locationId: deps.locationId, publications: receivingConfig.publications() });
      const r = await quickAdd(
        { ...deps, products },
        {
          receiptHandle: ctx.receiptHandle,
          vendorName: deps.distributor.name,
          barcode: a.barcode,
          title: a.title,
          price: normalizePrice(a.price),
          cost: normalizePrice(a.cost),
          quantity: a.quantity,
          tags: a.tags,
          existingTags: await loadProductTags(ctx.graphql),
          countHandle: countHandle(a.id),
          enteredBy: ctx.staff,
          enteredAt: now,
          today: a.today,
        },
      );
      if (r.count.status === "posted") await linkLists(ctx.graphql, deps.records, r.lot);
      return { intent: a.intent, item: r.item, created: r.created, count: r.count, lot: r.lot, offer: r.offer };
    }
    case "reopen": {
      const receipt = await reopenInvoice(deps.records, { receiptHandle: ctx.receiptHandle, by: ctx.staff, at: now });
      return { intent: a.intent, status: receipt.status };
    }
  }
}

/** How long Shopify's search may take to show a new count. */
const SEARCH_SETTLE_MS = 30 * 1000;

/**
 * Lots whose received quantity disagrees with their posted counts (R5), set
 * again from the counts. Two people counting the same product at the same
 * moment can each miss the other's count for a moment; this puts it right.
 * A lot changed in the last 30 seconds is left alone: a count posted since
 * then may not show in Shopify's search yet, and every posted count changes
 * its lot right after it is saved.
 */
export async function healLots(
  records: ReceivingRecords,
  receiptHandle: string,
  lots: ReceivingLot[],
  counts: ReceivingCount[],
): Promise<ReceivingLot[]> {
  const out: ReceivingLot[] = [];
  for (const lot of lots) {
    const mine = counts.filter((c) => c.lotHandle === lot.handle);
    const updated = records.lotUpdatedAt(lot.handle);
    const settled = !!updated && Date.now() - Date.parse(updated) > SEARCH_SETTLE_MS;
    if (quantityReceived(mine) === lot.quantityReceived || !settled) {
      out.push(lot);
      continue;
    }
    out.push(await refreshLot({ records }, { receiptHandle, lotHandle: lot.handle }));
  }
  return out;
}
