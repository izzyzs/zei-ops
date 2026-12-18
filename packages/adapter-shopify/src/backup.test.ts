import { describe, expect, it } from "vitest";
import { EXPORT_TYPES, exportMetaobjects } from "./backup";

describe("metaobject export", () => {
  it("reads every page of every type, sorts entries and fields, and writes nothing", async () => {
    const calls: { query: string; variables?: Record<string, unknown> }[] = [];
    const graphql = async (query: string, variables?: Record<string, unknown>) => {
      calls.push({ query, variables });
      const type = variables?.type;
      if (type === "distributor" && !variables?.after) {
        return {
          metaobjects: {
            nodes: [{ id: "gid://shopify/Metaobject/2", handle: "northside", updatedAt: "t2", fields: [{ key: "notes", value: null }, { key: "name", value: "Northside" }] }],
            pageInfo: { hasNextPage: true, endCursor: "c1" },
          },
        };
      }
      if (type === "distributor") {
        return {
          metaobjects: {
            nodes: [{ id: "gid://shopify/Metaobject/1", handle: "acme-wholesale", updatedAt: "t1", fields: [{ key: "name", value: "Acme Wholesale" }] }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }
      if (type === "customer_request") {
        return {
          metaobjects: {
            nodes: [{ id: "gid://shopify/Metaobject/9", handle: "req-1", updatedAt: "t", fields: [{ key: "free_text", value: "blue gel" }, { key: "customer_contact", value: "555-0100" }] }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }
      return { metaobjects: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
    };
    const out = await exportMetaobjects(graphql);
    expect(Object.keys(out)).toEqual(EXPORT_TYPES);
    expect(out.distributor!.map((e) => e.handle)).toEqual(["acme-wholesale", "northside"]);
    expect(Object.keys(out.distributor![1]!.fields)).toEqual(["name", "notes"]);
    expect(calls.every((c) => !/mutation/i.test(c.query))).toBe(true);
    expect(out.customer_request![0]!.fields).toEqual({ free_text: "blue gel" }); // contacts never leave Shopify
    expect(calls.filter((c) => c.variables?.type === "distributor")).toHaveLength(2);
  });
});
