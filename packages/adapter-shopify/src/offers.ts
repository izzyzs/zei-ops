/**
 * Reading the catalog and writing supplier offers (invoice import, function A).
 * The only place that knows the supplier_offer field keys and the variant list
 * metafield. Every write is an upsert by handle (O1, O4), and nothing here
 * touches inventory or lots (O3, R6).
 */

import type { CatalogItem, SupplierOffer } from "@zei-ops/core";
import type { AdminGraphql } from "./setup/runSetup";
import { NAMESPACE } from "./setup/definitions";

export const variantGid = (id: string) => `gid://shopify/ProductVariant/${id}`;
const numericId = (gid: string) => gid.slice(gid.lastIndexOf("/") + 1);

export interface DistributorRecord {
  id: string;
  handle: string;
  name: string;
}

export interface StoredOffer extends SupplierOffer {
  id: string;
}

const DISTRIBUTORS = `#graphql
  query Distributors($after: String) {
    metaobjects(type: "distributor", first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id handle name: field(key: "name") { value } }
    }
  }`;

export async function loadDistributors(graphql: AdminGraphql): Promise<DistributorRecord[]> {
  const out: DistributorRecord[] = [];
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(DISTRIBUTORS, { after })).metaobjects;
    for (const n of page.nodes) out.push({ id: n.id, handle: n.handle, name: n.name?.value ?? n.handle });
    if (!page.pageInfo.hasNextPage) return out;
    after = page.pageInfo.endCursor;
  }
}

const CATALOG = `#graphql
  query CatalogByVendor($query: String!, $after: String) {
    products(first: 100, after: $after, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes {
        title
        variants(first: 1) {
          nodes { legacyResourceId sku barcodes(first: 5) { nodes { value } } inventoryItem { unitCost { amount } } }
        }
      }
    }
  }`;

/**
 * Products whose Shopify Vendor is this distributor. Each store keeps one
 * distributor in Vendor, so this is the catalog an invoice is matched against.
 */
export async function loadCatalogForVendor(graphql: AdminGraphql, vendor: string): Promise<CatalogItem[]> {
  const query = `vendor:'${vendor.replace(/[\\']/g, "\\$&")}'`;
  const out: CatalogItem[] = [];
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(CATALOG, { query, after })).products;
    for (const p of page.nodes) {
      const v = p.variants.nodes[0];
      if (!v) continue;
      out.push({
        itemId: v.legacyResourceId,
        title: p.title,
        sku: v.sku || undefined,
        barcodes: v.barcodes.nodes.map((b: { value: string }) => b.value),
        unitCost: v.inventoryItem?.unitCost?.amount ?? undefined,
      });
    }
    if (!page.pageInfo.hasNextPage) return out;
    after = page.pageInfo.endCursor;
  }
}

const ITEM = `#graphql
  fragment ImportItem on ProductVariant {
    legacyResourceId sku barcodes(first: 5) { nodes { value } } title product { title } inventoryItem { unitCost { amount } }
  }`;

const ITEMS_BY_BARCODE = `${ITEM}
  query ItemsByBarcode($query: String!, $after: String) {
    productVariants(first: 100, after: $after, query: $query) { pageInfo { hasNextPage endCursor } nodes { ...ImportItem } }
  }`;

const ITEMS_BY_ID = `${ITEM}
  query ItemsById($ids: [ID!]!) { nodes(ids: $ids) { ...ImportItem } }`;

const importItem = (n: any): CatalogItem => ({
  itemId: String(n.legacyResourceId),
  title: [n.product?.title, n.title && n.title !== "Default Title" ? n.title : null].filter(Boolean).join(" · "),
  sku: n.sku || undefined,
  barcodes: n.barcodes.nodes.map((b: { value: string }) => b.value),
  unitCost: n.inventoryItem?.unitCost?.amount ?? undefined,
});

/**
 * Products with exactly one of these barcodes (as barcode or SKU), whoever
 * their Vendor is: a product bought from several distributors names only one.
 */
export async function loadItemsByBarcode(graphql: AdminGraphql, barcodes: string[]): Promise<CatalogItem[]> {
  const wanted = [...new Set(barcodes.map((b) => b.replace(/\D/g, "")).filter(Boolean))];
  const out = new Map<string, CatalogItem>();
  for (let i = 0; i < wanted.length; i += 20) {
    const some = new Set(wanted.slice(i, i + 20));
    const query = [...some].map((b) => `barcode:"${b}" OR sku:"${b}"`).join(" OR ");
    for (let after: string | null = null; ; ) {
      const page: any = (await graphql(ITEMS_BY_BARCODE, { query, after })).productVariants;
      for (const item of page.nodes.map(importItem) as CatalogItem[]) {
        if ((item.sku && some.has(item.sku)) || item.barcodes.some((b) => some.has(b.replace(/\D/g, "")))) out.set(item.itemId, item);
      }
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
    }
  }
  return [...out.values()];
}

/** These variants, for matching an invoice. Ones that are gone are left out. */
export async function loadItemsById(graphql: AdminGraphql, ids: string[]): Promise<CatalogItem[]> {
  const out: CatalogItem[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { nodes } = (await graphql(ITEMS_BY_ID, { ids: ids.slice(i, i + 100).map(variantGid) })) as { nodes: any[] };
    for (const n of nodes) if (n?.legacyResourceId) out.push(importItem(n));
  }
  return out;
}

const VARIANTS_EXIST = `#graphql
  query VariantsExist($ids: [ID!]!) {
    nodes(ids: $ids) { ... on ProductVariant { legacyResourceId } }
  }`;

/** The variant ids that exist, out of these. */
export async function existingVariants(graphql: AdminGraphql, ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { nodes } = (await graphql(VARIANTS_EXIST, { ids: ids.slice(i, i + 100).map(variantGid) })) as { nodes: ({ legacyResourceId?: string } | null)[] };
    for (const n of nodes) if (n?.legacyResourceId) out.push(String(n.legacyResourceId));
  }
  return out;
}

const OFFERS = `#graphql
  query Offers($after: String) {
    metaobjects(type: "supplier_offer", first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id handle fields { key value } }
    }
  }`;

export function offerFromFields(id: string, handle: string, fields: { key: string; value: string | null }[], distributors: Map<string, string>): StoredOffer {
  const f = new Map(fields.map((x) => [x.key, x.value]));
  const cost = JSON.parse(f.get("unit_cost") ?? '{"amount":"0"}');
  return {
    id,
    handle,
    itemId: numericId(f.get("variant") ?? ""),
    distributorHandle: distributors.get(f.get("distributor") ?? "") ?? "",
    vendorItemId: f.get("vendor_item_id") || undefined,
    unitCost: { amount: String(cost.amount), currencyCode: "USD" },
    packSize: f.get("pack_size") ? Number(f.get("pack_size")) : undefined,
    moq: f.get("moq") ? Number(f.get("moq")) : undefined,
    priceSource: (f.get("price_source") ?? "invoice") as SupplierOffer["priceSource"],
    priceDate: f.get("price_date") ?? "",
    status: (f.get("status") ?? "active") as SupplierOffer["status"],
  };
}

/** Every offer in the store, from every distributor given. */
export async function loadAllOffers(graphql: AdminGraphql, distributors: DistributorRecord[]): Promise<StoredOffer[]> {
  const byGid = new Map(distributors.map((d) => [d.id, d.handle]));
  const out: StoredOffer[] = [];
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(OFFERS, { after })).metaobjects;
    for (const n of page.nodes) out.push(offerFromFields(n.id, n.handle, n.fields, byGid));
    if (!page.pageInfo.hasNextPage) return out;
    after = page.pageInfo.endCursor;
  }
}

/** Every offer from one distributor, keyed by handle. */
export async function loadOffers(graphql: AdminGraphql, distributor: DistributorRecord): Promise<Map<string, StoredOffer>> {
  const offers = await loadAllOffers(graphql, [distributor]);
  return new Map(offers.filter((o) => o.handle.startsWith(`${distributor.handle}--`)).map((o) => [o.handle, o]));
}

export function offerFields(o: SupplierOffer, distributor: DistributorRecord) {
  if (o.distributorHandle !== distributor.handle) throw new Error(`Offer ${o.handle} is not from ${distributor.handle}`);
  if (!/^\d+\.\d{2}$/.test(o.unitCost.amount) || o.unitCost.currencyCode !== "USD") {
    throw new Error(`Offer ${o.handle} has a bad unit cost: ${o.unitCost.amount}`); // O6
  }
  const fields = [
    { key: "label", value: `${distributor.name} · ${o.vendorItemId ?? `variant ${o.itemId}`}` },
    { key: "variant", value: variantGid(o.itemId) },
    { key: "distributor", value: distributor.id },
    { key: "unit_cost", value: JSON.stringify({ amount: o.unitCost.amount, currency_code: "USD" }) },
    { key: "price_source", value: o.priceSource },
    { key: "price_date", value: o.priceDate },
    { key: "status", value: o.status },
  ];
  // Empty clears a code that moved to another product's offer.
  fields.push({ key: "vendor_item_id", value: o.vendorItemId ?? "" });
  if (o.packSize) fields.push({ key: "pack_size", value: String(o.packSize) });
  if (o.moq) fields.push({ key: "moq", value: String(o.moq) });
  return fields;
}

const UPSERT = `#graphql
  mutation UpsertOffer($handle: String!, $fields: [MetaobjectFieldInput!]!) {
    metaobjectUpsert(handle: { type: "supplier_offer", handle: $handle }, metaobject: { fields: $fields }) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

const VARIANT_LISTS = `#graphql
  query VariantOfferLists($ids: [ID!]!) {
    nodes(ids: $ids) { ... on ProductVariant { id list: metafield(namespace: "${NAMESPACE}", key: "supplier_offers") { value } } }
  }`;

const SET_LISTS = `#graphql
  mutation SetVariantOfferLists($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { userErrors { field message } }
  }`;

export interface WriteReport {
  written: { handle: string; id: string }[];
  failed: { handle: string; error: string }[];
}

/**
 * Upserts each offer by handle, then adds it to its variant's offer list if
 * it isn't there yet. Safe to retry: a second run writes the same values.
 */
export async function writeOffers(
  graphql: AdminGraphql,
  distributor: DistributorRecord,
  offers: SupplierOffer[],
): Promise<WriteReport> {
  const report: WriteReport = { written: [], failed: [] };
  const byVariant = new Map<string, string[]>();
  for (const o of offers) {
    try {
      const r = (await graphql(UPSERT, { handle: o.handle, fields: offerFields(o, distributor) })).metaobjectUpsert;
      if (r.userErrors.length) throw new Error(r.userErrors.map((e: { message: string }) => e.message).join("; "));
      report.written.push({ handle: o.handle, id: r.metaobject.id });
      byVariant.set(variantGid(o.itemId), [...(byVariant.get(variantGid(o.itemId)) ?? []), r.metaobject.id]);
    } catch (e) {
      report.failed.push({ handle: o.handle, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const variants = [...byVariant.keys()];
  for (let i = 0; i < variants.length; i += 25) {
    const ids = variants.slice(i, i + 25);
    const nodes = (await graphql(VARIANT_LISTS, { ids })).nodes as { id: string; list: { value: string } | null }[];
    const metafields = nodes.flatMap((n) => {
      const have: string[] = n.list ? JSON.parse(n.list.value) : [];
      const add = (byVariant.get(n.id) ?? []).filter((id) => !have.includes(id));
      return add.length
        ? [{ ownerId: n.id, namespace: NAMESPACE, key: "supplier_offers", type: "list.metaobject_reference", value: JSON.stringify([...have, ...add]) }]
        : [];
    });
    if (!metafields.length) continue;
    const r = (await graphql(SET_LISTS, { metafields })).metafieldsSet;
    if (r.userErrors.length) {
      report.failed.push({ handle: "(variant offer lists)", error: r.userErrors.map((e: { message: string }) => e.message).join("; ") });
    }
  }
  return report;
}
