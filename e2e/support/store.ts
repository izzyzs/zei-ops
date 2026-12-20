import { gql, noUserErrors } from "./admin-api";
import { track } from "./cleanup";
import { env } from "./env";

/**
 * Test data and Shopify reads, written straight against the Admin API (never
 * through the app's adapter), so a bug in the app's Shopify code can't hide
 * itself from the checks. Every record a test makes is named with "E2E" and
 * the run id, so it's easy to find and clear on the dev store.
 */

/**
 * One distributor per run, so an earlier run's open invoices never look like
 * this run's (the look-alike invoice warning compares within a distributor).
 */
export const TEST_DISTRIBUTOR = {
  handle: `e2e-${env.runId().toLowerCase()}`,
  name: `E2E Distributor ${env.runId()}`,
};

export async function ensureTestDistributor(): Promise<string> {
  const defs = await gql(`#graphql
    query E2EDefinitions { metaobjectDefinitionByType(type: "distributor") { id } }`);
  if (!defs.metaobjectDefinitionByType) {
    throw new Error("The store has no zei-ops definitions yet. Open the app's Home on the dev store and run store setup first.");
  }
  const data = await gql(
    `#graphql
    mutation E2EDistributor($handle: String!, $name: String!) {
      metaobjectUpsert(handle: { type: "distributor", handle: $handle }, metaobject: { fields: [{ key: "name", value: $name }] }) {
        metaobject { id }
        userErrors { field message }
      }
    }`,
    TEST_DISTRIBUTOR,
  );
  noUserErrors(data.metaobjectUpsert, "distributor upsert");
  track({ kind: "metaobject", id: data.metaobjectUpsert.metaobject.id });
  return data.metaobjectUpsert.metaobject.id;
}

export async function receivingLocationId(): Promise<string> {
  const data = await gql(`#graphql
    query E2ELocations { locations(first: 20) { nodes { id name isActive } } }`);
  const active = data.locations.nodes.filter((l: any) => l.isActive);
  const wanted = env.location();
  const hit = wanted ? active.find((l: any) => l.name === wanted || l.id === wanted) : active.length === 1 ? active[0] : undefined;
  if (!hit) throw new Error(`Set ZEI_OPS_LOCATION: the store has ${active.length} active locations.`);
  return hit.id;
}

export interface TestProduct {
  productId: string;
  variantId: string;
  /** The variant's numeric id, as the app's records use it. */
  itemId: string;
  inventoryItemId: string;
  barcode: string;
  title: string;
}

/** A new tracked single-variant product, stocked at 0 at the receiving location. */
export async function createTestProduct(label: string, opts: { cost?: string; price?: string } = {}): Promise<TestProduct> {
  const run = env.runId();
  const barcode = `E2E${run}${Math.floor(Math.random() * 1e4).toString().padStart(4, "0")}`;
  const title = `E2E ${label} ${run}`;
  const locationId = await receivingLocationId();
  const data = await gql(
    `#graphql
    mutation E2EProduct($input: ProductSetInput!) {
      productSet(input: $input, synchronous: true) {
        product { id title variants(first: 1) { nodes { id legacyResourceId inventoryItem { id } } } }
        userErrors { field message }
      }
    }`,
    {
      input: {
        title,
        status: "DRAFT",
        tags: ["e2e-test"],
        productOptions: [{ name: "Title", values: [{ name: "Default Title" }] }],
        variants: [
          {
            optionValues: [{ optionName: "Title", name: "Default Title" }],
            price: opts.price ?? "9.99",
            sku: barcode,
            barcodes: [{ value: barcode }],
            inventoryItem: { tracked: true, cost: opts.cost ?? "2.00" },
            inventoryQuantities: [{ locationId, name: "available", quantity: 0 }],
          },
        ],
      },
    },
  );
  noUserErrors(data.productSet, "productSet");
  const p = data.productSet.product;
  const v = p.variants.nodes[0];
  track({ kind: "product", id: p.id, itemId: String(v.legacyResourceId) });
  await waitForBarcodeSearch(barcode, v.id);
  return { productId: p.id, variantId: v.id, itemId: String(v.legacyResourceId), inventoryItemId: v.inventoryItem.id, barcode, title };
}

/**
 * Barcode lookups go through Shopify's search index, which lags a new product
 * by a few seconds. Wait until the barcode finds it, as a scan would.
 */
async function waitForBarcodeSearch(barcode: string, variantId: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const data = await gql(
      `#graphql
      query E2EBarcode($q: String!) { productVariants(first: 5, query: $q) { nodes { id } } }`,
      { q: `barcode:${barcode}` },
    );
    if (data.productVariants.nodes.some((n: any) => n.id === variantId)) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Shopify's search still doesn't find barcode ${barcode} after 60 seconds.`);
}

/** On-hand at the receiving location, read from Shopify. */
export async function onHand(inventoryItemId: string): Promise<number> {
  const locationId = await receivingLocationId();
  const data = await gql(
    `#graphql
    query E2EOnHand($id: ID!, $location: ID!) {
      inventoryItem(id: $id) { inventoryLevel(locationId: $location) { quantities(names: ["on_hand"]) { name quantity } } }
    }`,
    { id: inventoryItemId, location: locationId },
  );
  const q = data.inventoryItem?.inventoryLevel?.quantities?.find((x: any) => x.name === "on_hand");
  if (!q) throw new Error(`No inventory level for ${inventoryItemId}`);
  return q.quantity;
}

export async function costPerItem(inventoryItemId: string): Promise<string | null> {
  const data = await gql(
    `#graphql
    query E2ECost($id: ID!) { inventoryItem(id: $id) { unitCost { amount } } }`,
    { id: inventoryItemId },
  );
  return data.inventoryItem?.unitCost?.amount ?? null;
}

export type Fields = Record<string, string | null>;

/** A metaobject's fields by key, or null when Shopify has no such entry. */
export async function metaobject(type: string, handle: string): Promise<(Fields & { _id: string }) | null> {
  const data = await gql(
    `#graphql
    query E2EMetaobject($type: String!, $handle: String!) {
      metaobjectByHandle(handle: { type: $type, handle: $handle }) { id fields { key value } }
    }`,
    { type, handle },
  );
  const m = data.metaobjectByHandle;
  if (!m) return null;
  return Object.assign({ _id: m.id as string }, Object.fromEntries(m.fields.map((f: any) => [f.key, f.value])));
}

/**
 * Every entry of a type whose field equals a value. The Admin search narrows
 * it (`fields.<key>:"<value>"`), then each entry is checked here too, so a
 * filter Shopify ignored can't let other entries through. Search is an index
 * and lags new entries: assert inside expect.poll / toPass, never once.
 */
export async function metaobjectsWhere(type: string, key: string, value: string) {
  const all = await metaobjects(type, `fields.${key}:"${value}"`);
  return all.filter((m) => m[key] === value);
}

async function metaobjects(type: string, query: string): Promise<(Fields & { _id: string; _handle: string })[]> {
  const out: (Fields & { _id: string; _handle: string })[] = [];
  let after: string | null = null;
  for (;;) {
    const data: any = await gql(
      `#graphql
      query E2EMetaobjects($type: String!, $query: String, $after: String) {
        metaobjects(type: $type, first: 250, query: $query, after: $after) {
          nodes { id handle fields { key value } }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { type, query, after },
    );
    for (const m of data.metaobjects.nodes) {
      out.push(Object.assign({ _id: m.id, _handle: m.handle }, Object.fromEntries(m.fields.map((f: any) => [f.key, f.value]))));
    }
    if (!data.metaobjects.pageInfo.hasNextPage) return out;
    after = data.metaobjects.pageInfo.endCursor;
  }
}

/** A money field's amount as a number (Shopify stores {"amount": "3.25", "currency_code": "USD"}). */
export function money(value: string | null | undefined): number | null {
  if (!value) return null;
  return Number(JSON.parse(value).amount);
}

/**
 * A stock change made straight in Shopify, as if someone edited on-hand in
 * Admin or POS (the app doesn't know about it until its nightly check).
 */
export async function adjustInShopify(product: TestProduct, delta: number): Promise<void> {
  const locationId = await receivingLocationId();
  const data = await gql(
    `#graphql
    mutation E2EDirectAdjust($input: InventoryAdjustQuantitiesInput!, $key: String!) {
      inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
        inventoryAdjustmentGroup { id }
        userErrors { field message }
      }
    }`,
    {
      key: `e2e-direct-${product.itemId}-${Date.now()}`,
      input: {
        name: "available",
        reason: "correction",
        referenceDocumentUri: `logistics://e2e/direct/${env.runId()}`,
        // Required since 2026-04; null skips the compare (a test product nobody else touches).
        changes: [{ inventoryItemId: product.inventoryItemId, locationId, delta, changeFromQuantity: null }],
      },
    },
  );
  noUserErrors(data.inventoryAdjustQuantities, "inventoryAdjustQuantities");
}
