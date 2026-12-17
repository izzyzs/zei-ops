import { describe, expect, it } from "vitest";
import type { DistributorRecord } from "./offers";
import { receivingProduct } from "./receivingProduct";
import type { AdminGraphql } from "./setup/runSetup";

const acme: DistributorRecord = { id: "gid://shopify/Metaobject/1", handle: "acme-wholesale", name: "Acme Wholesale" };
const other = "gid://shopify/Metaobject/2";

const offerNode = (id: string, handle: string, distributor: string, cost: string, code?: string) => ({
  id,
  handle,
  fields: [
    { key: "variant", value: "gid://shopify/ProductVariant/1001" },
    { key: "distributor", value: distributor },
    { key: "unit_cost", value: JSON.stringify({ amount: cost, currency_code: "USD" }) },
    { key: "price_date", value: "2026-12-01" },
    ...(code ? [{ key: "vendor_item_id", value: code }] : []),
  ],
});

function fake(opts: { offers?: unknown[]; byHandle?: unknown; tracked?: boolean; level?: boolean } = {}) {
  const calls: string[] = [];
  const graphql: AdminGraphql = async (query, vars: any) => {
    const name = /query (\w+)/.exec(query)![1]!;
    calls.push(name);
    if (name === "ReceivingProduct") {
      if (vars.id !== "gid://shopify/ProductVariant/1001") return { productVariant: null };
      return {
        productVariant: {
          legacyResourceId: "1001",
          title: "Default Title",
          sku: "0123",
          barcodes: { nodes: [{ value: "0123" }] },
          product: { title: "Edge brush" },
          inventoryItem: {
            tracked: opts.tracked ?? true,
            unitCost: { amount: "1.9" },
            inventoryLevel: opts.level === false ? null : { quantities: [{ name: "on_hand", quantity: 4 }] },
          },
          offers: opts.offers ? { references: { nodes: opts.offers } } : null,
        },
      };
    }
    if (name === "ReceivingOfferByHandle") return { metaobjectByHandle: vars.handle.handle === "acme-wholesale--v1001" ? (opts.byHandle ?? null) : null };
    throw new Error(name);
  };
  return { graphql, calls };
}

describe("receivingProduct", () => {
  it("finds this distributor's offer on the variant's list, with its code, and reads stock and Cost per item", async () => {
    const { graphql, calls } = fake({
      offers: [offerNode("o2", "northside--x1", other, "9.00"), offerNode("o1", "acme-wholesale--d8123", acme.id, "2.4", "D8123")],
    });
    const p = await receivingProduct(graphql, "1001", acme, "loc");
    expect(p).toMatchObject({
      itemId: "1001",
      title: "Edge brush",
      onHand: 4,
      tracked: true,
      shopifyCost: "1.90",
      offer: { handle: "acme-wholesale--d8123", vendorItemId: "D8123", unitCost: { amount: "2.40" } },
    });
    expect(calls).toEqual(["ReceivingProduct"]);
  });

  it("falls back to the offer handle made from the variant, and has no offer when there is none", async () => {
    const withHandle = fake({ byHandle: offerNode("o3", "acme-wholesale--v1001", acme.id, "3.00") });
    expect((await receivingProduct(withHandle.graphql, "1001", acme, "loc"))?.offer?.handle).toBe("acme-wholesale--v1001");
    const none = fake({ offers: [offerNode("o2", "northside--x1", other, "9.00")], level: false });
    const p = await receivingProduct(none.graphql, "1001", acme, "loc");
    expect(p?.offer).toBeUndefined();
    expect(p?.onHand).toBeNull();
  });

  it("returns null for an unknown variant", async () => {
    expect(await receivingProduct(fake().graphql, "999", acme, "loc")).toBeNull();
  });
});
