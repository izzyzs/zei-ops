/**
 * What the Receive product panel shows for a scanned product (Receive stock,
 * flow step 3): its name and codes, Shopify's on-hand at the receiving
 * location, Shopify's "Cost per item", and this distributor's offer for it,
 * found through the variant's offer list, else by the offer handle made from
 * the variant. Reads only.
 */

import { offerHandle, type CatalogItem } from "@zei-ops/core";
import { offerFromFields, variantGid, type DistributorRecord, type StoredOffer } from "./offers";
import { NAMESPACE } from "./setup/definitions";
import type { AdminGraphql } from "./setup/runSetup";

export interface ReceivingProduct extends CatalogItem {
  /** Shopify's on-hand at the receiving location; null when the item isn't stocked there. */
  onHand: number | null;
  /** False when Shopify doesn't track stock for it (receiving refuses those). */
  tracked: boolean;
  /** Shopify's "Cost per item", if it has one. */
  shopifyCost?: string;
  /** This distributor's offer for the product, if it has one. */
  offer?: Pick<StoredOffer, "handle" | "vendorItemId" | "unitCost" | "priceDate">;
}

const PRODUCT = `#graphql
  query ReceivingProduct($id: ID!, $location: ID!) {
    productVariant(id: $id) {
      legacyResourceId
      title
      sku
      barcodes(first: 5) { nodes { value } }
      product { title }
      inventoryItem {
        tracked
        unitCost { amount }
        inventoryLevel(locationId: $location) { quantities(names: ["on_hand"]) { name quantity } }
      }
      offers: metafield(namespace: "${NAMESPACE}", key: "supplier_offers") {
        references(first: 50) { nodes { ... on Metaobject { id handle fields { key value } } } }
      }
    }
  }`;

const OFFER_BY_HANDLE = `#graphql
  query ReceivingOfferByHandle($handle: MetaobjectHandleInput!) {
    metaobjectByHandle(handle: $handle) { id handle fields { key value } }
  }`;

const money = (amount: string | number | undefined | null) => (amount === undefined || amount === null ? undefined : Number(amount).toFixed(2));

export async function receivingProduct(
  graphql: AdminGraphql,
  itemId: string,
  distributor: DistributorRecord,
  locationId: string,
): Promise<ReceivingProduct | null> {
  const v: any = (await graphql(PRODUCT, { id: variantGid(itemId), location: locationId })).productVariant;
  if (!v) return null;
  const distributors = new Map([[distributor.id, distributor.handle]]);
  const refs: any[] = v.offers?.references?.nodes ?? [];
  let offer: StoredOffer | undefined = refs
    .filter((n) => n?.id)
    .map((n) => offerFromFields(n.id, n.handle, n.fields, distributors))
    .find((o) => o.distributorHandle === distributor.handle && o.itemId === String(v.legacyResourceId));
  if (!offer) {
    const handle = offerHandle(distributor.handle, { itemId: String(v.legacyResourceId) });
    const n: any = (await graphql(OFFER_BY_HANDLE, { handle: { type: "supplier_offer", handle } })).metaobjectByHandle;
    if (n) offer = offerFromFields(n.id, n.handle, n.fields, distributors);
  }
  const level = v.inventoryItem?.inventoryLevel;
  return {
    itemId: String(v.legacyResourceId),
    title: [v.product?.title, v.title && v.title !== "Default Title" ? v.title : null].filter(Boolean).join(" · "),
    sku: v.sku || undefined,
    barcodes: (v.barcodes?.nodes ?? []).map((b: { value: string }) => b.value).filter(Boolean),
    tracked: !!v.inventoryItem?.tracked,
    onHand: level ? (level.quantities.find((q: { name: string }) => q.name === "on_hand")?.quantity ?? 0) : null,
    shopifyCost: money(v.inventoryItem?.unitCost?.amount),
    offer: offer
      ? { handle: offer.handle, vendorItemId: offer.vendorItemId, unitCost: { amount: money(offer.unitCost.amount)!, currencyCode: "USD" }, priceDate: offer.priceDate }
      : undefined,
  };
}
