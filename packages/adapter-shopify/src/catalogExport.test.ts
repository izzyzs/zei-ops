import { describe, expect, it } from "vitest";
import { catalogExportState, productIdFromDeleteWebhook, readCatalogExport, startCatalogExport, variantFromExportLine, variantsFromProductWebhook } from "./catalogExport";
import type { AdminGraphql } from "./setup/runSetup";

describe("products webhooks", () => {
  it("reads each variant with its image, leaving out Shopify's Default Title", () => {
    const body = {
      id: 501,
      admin_graphql_api_id: "gid://shopify/Product/501",
      title: "Acme Rice Water Shampoo",
      vendor: "Northside Distributors",
      image: { src: "https://cdn/p.jpg" },
      images: [{ id: 9, src: "https://cdn/v.jpg" }],
      variants: [
        { id: 1001, admin_graphql_api_id: "gid://shopify/ProductVariant/1001", title: "Default Title", barcode: "0123", sku: "0123", image_id: null },
        { id: 1002, title: "16 oz", barcode: "", sku: null, image_id: 9 },
      ],
    };
    expect(variantsFromProductWebhook(body)).toEqual({
      productId: "501",
      variants: [
        { itemId: "1001", productId: "501", title: "Acme Rice Water Shampoo", variantTitle: undefined, vendor: "Northside Distributors", barcode: "0123", sku: "0123", imageUrl: "https://cdn/p.jpg" },
        { itemId: "1002", productId: "501", title: "Acme Rice Water Shampoo", variantTitle: "16 oz", vendor: "Northside Distributors", barcode: undefined, sku: undefined, imageUrl: "https://cdn/v.jpg" },
      ],
    });
  });

  it("reads a delete's product id, and refuses a body without one", () => {
    expect(productIdFromDeleteWebhook({ id: 501 })).toBe("501");
    expect(() => productIdFromDeleteWebhook({})).toThrow();
    expect(() => variantsFromProductWebhook({ variants: [] })).toThrow();
  });
});

describe("the nightly catalog export", () => {
  it("starts a bulk export and reports when it's done", async () => {
    const calls: string[] = [];
    let status = "RUNNING";
    const graphql: AdminGraphql = async (query, vars: any) => {
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)![1]!;
      calls.push(op);
      if (op === "StartCatalogExport") {
        expect(vars.query).toContain("productVariants");
        return { bulkOperationRunQuery: { bulkOperation: { id: "gid://shopify/BulkOperation/1", status: "CREATED" }, userErrors: [] } };
      }
      return { node: { id: vars.id, status, url: status === "COMPLETED" ? "https://storage/x.jsonl" : null } };
    };
    const id = await startCatalogExport(graphql);
    expect(await catalogExportState(graphql, id)).toEqual({ done: false });
    status = "COMPLETED";
    expect(await catalogExportState(graphql, id)).toEqual({ done: true, url: "https://storage/x.jsonl" });
    status = "FAILED";
    await expect(catalogExportState(graphql, id)).rejects.toThrow(/failed/);
    expect(calls.every((c) => c === "StartCatalogExport" || c === "CatalogExport")).toBe(true);
  });

  it("reads the export file in batches, across chunk boundaries", async () => {
    const line = (n: number) =>
      JSON.stringify({ id: `gid://shopify/ProductVariant/${n}`, title: "Default Title", barcode: `b${n}`, sku: null, image: null, product: { id: "gid://shopify/Product/9", title: "Gel", vendor: "Acme", featuredMedia: { preview: { image: { url: "https://cdn/g.jpg" } } } } });
    const file = [1, 2, 3, 4, 5].map(line).join("\n") + "\n";
    const bytes = new TextEncoder().encode(file);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 37) c.enqueue(bytes.slice(i, i + 37));
        c.close();
      },
    });
    const batches: string[][] = [];
    for await (const b of readCatalogExport("https://storage/x.jsonl", 2, async () => ({ ok: true, status: 200, body }))) batches.push(b.map((v) => v.itemId));
    expect(batches).toEqual([["1", "2"], ["3", "4"], ["5"]]);
    expect(variantFromExportLine(line(1))).toMatchObject({ productId: "9", title: "Gel", barcode: "b1", imageUrl: "https://cdn/g.jpg" });
    expect(variantFromExportLine("")).toBeNull();
  });
});
