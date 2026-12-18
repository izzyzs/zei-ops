/**
 * Reading the catalog for the request form's search copy: one product from a
 * products webhook, or every variant through a bulk operation (a large store
 * has tens of thousands, too many to page through each night). Read-only.
 */

import type { AdminGraphql } from "./setup/runSetup";

/** One variant as the search copy keeps it. Ids are numeric, without the GID prefix. */
export interface CatalogVariant {
  itemId: string;
  productId: string;
  title: string;
  variantTitle?: string;
  vendor?: string;
  barcode?: string;
  sku?: string;
  imageUrl?: string;
}

const numericId = (gidOrId: unknown) => String(gidOrId ?? "").split("/").pop()!.replace(/\D/g, "");
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
/** Shopify names the only variant of a single-variant product "Default Title". */
const variantTitle = (v: unknown) => {
  const t = text(v);
  return t && t !== "Default Title" ? t : undefined;
};

/**
 * The variants in a `products/create` or `products/update` webhook body.
 * Returns the product id and its variants; an archived or draft product is
 * still listed, since staff may still be asked for it.
 */
export function variantsFromProductWebhook(body: any): { productId: string; variants: CatalogVariant[] } {
  const productId = numericId(body?.admin_graphql_api_id ?? body?.id);
  if (!productId) throw new Error("Product webhook without a product id");
  const images = new Map<string, string>((body.images ?? []).map((i: any) => [String(i.id), i.src]));
  const productImage = text(body.image?.src) ?? text(body.images?.[0]?.src);
  const variants = (body.variants ?? []).map(
    (v: any): CatalogVariant => ({
      itemId: numericId(v.admin_graphql_api_id ?? v.id),
      productId,
      title: text(body.title) ?? "(no name)",
      variantTitle: variantTitle(v.title),
      vendor: text(body.vendor),
      barcode: text(v.barcode),
      sku: text(v.sku),
      imageUrl: (v.image_id && images.get(String(v.image_id))) || productImage,
    }),
  );
  return { productId, variants: variants.filter((v: CatalogVariant) => v.itemId) };
}

/** The product id in a `products/delete` webhook body. */
export function productIdFromDeleteWebhook(body: any): string {
  const id = numericId(body?.id);
  if (!id) throw new Error("Product delete webhook without an id");
  return id;
}

const BULK_QUERY = `{
  productVariants {
    edges { node {
      id title barcode sku
      image { url(transform: { maxWidth: 160 }) }
      product { id title vendor featuredMedia { preview { image { url(transform: { maxWidth: 160 }) } } } }
    } }
  }
}`;

const START = `#graphql
  mutation StartCatalogExport($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation { id status }
      userErrors { field message }
    }
  }`;

const POLL = `#graphql
  query CatalogExport($id: ID!) {
    node(id: $id) { ... on BulkOperation { id status errorCode objectCount url partialDataUrl } }
  }`;

export async function startCatalogExport(graphql: AdminGraphql): Promise<string> {
  const res: any = (await graphql(START, { query: BULK_QUERY })).bulkOperationRunQuery;
  if (res.userErrors.length) throw new Error(`Catalog export refused: ${res.userErrors.map((e: any) => e.message).join("; ")}`);
  return res.bulkOperation.id;
}

export type ExportState = { done: false } | { done: true; url: string | null };

/** Whether the export has finished; a finished export with no variants has no file (url null). */
export async function catalogExportState(graphql: AdminGraphql, id: string): Promise<ExportState> {
  const op: any = (await graphql(POLL, { id })).node;
  if (!op) throw new Error(`Catalog export ${id} not found`);
  if (op.status === "COMPLETED") return { done: true, url: op.url ?? null };
  if (op.status === "CREATED" || op.status === "RUNNING") return { done: false };
  throw new Error(`Catalog export ${op.status.toLowerCase()}${op.errorCode ? ` (${op.errorCode})` : ""}`);
}

/** One line of the export file, as a search-copy row. */
export function variantFromExportLine(line: string): CatalogVariant | null {
  if (!line.trim()) return null;
  const n = JSON.parse(line);
  const itemId = numericId(n.id);
  const productId = numericId(n.product?.id);
  if (!itemId || !productId) return null;
  return {
    itemId,
    productId,
    title: text(n.product?.title) ?? "(no name)",
    variantTitle: variantTitle(n.title),
    vendor: text(n.product?.vendor),
    barcode: text(n.barcode),
    sku: text(n.sku),
    imageUrl: text(n.image?.url) ?? text(n.product?.featuredMedia?.preview?.image?.url),
  };
}

/** Reads the export file line by line, in batches, without holding it all in memory. */
export async function* readCatalogExport(
  url: string,
  batchSize = 500,
  fetcher: (url: string) => Promise<{ ok: boolean; status: number; body: ReadableStream<Uint8Array> | null }> = fetch as never,
): AsyncGenerator<CatalogVariant[]> {
  const res = await fetcher(url);
  if (!res.ok || !res.body) throw new Error(`Catalog export download failed (${res.status})`);
  const decoder = new TextDecoder();
  let rest = "";
  let batch: CatalogVariant[] = [];
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = rest.split("\n");
    rest = done ? "" : lines.pop()!;
    for (const line of lines) {
      const v = variantFromExportLine(line);
      if (v) batch.push(v);
      if (batch.length >= batchSize) {
        yield batch;
        batch = [];
      }
    }
    if (done) break;
  }
  if (batch.length) yield batch;
}
