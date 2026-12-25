/**
 * Quick add on Shopify (Receive stock, flow step 4): the store's product
 * tags for the tag picker, and creating a new product with no stock.
 *
 * N1: at most one product per barcode. Core looks the barcode up before it
 * creates, and Shopify's search can lag a write by a moment, so the create
 * is also an upsert by a handle made from the title and the barcode: a retry
 * finds the product the first try made by that handle (read directly, not
 * through search) and never makes a second one. A handle held by a product
 * with another barcode is refused rather than overwritten.
 *
 * The product is created tracked, stocked at the receiving location with
 * quantity 0 (as Admin creates products); stock comes only from the count
 * that follows (R2). Nothing here changes inventory.
 */

import { slugify, type CatalogItem, type NewProduct, type ProductStore } from "@zei-ops/core";
import type { AdminGraphql } from "./setup/runSetup";
import { findVariantsByCode } from "./receiving";

const errors = (list: { message: string }[]) => list.map((e) => e.message).join("; ");

const TAGS = `#graphql
  query QuickAddTags($after: String) {
    productTags(first: 5000, after: $after) { pageInfo { hasNextPage endCursor } nodes }
  }`;

/** Every product tag in the store, for the tag picker. */
export async function loadProductTags(graphql: AdminGraphql): Promise<string[]> {
  const out: string[] = [];
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(TAGS, { after })).productTags;
    out.push(...(page.nodes as string[]));
    if (!page.pageInfo.hasNextPage) return out;
    after = page.pageInfo.endCursor;
  }
}

/** The handle Quick add gives a product: its title and barcode, so a retry finds the same one. */
export function quickAddHandle(title: string, barcode: string): string {
  const code = slugify(barcode);
  if (!code) throw new Error("The barcode has no letters or digits.");
  const name = slugify(title).slice(0, 200).replace(/-+$/, "");
  return name ? `${name}-${code}` : `product-${code}`;
}

const BY_HANDLE = `#graphql
  query QuickAddByHandle($handle: String!) {
    productByIdentifier(identifier: { handle: $handle }) {
      id
      title
      variants(first: 2) { nodes { legacyResourceId sku barcodes(first: 5) { nodes { value } } } }
    }
  }`;

const SET = `#graphql
  mutation QuickAddCreate($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
    productSet(input: $input, identifier: $identifier, synchronous: true) {
      product { id title variants(first: 1) { nodes { legacyResourceId sku barcodes(first: 5) { nodes { value } } } } }
      userErrors { field message code }
    }
  }`;

const PUBLISH = `#graphql
  mutation QuickAddPublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) { userErrors { field message } }
  }`;

const UNPUBLISH = `#graphql
  mutation QuickAddUnpublish($id: ID!, $input: [PublicationInput!]!) {
    publishableUnpublish(id: $id, input: $input) { userErrors { field message } }
  }`;

// APP: sales channels only, without the catalogs of markets and companies.
const PUBLICATIONS = `#graphql
  query QuickAddPublications { publications(first: 50, catalogType: APP) { nodes { id name } } }`;

function itemOf(product: any): CatalogItem {
  const v = product.variants.nodes[0];
  return {
    itemId: String(v.legacyResourceId),
    title: product.title,
    sku: v.sku || undefined,
    barcodes: (v.barcodes?.nodes ?? []).map((b: { value: string }) => b.value).filter(Boolean),
  };
}

export interface ShopifyProductsOptions {
  /** The receiving location, where the new product is stocked at 0. */
  locationId: string;
  /**
   * Sales channels to make the product available on, by name or id (deployment
   * config). "*" is every channel the store has, and "-Name" leaves one out,
   * e.g. ["*", "-Online Store"]. Empty: none.
   */
  publications: string[];
}

interface Channels {
  on: string[];
  off: string[];
}

/**
 * The configured sales channels as ids. Call it before creating the product:
 * a name the store doesn't have is refused, since a misspelled "-Name" must
 * not put the product on the channel it meant to leave out.
 */
async function resolveChannels(graphql: AdminGraphql, wanted: string[]): Promise<Channels> {
  if (!wanted.length) return { on: [], off: [] };
  const nodes: { id: string; name: string }[] = (await graphql(PUBLICATIONS)).publications.nodes;
  const idOf = (w: string) => {
    const hit = nodes.find((n) => n.id === w || n.name.toLowerCase() === w.toLowerCase());
    if (!hit) throw new Error(`The sales channel in config (${w}) isn't one of this store's channels: ${nodes.map((n) => n.name).join(", ")}.`);
    return hit.id;
  };
  const off = wanted.filter((w) => w.startsWith("-")).map((w) => idOf(w.slice(1).trim()));
  const listed = wanted.filter((w) => !w.startsWith("-")).flatMap((w) => (w === "*" ? nodes.map((n) => n.id) : [idOf(w)]));
  return { on: [...new Set(listed)].filter((id) => !off.includes(id)), off };
}

/**
 * Publishes a product on its sales channels, and takes it off the ones left
 * out, since a channel can be set to add every new product by itself. Both
 * change nothing when repeated, so a retry is safe.
 */
async function publish(graphql: AdminGraphql, productId: string, { on, off }: Channels): Promise<void> {
  const input = (list: string[]) => list.map((publicationId) => ({ publicationId }));
  if (off.length) {
    const r: any = (await graphql(UNPUBLISH, { id: productId, input: input(off) })).publishableUnpublish;
    if (r.userErrors.length) throw new Error(errors(r.userErrors));
  }
  if (on.length) {
    const r: any = (await graphql(PUBLISH, { id: productId, input: input(on) })).publishablePublish;
    if (r.userErrors.length) throw new Error(errors(r.userErrors));
  }
}

export function shopifyProducts(graphql: AdminGraphql, options: ShopifyProductsOptions): ProductStore {
  return {
    findByCode: (code) => findVariantsByCode(graphql, code),
    async createProduct(p: NewProduct): Promise<CatalogItem> {
      const channels = await resolveChannels(graphql, options.publications);
      const handle = quickAddHandle(p.title, p.barcode);
      const existing: any = (await graphql(BY_HANDLE, { handle })).productByIdentifier;
      if (existing) {
        const item = itemOf(existing);
        if (existing.variants.nodes.length !== 1 || !item.barcodes.includes(p.barcode)) {
          throw new Error(`Another product already uses the handle ${handle}. Change the title a little and try again.`);
        }
        // A previous try made it: make sure it is on its channels, and use it.
        await publish(graphql, existing.id, channels);
        return item;
      }
      const input = {
        title: p.title,
        handle,
        vendor: p.vendor,
        status: "ACTIVE",
        tags: p.tags,
        productOptions: [{ name: "Title", values: [{ name: "Default Title" }] }],
        variants: [
          {
            optionValues: [{ optionName: "Title", name: "Default Title" }],
            price: p.price,
            sku: p.sku,
            barcodes: [{ value: p.barcode }],
            inventoryItem: { tracked: true, cost: p.cost },
            // Stocked at the receiving location with nothing in it; the count adds the stock (N1, R2).
            inventoryQuantities: [{ locationId: options.locationId, name: "available", quantity: 0 }],
          },
        ],
      };
      const r: any = (await graphql(SET, { input, identifier: { handle } })).productSet;
      if (r.userErrors.length) throw new Error(errors(r.userErrors));
      await publish(graphql, r.product.id, channels);
      return itemOf(r.product);
    },
    async finishProduct({ title, barcode }) {
      // Only a product Quick add made has this handle.
      const made: any = (await graphql(BY_HANDLE, { handle: quickAddHandle(title, barcode) })).productByIdentifier;
      if (!made || !itemOf(made).barcodes.includes(barcode)) return;
      await publish(graphql, made.id, await resolveChannels(graphql, options.publications));
    },
  };
}
