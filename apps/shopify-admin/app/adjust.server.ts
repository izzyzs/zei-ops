import {
  AdjustError,
  adjustStock,
  changeFromEntry,
  postAdjust,
  type AdjustInput,
  type AdjustResult,
  type AdjustStockReason,
  type LedgerEntry,
} from "@zei-ops/core";
import { findVariantsByCode, receivingLocation, shopifyInventory, stockLevels, variantTitles, type AdminGraphql } from "@zei-ops/adapter-shopify";
import { adjustment, appLedger } from "./ledger.server";
import { receivingConfig } from "./zei.server";

/**
 * The Adjust stock screen's server side (build step 5a). Every change goes
 * ledger first, then Shopify with the same key and the count the screen
 * showed, then confirmed (L2, R2). Shopify refuses a change if the count
 * moved since it was shown.
 */

export interface AdjustProduct {
  itemId: string;
  title: string;
  sku?: string;
  barcodes: string[];
  onHand: number | null;
  available: number | null;
  tracked: boolean;
}

export type AdjustAction =
  | { intent: "lookup"; code: string }
  | { intent: "product"; itemId: string }
  | { intent: "save"; id: string; itemId: string; mode: "count" | "change"; quantity: number; reason: AdjustStockReason; onHandShown: number; availableShown: number; note?: string }
  | { intent: "retry"; key: string };

/** Shopify only recognizes a repeated key for 24 hours; past 23, a retry could change stock twice. */
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

async function products(graphql: AdminGraphql, items: { itemId: string; title: string; sku?: string; barcodes: string[] }[]): Promise<AdjustProduct[]> {
  if (!items.length) return [];
  const location = await receivingLocation(graphql, receivingConfig.location());
  const stock = await stockLevels(graphql, location.id, items.map((i) => i.itemId));
  return items.map((i) => {
    const s = stock.get(i.itemId);
    return { ...i, onHand: s?.onHand ?? null, available: s?.available ?? null, tracked: s?.tracked ?? false };
  });
}

export async function runAdjust(ctx: { graphql: AdminGraphql; shop: string; staff: string }, a: AdjustAction) {
  const { graphql, shop } = ctx;
  if (a.intent === "lookup") {
    return { intent: a.intent, items: await products(graphql, await findVariantsByCode(graphql, a.code)) };
  }
  if (a.intent === "product") {
    const titles = await variantTitles(graphql, [a.itemId]);
    const title = titles.get(a.itemId);
    return { intent: a.intent, items: title ? await products(graphql, [{ itemId: a.itemId, title, barcodes: [] }]) : [] };
  }
  if (!ctx.staff) throw new AdjustError("Your Shopify sign-in didn't give a staff name. Reload the app.");
  const location = await receivingLocation(graphql, receivingConfig.location());
  const deps = { inventory: shopifyInventory(graphql, location.id), ledger: appLedger(shop, graphql) };
  let result: AdjustResult;
  let itemId: string;
  if (a.intent === "save") {
    const input: AdjustInput = {
      id: a.id,
      itemId: a.itemId,
      mode: a.mode,
      quantity: Number(a.quantity),
      reason: a.reason,
      onHandShown: Number(a.onHandShown),
      availableShown: Number(a.availableShown),
      enteredBy: ctx.staff,
      note: a.note,
    };
    itemId = a.itemId;
    result = await adjustStock(deps, input);
  } else {
    const row = await adjustment(shop, a.key);
    if (!row) throw new AdjustError("No such adjustment.");
    if (row.status !== "pending") {
      throw new AdjustError(row.status === "confirmed" ? "This change is already saved." : "Shopify refused this change, so it can't be retried. Enter it again.");
    }
    if (Date.now() - Date.parse(row.createdAt) > RETRY_WINDOW_MS) {
      throw new AdjustError(
        "This change is more than 23 hours old. Shopify only recognizes a repeated save for 24 hours, so a retry could change stock twice. Check the product's stock history in Admin, then enter the change again if it's missing.",
      );
    }
    const entry: LedgerEntry = {
      key: row.key,
      itemId: row.itemId,
      lotHandle: "",
      delta: row.delta,
      reason: row.reason as LedgerEntry["reason"],
      ...(row.enteredBy ? { enteredBy: row.enteredBy } : {}),
      ...(row.note ? { note: row.note } : {}),
      ...(row.changeFromQuantity !== null ? { changeFromQuantity: row.changeFromQuantity } : {}),
    };
    itemId = row.itemId;
    result = await postAdjust(deps, changeFromEntry(entry), entry);
  }
  // The product as it is now, so the screen shows the new count (or the moved one, after a refusal).
  const titles = await variantTitles(graphql, [itemId]);
  const [product] = await products(graphql, [{ itemId, title: titles.get(itemId) ?? itemId, barcodes: [] }]);
  return { intent: a.intent, result, product: product ?? null };
}
