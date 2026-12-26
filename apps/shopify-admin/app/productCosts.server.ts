import { productCosts, todayIn, type CatalogItem, type ProductCosts } from "@zei-ops/core";
import {
  findVariantsByCode,
  loadDistributors,
  productRecords,
  receivingLocation,
  stockLevels,
  type AdminGraphql,
  type ProductRecords,
} from "@zei-ops/adapter-shopify";
import { ledgerFor } from "./ledger.server";
import { receivingConfig } from "./zei.server";

/** The Product costs page's server side. Reads Shopify and the cost ledger; never writes to either. */

export interface ProductCostsView extends ProductCosts, Pick<ProductRecords, "itemId" | "title" | "sku" | "price" | "costPerItem"> {
  onHand: number | null;
  /** Distributor names by handle. */
  names: Record<string, string>;
}

export type ProductCostsResult =
  | { kind: "none" }
  | { kind: "missing"; code: string }
  | { kind: "choices"; items: CatalogItem[] }
  | { kind: "product"; view: ProductCostsView };

export async function loadProductCosts(shop: string, graphql: AdminGraphql, ask: { item: string | null; code: string | null }): Promise<ProductCostsResult> {
  let itemId = ask.item?.trim() ?? "";
  const code = ask.code?.trim() ?? "";
  if (!itemId) {
    if (!code) return { kind: "none" };
    const items = await findVariantsByCode(graphql, code);
    if (!items.length) return { kind: "missing", code };
    if (items.length > 1) return { kind: "choices", items };
    itemId = items[0]!.itemId;
  }
  if (!/^\d+$/.test(itemId)) return { kind: "missing", code: itemId };

  const [distributors, location, ledger] = await Promise.all([
    loadDistributors(graphql),
    receivingLocation(graphql, receivingConfig.location()),
    ledgerFor(shop).load(itemId),
  ]);
  const [records, stock] = await Promise.all([
    productRecords(graphql, itemId, distributors, ledger?.lots.map((l) => l.lotHandle)),
    stockLevels(graphql, location.id, [itemId]),
  ]);
  if (!records) return { kind: "missing", code: itemId };
  const { title, sku, price, costPerItem, offers, lots, timeZone } = records;
  return {
    kind: "product",
    view: {
      itemId,
      title,
      sku,
      price,
      costPerItem,
      onHand: stock.get(itemId)?.onHand ?? null,
      names: Object.fromEntries(distributors.map((d) => [d.handle, d.name])),
      ...productCosts({ offers, lots, ledger, today: todayIn(timeZone) }),
    },
  };
}
