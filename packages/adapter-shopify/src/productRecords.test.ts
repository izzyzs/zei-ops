import { describe, expect, it } from "vitest";
import type { DistributorRecord } from "./offers";
import { productRecords } from "./productRecords";
import type { AdminGraphql } from "./setup/runSetup";

const acme: DistributorRecord = { id: "gid://shopify/Metaobject/1", handle: "acme-wholesale", name: "Acme Wholesale" };
const usd = (amount: string) => JSON.stringify({ amount, currency_code: "USD" });
const variant = (id: string) => ({ key: "variant", value: `gid://shopify/ProductVariant/${id}` });
const from = { key: "distributor", value: acme.id };
const offer = (handle: string, itemId = "1001") => ({ id: `o-${handle}`, handle, fields: [variant(itemId), from, { key: "unit_cost", value: usd("2.4") }, { key: "price_date", value: "2026-12-01" }] });
const lot = (handle: string) => ({
  id: `l-${handle}`,
  handle,
  fields: [variant("1001"), from, { key: "quantity_received", value: "6" }, { key: "unit_cost_paid", value: usd("2.45") }, { key: "date_received", value: "2026-12-02" }],
});

function fake(lists: Record<string, unknown[][]>, stored: { handle: string }[] = []) {
  const queries: string[] = [];
  const graphql: AdminGraphql = async (query, vars: any) => {
    queries.push(query);
    if (query.includes("query ProductRecords(")) {
      if (vars.id !== "gid://shopify/ProductVariant/1001") return { shop: {}, productVariant: null };
      return {
        shop: { ianaTimezone: "America/Chicago" },
        productVariant: {
          legacyResourceId: "1001",
          title: "Default Title",
          sku: "0123",
          price: "4.99",
          barcodes: { nodes: [{ value: "0123" }] },
          product: { title: "Edge brush" },
          inventoryItem: { unitCost: { amount: "2.45" } },
        },
      };
    }
    if (query.includes("query ProductRecordsByHandle(")) {
      return Object.fromEntries(Object.entries<any>(vars).map(([k, h]) => [k.replace("h", "m"), stored.find((n) => n.handle === h.handle) ?? null]));
    }
    const pages = lists[vars.key];
    if (!pages || !vars.id.endsWith("/1001")) return { productVariant: vars.id.endsWith("/1001") ? { metafield: null } : null };
    const i = Number(vars.after ?? 0);
    return { productVariant: { metafield: { references: { nodes: pages[i], pageInfo: { hasNextPage: i + 1 < pages.length, endCursor: String(i + 1) } } } } };
  };
  return { graphql, queries };
}

describe("productRecords", () => {
  it("reads the product, every page of its lists, and names each record's distributor", async () => {
    const { graphql, queries } = fake({ supplier_offers: [[offer("acme-wholesale--a1")]], receiving_lots: [[lot("lot-1")], [lot("lot-2")]] });
    const p = await productRecords(graphql, "1001", [acme]);
    expect(p).toMatchObject({ title: "Edge brush", price: "4.99", costPerItem: "2.45", timeZone: "America/Chicago" });
    expect(p!.offers.map((o) => [o.handle, o.distributorHandle])).toEqual([["acme-wholesale--a1", "acme-wholesale"]]);
    expect(p!.lots.map((l) => [l.handle, l.distributorHandle, l.unitCostPaid?.amount])).toEqual([
      ["lot-1", "acme-wholesale", "2.45"],
      ["lot-2", "acme-wholesale", "2.45"],
    ]);
    expect(queries.some((q) => /\bmutation\b/.test(q))).toBe(false);
  });

  it("skips deleted entries and records that belong to another product", async () => {
    const { graphql } = fake({ supplier_offers: [[{}, null, offer("acme-wholesale--b2", "2002"), offer("acme-wholesale--a1")]] });
    const p = await productRecords(graphql, "1001", [acme]);
    expect(p!.offers.map((o) => o.handle)).toEqual(["acme-wholesale--a1"]);
    expect(p!.lots).toEqual([]);
  });

  it("finds an offer and a lot that a failed save left off the lists, once each", async () => {
    const saved = [offer("acme-wholesale--v1001"), lot("lot-9")];
    const { graphql } = fake({ supplier_offers: [[offer("acme-wholesale--a1")]] }, saved);
    const p = await productRecords(graphql, "1001", [acme], ["lot-9", "gone"]);
    expect(p!.offers.map((o) => o.handle)).toEqual(["acme-wholesale--a1", "acme-wholesale--v1001"]);
    expect(p!.lots.map((l) => [l.handle, l.distributorHandle])).toEqual([["lot-9", "acme-wholesale"]]);
  });

  it("returns null for an unknown variant", async () => {
    expect(await productRecords(fake({}).graphql, "999", [acme])).toBeNull();
  });
});
