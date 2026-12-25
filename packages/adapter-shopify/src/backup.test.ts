import { describe, expect, it } from "vitest";
import { EXPORT_TYPES, exportMetaobjects } from "./backup";

/** A fake Shopify that runs one bulk query per type; `status` can fail a type's job. */
function fake(records: Record<string, object[]>, status: Record<string, string> = {}, counts: Record<string, number> = {}) {
  const ops: string[] = [];
  const graphql = async (query: string, variables?: any) => {
    ops.push(/(?:mutation|query)\s+(\w+)/.exec(query)?.[1] ?? "?");
    if (query.includes("bulkOperationRunQuery")) {
      const type = /metaobjects\(type: "(\w+)"\)/.exec(variables.query)![1]!;
      return { bulkOperationRunQuery: { bulkOperation: { id: type, status: "CREATED" }, userErrors: [] } };
    }
    const type = variables.id as string;
    const polls = ops.length;
    const state = status[type] ?? (type === "distributor" && polls < 3 ? "RUNNING" : "COMPLETED");
    return { bulkOperation: { id: type, status: state, errorCode: null, objectCount: "0", rootObjectCount: String(counts[type] ?? records[type]?.length ?? 0), url: state === "COMPLETED" && records[type]?.length ? type : null, partialDataUrl: type } };
  };
  const fetcher = async (url: string) => ({ ok: true, status: 200, body: new Response(records[url]!.map((r) => JSON.stringify(r)).join("\n") + "\n").body });
  return { graphql, fetcher, ops, sleep: async () => {} };
}

const records = {
  distributor: [
    { id: "gid://shopify/Metaobject/2", handle: "northside", updatedAt: "t2", fields: [{ key: "notes", value: null }, { key: "name", value: "Northside" }] },
    { id: "gid://shopify/Metaobject/1", handle: "acme-wholesale", updatedAt: "t1", fields: [{ key: "name", value: "Acme Wholesale" }] },
  ],
  customer_request: [{ id: "gid://shopify/Metaobject/9", handle: "req-1", updatedAt: "t", fields: [{ key: "free_text", value: "blue gel" }, { key: "customer_contact", value: "555-0100" }] }],
};

describe("metaobject export", () => {
  it("reads every type, sorts entries and fields, and writes nothing", async () => {
    const shop = fake(records);
    const out = await exportMetaobjects(shop.graphql, shop);
    expect(Object.keys(out)).toEqual(EXPORT_TYPES);
    expect(out.distributor!.map((e) => e.handle)).toEqual(["acme-wholesale", "northside"]);
    expect(Object.keys(out.distributor![1]!.fields)).toEqual(["name", "notes"]);
    expect(out.receipt).toEqual([]); // no entries: Shopify gives no file
    expect(out.customer_request![0]!.fields).toEqual({ free_text: "blue gel" }); // contacts never leave Shopify
    expect(new Set(shop.ops)).toEqual(new Set(["RunBulkQuery", "BulkJob"])); // bulk reads only
  });

  it("reads more entries than Shopify's 25,000 paging limit", async () => {
    const lots = Array.from({ length: 25_001 }, (_, i) => ({ id: `gid://shopify/Metaobject/${i}`, handle: `opening-${i}`, updatedAt: "t", fields: [{ key: "source", value: "opening" }] }));
    const shop = fake({ receiving_lot: lots });
    expect((await exportMetaobjects(shop.graphql, { ...shop, types: ["receiving_lot"] })).receiving_lot).toHaveLength(25_001);
  });

  it("fails rather than save a partial export", async () => {
    const shop = fake(records, { receiving_lot: "FAILED" });
    await expect(exportMetaobjects(shop.graphql, shop)).rejects.toThrow("export of receiving_lot");
    // Completed, but the file is short, or missing.
    const short = fake(records, {}, { distributor: 3 });
    await expect(exportMetaobjects(short.graphql, short)).rejects.toThrow("read 2 of 3");
    const missing = fake(records, {}, { receiving_lot: 5 });
    await expect(exportMetaobjects(missing.graphql, missing)).rejects.toThrow("read 0 of 5");
  });
});
