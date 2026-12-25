import { describe, expect, it } from "vitest";
import { loadProductTags, quickAddHandle, shopifyProducts } from "./products";
import type { AdminGraphql } from "./setup/runSetup";

const product = { title: "Edge gel 4oz", vendor: "Acme Wholesale", barcode: "0123456", sku: "0123456", price: "6.99", cost: "2.50", tags: ["Edge Control"] };

/** Products by handle, like Shopify: productSet with a handle identifier upserts. Search (findByCode) can lag. */
function fake(opts: { publications?: { id: string; name: string }[]; failPublishOnce?: boolean } = {}) {
  const byHandle = new Map<string, any>();
  const calls: { name: string; vars: any }[] = [];
  let n = 0;
  let publishFails = opts.failPublishOnce ? 1 : 0;
  const graphql: AdminGraphql = async (query, vars: any) => {
    const name = /(?:query|mutation) (\w+)/.exec(query)![1]!;
    calls.push({ name, vars });
    switch (name) {
      case "QuickAddByHandle":
        return { productByIdentifier: byHandle.get(vars.handle) ?? null };
      case "QuickAddCreate": {
        const v = vars.input.variants[0];
        const prev = byHandle.get(vars.identifier.handle);
        const p = {
          id: prev?.id ?? `gid://shopify/Product/${++n}`,
          title: vars.input.title,
          variants: { nodes: [{ legacyResourceId: prev?.variants.nodes[0].legacyResourceId ?? String(5000 + n), sku: v.sku, barcodes: { nodes: v.barcodes } }] },
        };
        byHandle.set(vars.identifier.handle, p);
        return { productSet: { product: p, userErrors: [] } };
      }
      case "QuickAddPublications":
        return { publications: { nodes: opts.publications ?? [{ id: "gid://shopify/Publication/1", name: "Online Store" }, { id: "gid://shopify/Publication/2", name: "Point of Sale" }] } };
      case "QuickAddPublish":
        if (publishFails-- > 0) throw new Error("Injected");
        return { publishablePublish: { userErrors: [] } };
      case "QuickAddUnpublish":
        return { publishableUnpublish: { userErrors: [] } };
      case "VariantsByCode":
        return { productVariants: { nodes: [] } }; // search lags: never sees the new product
      case "QuickAddTags":
        return vars.after
          ? { productTags: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: ["Wigs"] } }
          : { productTags: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: ["Edge Control", "Braids"] } };
    }
    throw new Error(`Unexpected ${name}`);
  };
  return { graphql, calls, byHandle };
}

describe("Quick add on Shopify (N1)", () => {
  it("creates the product tracked, stocked at 0 at the receiving location, with barcode, SKU, price, cost and tags, and publishes it", async () => {
    const shop = fake();
    const store = shopifyProducts(shop.graphql, { locationId: "gid://shopify/Location/9", publications: ["Point of Sale", "online store"] });
    const item = await store.createProduct(product);
    expect(item).toEqual({ itemId: "5001", title: "Edge gel 4oz", sku: "0123456", barcodes: ["0123456"] });
    const set = shop.calls.find((c) => c.name === "QuickAddCreate")!.vars;
    expect(set.identifier).toEqual({ handle: "edge-gel-4oz-0123456" });
    expect(set.input).toMatchObject({ title: "Edge gel 4oz", vendor: "Acme Wholesale", status: "ACTIVE", tags: ["Edge Control"] });
    expect(set.input.variants[0]).toMatchObject({
      price: "6.99",
      sku: "0123456",
      barcodes: [{ value: "0123456" }],
      inventoryItem: { tracked: true, cost: "2.50" },
      inventoryQuantities: [{ locationId: "gid://shopify/Location/9", name: "available", quantity: 0 }],
    });
    expect(shop.calls.find((c) => c.name === "QuickAddPublish")!.vars.input).toEqual([
      { publicationId: "gid://shopify/Publication/2" },
      { publicationId: "gid://shopify/Publication/1" },
    ]);
    // No inventory mutation at all (R2): stock comes only from the count.
    expect(shop.calls.map((c) => c.name).filter((n) => /Adjust|Inventory/.test(n))).toEqual([]);
  });

  it("a retry while search still lags finds the first try's product by its handle and never makes a second one", async () => {
    const shop = fake({ failPublishOnce: true });
    const store = shopifyProducts(shop.graphql, { locationId: "loc", publications: ["Point of Sale"] });
    await expect(store.createProduct(product)).rejects.toThrow(/Injected/);
    const item = await store.createProduct(product);
    expect(item.itemId).toBe("5001");
    expect(shop.calls.filter((c) => c.name === "QuickAddCreate")).toHaveLength(1);
    expect(shop.byHandle.size).toBe(1);
  });

  it("refuses to touch a product with another barcode that holds the same handle", async () => {
    const shop = fake();
    shop.byHandle.set("edge-gel-4oz-0123456", { id: "p9", title: "Other", variants: { nodes: [{ legacyResourceId: "9", sku: "x", barcodes: { nodes: [{ value: "999" }] } }] } });
    const store = shopifyProducts(shop.graphql, { locationId: "loc", publications: [] });
    await expect(store.createProduct(product)).rejects.toThrow(/handle/);
    expect(shop.calls.some((c) => c.name === "QuickAddCreate")).toBe(false);
  });

  it("refuses a sales channel the store doesn't have, and skips publishing when none is configured", async () => {
    const bad = fake();
    await expect(shopifyProducts(bad.graphql, { locationId: "loc", publications: ["Wholesale"] }).createProduct(product)).rejects.toThrow(/sales channel/);
    const none = fake();
    await shopifyProducts(none.graphql, { locationId: "loc", publications: [] }).createProduct(product);
    expect(none.calls.some((c) => c.name === "QuickAddPublish")).toBe(false);
  });

  it("publishes on every sales channel except the ones left out, and takes it off those", async () => {
    const channels = [
      { id: "gid://shopify/Publication/1", name: "Online Store" },
      { id: "gid://shopify/Publication/2", name: "Point of Sale" },
      { id: "gid://shopify/Publication/3", name: "Shop" },
    ];
    const shop = fake({ publications: channels });
    await shopifyProducts(shop.graphql, { locationId: "loc", publications: ["*", "-online store"] }).createProduct(product);
    expect(shop.calls.find((c) => c.name === "QuickAddPublish")!.vars.input).toEqual([
      { publicationId: "gid://shopify/Publication/2" },
      { publicationId: "gid://shopify/Publication/3" },
    ]);
    expect(shop.calls.find((c) => c.name === "QuickAddUnpublish")!.vars.input).toEqual([{ publicationId: "gid://shopify/Publication/1" }]);
  });

  it("a retry that finds the first try's product by its barcode still sets its sales channels", async () => {
    const shop = fake({ failPublishOnce: true });
    const store = shopifyProducts(shop.graphql, { locationId: "loc", publications: ["*", "-Online Store"] });
    await expect(store.createProduct(product)).rejects.toThrow(/Injected/);
    await store.finishProduct(product);
    expect(shop.calls.filter((c) => c.name === "QuickAddPublish")).toHaveLength(2);
    expect(shop.calls.at(-1)!.vars).toEqual({ id: "gid://shopify/Product/1", input: [{ publicationId: "gid://shopify/Publication/2" }] });
  });

  it("leaves the sales channels of a product Quick add didn't make alone", async () => {
    const shop = fake();
    await shopifyProducts(shop.graphql, { locationId: "loc", publications: ["*", "-Online Store"] }).finishProduct(product);
    expect(shop.calls.map((c) => c.name)).toEqual(["QuickAddByHandle"]);
  });

  it("creates nothing when the channel to leave out is misspelled", async () => {
    const shop = fake();
    await expect(shopifyProducts(shop.graphql, { locationId: "loc", publications: ["*", "-Online Shop"] }).createProduct(product)).rejects.toThrow(/sales channel/);
    expect(shop.calls.some((c) => c.name === "QuickAddCreate" || c.name === "QuickAddPublish")).toBe(false);
  });

  it("handles from title and barcode", () => {
    expect(quickAddHandle("Edge Gel 4 oz.", "0123")).toBe("edge-gel-4-oz-0123");
    expect(quickAddHandle("!!!", "0123")).toBe("product-0123");
    expect(() => quickAddHandle("x", "--")).toThrow();
  });

  it("loads every product tag, page by page", async () => {
    expect(await loadProductTags(fake().graphql)).toEqual(["Edge Control", "Braids", "Wigs"]);
  });
});
