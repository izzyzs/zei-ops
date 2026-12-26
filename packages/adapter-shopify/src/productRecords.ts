/**
 * One product's offers, lots and prices, for the Product costs page, read
 * through the variant's own lists. Reads only.
 */

import type { ReceivingLot } from "@zei-ops/core";
import { offerFromFields, variantGid, type DistributorRecord, type StoredOffer } from "./offers";
import { lotFromFields } from "./receiving";
import { NAMESPACE } from "./setup/definitions";
import type { AdminGraphql } from "./setup/runSetup";

export interface ProductRecords {
  itemId: string;
  title: string;
  sku?: string;
  barcodes: string[];
  /** Selling price, in dollars. */
  price: string | null;
  /** Shopify's "Cost per item". */
  costPerItem: string | null;
  /** The store's calendar, for a price's age. */
  timeZone: string;
  offers: StoredOffer[];
  lots: ReceivingLot[];
}

const PRODUCT = `#graphql
  query ProductRecords($id: ID!) {
    shop { ianaTimezone }
    productVariant(id: $id) {
      legacyResourceId
      title
      sku
      price
      barcodes(first: 5) { nodes { value } }
      product { title }
      inventoryItem { unitCost { amount } }
    }
  }`;

const LIST = `#graphql
  query ProductRecordList($id: ID!, $key: String!, $after: String) {
    productVariant(id: $id) {
      metafield(namespace: "${NAMESPACE}", key: $key) {
        references(first: 50, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { ... on Metaobject { id handle fields { key value } } }
        }
      }
    }
  }`;

type Node = { id: string; handle: string; fields: { key: string; value: string | null }[] };

async function list(graphql: AdminGraphql, id: string, key: string): Promise<Node[]> {
  const out: Node[] = [];
  for (let after: string | null = null; ; ) {
    const refs: any = (await graphql(LIST, { id, key, after })).productVariant?.metafield?.references;
    if (!refs) return out;
    // An entry deleted in Admin can leave an empty node behind.
    out.push(...refs.nodes.filter((n: Partial<Node> | null) => n?.id));
    if (!refs.pageInfo.hasNextPage) return out;
    after = refs.pageInfo.endCursor;
  }
}

/** Null when the store has no such variant. */
export async function productRecords(graphql: AdminGraphql, itemId: string, distributors: DistributorRecord[]): Promise<ProductRecords | null> {
  const id = variantGid(itemId);
  const [head, offers, lots] = await Promise.all([graphql(PRODUCT, { id }), list(graphql, id, "supplier_offers"), list(graphql, id, "receiving_lots")]);
  const v: any = head.productVariant;
  if (!v) return null;
  const handles = new Map(distributors.map((d) => [d.id, d.handle]));
  const own = String(v.legacyResourceId);
  return {
    itemId: own,
    title: [v.product?.title, v.title && v.title !== "Default Title" ? v.title : null].filter(Boolean).join(" · "),
    sku: v.sku || undefined,
    barcodes: (v.barcodes?.nodes ?? []).map((b: { value: string }) => b.value).filter(Boolean),
    price: v.price ?? null,
    costPerItem: v.inventoryItem?.unitCost?.amount ?? null,
    timeZone: head.shop?.ianaTimezone || "UTC",
    // An entry can be re-pointed to another product in Admin and stay on this one's list.
    offers: offers.map((n) => offerFromFields(n.id, n.handle, n.fields, handles)).filter((o) => o.itemId === own),
    lots: lots
      .map((n) =>
        lotFromFields(
          n.handle,
          n.fields.map((f) => (f.key === "distributor" ? { ...f, reference: { handle: handles.get(f.value ?? "") } } : f)),
        ),
      )
      .filter((l) => l.itemId === own),
  };
}
