import {
  confirmPrice,
  countHandle,
  markPageDone,
  quantityReceived,
  receiveNotOnInvoice,
  refreshLot,
  retryInput,
  saveCount,
  ReceivingError,
  type CountTarget,
  type ReceivingCount,
  type ReceivingLot,
} from "@zei-ops/core";
import {
  findVariantsByCode,
  linkVariantLists,
  loadDistributors,
  receivingLocation,
  receivingRecords,
  shopifyInventory,
  type AdminGraphql,
  type ReceivingRecords,
} from "@zei-ops/adapter-shopify";
import { appLedger, ledgerCountHandles, ledgerCountHandlesByPrefix } from "./ledger.server";
import { receivingConfig } from "./zei.server";

/**
 * The receipt screen's saves (Receive stock, flow steps 3 to 5): a count or
 * correction, its Retry, Price OK, receiving a product that isn't on the
 * invoice, and Mark page done. Each calls the core sequence, then adds the
 * offer and lot to the variant's lists (step 5). Every one is safe to send
 * again with the same input.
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
      target: CountTarget;
      kind: "count" | "correction";
      quantity: number;
      corrects?: string;
      shelfCount?: number;
      today: string;
    }
  | { intent: "retry"; countHandle: string; today: string }
  | { intent: "price"; lineNumber: number; typedPrice?: string; today: string }
  | { intent: "decide"; itemId: string; price: string }
  | { intent: "page"; page: number }
  | { intent: "lookup"; code: string };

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

async function depsFor(ctx: Context) {
  const records0 = await receivingRecordsFor(ctx.graphql, ctx.shop, ctx.receiptHandle);
  const location = await receivingLocation(ctx.graphql, receivingConfig.location());
  return {
    records: records0.records,
    receipt: records0.receipt,
    inventory: shopifyInventory(ctx.graphql, location.id),
    ledger: appLedger(ctx.shop),
  };
}

export async function receivingRecordsFor(graphql: AdminGraphql, shop: string, receiptHandle: string) {
  const prefix = receiptHandle.startsWith("receipt-") ? receiptHandle.slice("receipt-".length) : "";
  const distributors = await loadDistributors(graphql);
  // The receipt's handle starts with its distributor's handle; take the longest that fits.
  const distributor = distributors
    .filter((d) => prefix.startsWith(`${d.handle}-`))
    .sort((a, b) => b.handle.length - a.handle.length)[0];
  if (!distributor) throw new ReceivingError("This receipt's distributor wasn't found.");
  const records = receivingRecords(graphql, distributor, {
    ledgerCounts: (lot) => ledgerCountHandles(shop, lot),
    ledgerCountsByPrefix: (prefix) => ledgerCountHandlesByPrefix(shop, prefix),
  });
  const receipt = await records.getReceipt(receiptHandle);
  if (!receipt) throw new ReceivingError("No such receipt.");
  if (receipt.distributorHandle !== distributor.handle) throw new ReceivingError("This receipt's distributor doesn't match its handle.");
  return { records, receipt, distributor };
}

/** Step 5, after a count or a price: the offer and the lot on the variant's lists. */
async function linkLists(graphql: AdminGraphql, records: ReceivingRecords, lot: ReceivingLot) {
  const [offerId, lotId] = await Promise.all([
    lot.offerHandle ? records.idOf("supplier_offer", lot.offerHandle) : null,
    records.idOf("receiving_lot", lot.handle),
  ]);
  await linkVariantLists(graphql, lot.itemId, { offerId, lotId });
}

export async function runAction(ctx: Context, a: ReceivingAction) {
  if (a.intent === "lookup") {
    return { intent: a.intent, items: await findVariantsByCode(ctx.graphql, a.code) };
  }
  if (!ctx.staff) throw new ReceivingError("Your Shopify sign-in didn't give a staff name. Reload the app.");
  const deps = await depsFor(ctx);
  if (deps.receipt.status !== "open") throw new ReceivingError("This receipt is finished.");
  const now = new Date().toISOString();

  switch (a.intent) {
    case "count": {
      const r = await saveCount(deps, {
        receiptHandle: ctx.receiptHandle,
        target: a.target,
        countHandle: countHandle(a.id),
        kind: a.kind,
        quantity: a.quantity,
        corrects: a.corrects,
        enteredBy: ctx.staff,
        enteredAt: now,
        today: a.today,
        shelfCount: a.shelfCount,
      });
      if (r.count.status === "posted") await linkLists(ctx.graphql, deps.records, r.lot);
      return { intent: a.intent, count: r.count, lot: r.lot };
    }
    case "retry": {
      const count = await deps.records.getCount(a.countHandle);
      if (!count || count.receiptHandle !== ctx.receiptHandle) throw new ReceivingError("No such count on this receipt.");
      const lot = await deps.records.getLot(count.lotHandle);
      if (!lot) throw new ReceivingError("This count's line has no lot.");
      if (count.status === "pending" && Date.now() - Date.parse(count.enteredAt) > RETRY_WINDOW_MS) {
        throw new ReceivingError(
          "This count is more than 23 hours old. Shopify only recognizes a repeated save for 24 hours, so a retry could add its stock twice. Check the product's stock history in Admin before anything else is done with it.",
        );
      }
      const r = await saveCount(deps, retryInput(count, lot, a.today));
      if (r.count.status === "posted") await linkLists(ctx.graphql, deps.records, r.lot);
      return { intent: a.intent, count: r.count, lot: r.lot };
    }
    case "price": {
      const r = await confirmPrice(deps, {
        receiptHandle: ctx.receiptHandle,
        lineNumber: a.lineNumber,
        typedPrice: a.typedPrice === undefined ? undefined : normalizePrice(a.typedPrice),
        by: ctx.staff,
        at: now,
        today: a.today,
      });
      await linkLists(ctx.graphql, deps.records, r.lot);
      return { intent: a.intent, lot: r.lot, offer: r.offer };
    }
    case "decide": {
      const r = await receiveNotOnInvoice(deps, {
        receiptHandle: ctx.receiptHandle,
        itemId: a.itemId,
        price: normalizePrice(a.price),
        decidedBy: ctx.staff,
        allowed: receivingConfig.notOnInvoiceDeciders(),
        at: now,
      });
      await linkLists(ctx.graphql, deps.records, r.lot);
      return { intent: a.intent, lot: r.lot, posted: r.posted, offer: r.offer };
    }
    case "page": {
      const receipt = await markPageDone(deps, { receiptHandle: ctx.receiptHandle, page: a.page, by: ctx.staff, at: now });
      return { intent: a.intent, pagesDone: receipt.pagesDone };
    }
  }
}

/** How long Shopify's search may take to show a new count. */
const SEARCH_SETTLE_MS = 30 * 1000;

/**
 * Lots whose received quantity disagrees with their posted counts (R5), set
 * again from the counts. Two people counting the same line at the same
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
