import { describe, expect, it } from "vitest";
import { METAOBJECTS, VARIANT_METAFIELDS } from "./definitions";
import { runSetup, type AdminGraphql } from "./runSetup";

/** In-memory stand-in for the Admin API's definition endpoints. */
function fakeStore() {
  const metaobjects = new Map<string, { id: string; type: string; fieldDefinitions: { key: string }[] }>();
  const metafields = new Map<string, { id: string }>();
  const calls: string[] = [];
  let n = 0;
  const graphql: AdminGraphql = async (query, vars: any) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)![1]!;
    calls.push(op);
    switch (op) {
      case "FindMetaobjectDefinition":
        return { metaobjectDefinitionByType: metaobjects.get(vars.type) ?? null };
      case "CreateMetaobjectDefinition": {
        const d = vars.definition;
        // Same rule as Shopify: only app-reserved ($app:) types may set admin access.
        if (d.access?.admin && !d.type.startsWith("$app:")) {
          return {
            metaobjectDefinitionCreate: {
              metaobjectDefinition: null,
              userErrors: [{ message: "Admin access can only be specified on app-reserved types" }],
            },
          };
        }
        for (const f of d.fieldDefinitions) {
          for (const v of f.validations ?? []) {
            if (v.name === "metaobject_definition_id" && ![...metaobjects.values()].some((m) => m.id === v.value)) {
              return { metaobjectDefinitionCreate: { metaobjectDefinition: null, userErrors: [{ message: "bad ref" }] } };
            }
          }
        }
        const def = { id: `gid://shopify/MetaobjectDefinition/${++n}`, type: d.type, fieldDefinitions: d.fieldDefinitions };
        metaobjects.set(d.type, def);
        return { metaobjectDefinitionCreate: { metaobjectDefinition: def, userErrors: [] } };
      }
      case "FindVariantMetafieldDefinition": {
        const found = metafields.get(`${vars.namespace}.${vars.key}`);
        return { metafieldDefinitions: { nodes: found ? [found] : [] } };
      }
      case "CreateVariantMetafieldDefinition": {
        const d = vars.definition;
        const def = { id: `gid://shopify/MetafieldDefinition/${++n}`, namespace: d.namespace, key: d.key };
        metafields.set(`${d.namespace}.${d.key}`, def);
        return { metafieldDefinitionCreate: { createdDefinition: def, userErrors: [] } };
      }
    }
    throw new Error(`unexpected ${op}`);
  };
  return { graphql, calls, metaobjects, metafields };
}

describe("runSetup", () => {
  it("creates all five metaobject definitions and both variant fields", async () => {
    const store = fakeStore();
    const report = await runSetup(store.graphql);
    expect(report.created).toEqual([
      ...METAOBJECTS.map((d) => `metaobject:${d.type}`),
      ...VARIANT_METAFIELDS.map((m) => `variant:zei_ops.${m.key}`),
    ]);
    expect(store.metaobjects.size).toBe(5);
    expect(store.metafields.size).toBe(2);
  });

  it("changes nothing on a second run", async () => {
    const store = fakeStore();
    await runSetup(store.graphql);
    store.calls.length = 0;
    const report = await runSetup(store.graphql);
    expect(report.created).toEqual([]);
    expect(report.existing).toHaveLength(7);
    expect(store.calls.filter((c) => c.startsWith("Create"))).toEqual([]);
  });

  it("refuses to continue when an existing definition is missing fields", async () => {
    const store = fakeStore();
    store.metaobjects.set("distributor", { id: "x", type: "distributor", fieldDefinitions: [{ key: "name" }] });
    await expect(runSetup(store.graphql)).rejects.toThrow(/missing fields/);
  });

  it("uses the field keys from the data model", () => {
    const keys = Object.fromEntries(METAOBJECTS.map((d) => [d.type, d.fields.map((f) => f.key)]));
    expect(keys.supplier_offer).toEqual([
      "label", "variant", "distributor", "vendor_item_id", "unit_cost", "pack_size", "moq", "price_source", "price_date", "status",
    ]);
    expect(keys.receiving_lot).toContain("quantity_left");
    expect(keys.order_plan_line).toContain("below_moq");
  });
});
