import { describe, expect, it } from "vitest";
import type { SupplierOffer } from "@zei-ops/core";
import { loadCatalogForVendor, loadItemsByBarcode, loadOffers, writeOffers, type DistributorRecord } from "./offers";
import type { AdminGraphql } from "./setup/runSetup";

const acme: DistributorRecord = { id: "gid://shopify/Metaobject/1", handle: "acme-wholesale", name: "Acme Wholesale" };

/** In-memory stand-in for the metaobject and metafield endpoints the import uses. */
function fakeStore() {
  const objects = new Map<string, { id: string; handle: string; fields: { key: string; value: string | null }[] }>();
  const lists = new Map<string, string>();
  const calls: string[] = [];
  let n = 100;
  const graphql: AdminGraphql = async (query, vars: any) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)![1]!;
    calls.push(op);
    switch (op) {
      case "UpsertOffer": {
        const prev = objects.get(vars.handle);
        const o = { id: prev?.id ?? `gid://shopify/Metaobject/${++n}`, handle: vars.handle, fields: vars.fields };
        objects.set(vars.handle, o);
        return { metaobjectUpsert: { metaobject: { id: o.id, handle: o.handle }, userErrors: [] } };
      }
      case "Offers":
        return { metaobjects: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...objects.values()] } };
      case "VariantOfferLists":
        return { nodes: vars.ids.map((id: string) => ({ id, list: lists.has(id) ? { value: lists.get(id) } : null })) };
      case "SetVariantOfferLists":
        for (const m of vars.metafields) lists.set(m.ownerId, m.value);
        return { metafieldsSet: { userErrors: [] } };
      case "CatalogByVendor":
        return {
          products: {
            pageInfo: { hasNextPage: !vars.after, endCursor: "c1" },
            nodes: [
              {
                title: vars.after ? "Acme Snap Clips AW310" : "Acme Wide Tooth Comb AW101",
                variants: { nodes: [{ legacyResourceId: vars.after ? "310" : "101", sku: null, barcodes: { nodes: [{ value: "012345678905" }] }, inventoryItem: { unitCost: { amount: "1.25" } } }] },
              },
            ],
          },
        };
      default:
        throw new Error(`Unexpected operation ${op}`);
    }
  };
  return { graphql, objects, lists, calls };
}

const offer = (over: Partial<SupplierOffer> = {}): SupplierOffer => ({
  handle: "acme-wholesale--aw101",
  itemId: "101",
  distributorHandle: "acme-wholesale",
  vendorItemId: "AW101",
  unitCost: { amount: "1.25", currencyCode: "USD" },
  packSize: 1,
  priceSource: "invoice",
  priceDate: "2026-03-10",
  status: "active",
  ...over,
});

describe("writeOffers", () => {
  it("upserts by handle and adds the offer to the variant's list once, however often it runs", async () => {
    const s = fakeStore();
    await writeOffers(s.graphql, acme, [offer()]);
    await writeOffers(s.graphql, acme, [offer({ unitCost: { amount: "1.30", currencyCode: "USD" } })]);
    expect(s.objects.size).toBe(1);
    expect(JSON.parse(s.lists.get("gid://shopify/ProductVariant/101")!)).toEqual([s.objects.get("acme-wholesale--aw101")!.id]);
  });

  it("keeps offers from other distributors on the variant's list", async () => {
    const s = fakeStore();
    s.lists.set("gid://shopify/ProductVariant/101", JSON.stringify(["gid://shopify/Metaobject/9"]));
    await writeOffers(s.graphql, acme, [offer()]);
    expect(JSON.parse(s.lists.get("gid://shopify/ProductVariant/101")!)).toHaveLength(2);
  });

  it("O3: an import only writes offers and the variant offer list", async () => {
    const s = fakeStore();
    await writeOffers(s.graphql, acme, [offer(), offer({ handle: "acme-wholesale--aw205", itemId: "205", vendorItemId: "AW205" })]);
    expect(new Set(s.calls)).toEqual(new Set(["UpsertOffer", "VariantOfferLists", "SetVariantOfferLists"]));
  });

  it("O6: refuses a negative or malformed cost and reports it", async () => {
    const s = fakeStore();
    const r = await writeOffers(s.graphql, acme, [offer({ unitCost: { amount: "-1.00", currencyCode: "USD" } })]);
    expect(r.failed[0]!.error).toMatch(/bad unit cost/);
    expect(s.objects.size).toBe(0);
  });

  it("refuses an offer from another distributor", async () => {
    const s = fakeStore();
    const r = await writeOffers(s.graphql, acme, [offer({ distributorHandle: "northside" })]);
    expect(r.written).toEqual([]);
  });
});

describe("loadOffers and loadCatalogForVendor", () => {
  it("reads back what was written, for this distributor only", async () => {
    const s = fakeStore();
    await writeOffers(s.graphql, acme, [offer()]);
    s.objects.set("northside--aw101", { id: "gid://shopify/Metaobject/7", handle: "northside--aw101", fields: [] });
    const got = await loadOffers(s.graphql, acme);
    expect([...got.keys()]).toEqual(["acme-wholesale--aw101"]);
    expect(got.get("acme-wholesale--aw101")).toMatchObject({ itemId: "101", unitCost: { amount: "1.25" }, priceDate: "2026-03-10", distributorHandle: "acme-wholesale" });
  });

  it("pages through the vendor's products", async () => {
    const s = fakeStore();
    const items = await loadCatalogForVendor(s.graphql, "Acme Wholesale");
    expect(items.map((i) => i.itemId)).toEqual(["101", "310"]);
    expect(items[0]).toMatchObject({ barcodes: ["012345678905"], unitCost: "1.25" });
  });
});

describe("loadItemsByBarcode", () => {
  it("asks for 20 at a time and keeps exact matches only", async () => {
    const node = (id: string, sku: string, value: string) => ({ legacyResourceId: id, sku, barcodes: { nodes: [{ value }] }, title: "Default Title", product: { title: `Item ${id}` }, inventoryItem: { unitCost: null } });
    const queries: string[] = [];
    const graphql = async (_q: string, v: any) => {
      queries.push(v.query);
      return { productVariants: { pageInfo: { hasNextPage: false }, nodes: queries.length === 1 ? [node("1", "", "10000000"), node("2", "", "100000009"), node("3", "10000001", "")] : [] } };
    };
    const codes = Array.from({ length: 21 }, (_, i) => String(10000000 + i));
    expect((await loadItemsByBarcode(graphql as any, codes)).map((i) => [i.itemId, i.title])).toEqual([["1", "Item 1"], ["3", "Item 3"]]);
    expect(queries).toHaveLength(2);
  });
});
