import { describe, expect, it } from "vitest";
import { METAOBJECTS, VARIANT_METAFIELDS } from "./definitions";
import { runSetup, type AdminGraphql } from "./runSetup";

type StoredField = {
  key: string;
  required?: boolean;
  type?: string;
  validations?: { name: string; value: string }[];
  capabilities?: { adminFilterable?: { enabled: boolean } };
};
type StoredDef = { id: string; type: string; fields: StoredField[] };

/** In-memory stand-in for the Admin API's definition endpoints. */
function fakeStore() {
  const metaobjects = new Map<string, StoredDef>();
  const metafields = new Map<string, { id: string }>();
  const calls: string[] = [];
  let n = 0;
  const badRef = (fields: StoredField[]) =>
    fields.some((f) =>
      (f.validations ?? []).some(
        (v) => v.name === "metaobject_definition_id" && ![...metaobjects.values()].some((m) => m.id === v.value),
      ),
    );
  const graphql: AdminGraphql = async (query, vars: any) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)![1]!;
    calls.push(op);
    switch (op) {
      case "FindMetaobjectDefinition": {
        const d = metaobjects.get(vars.type);
        if (!d) return { metaobjectDefinitionByType: null };
        return {
          metaobjectDefinitionByType: {
            id: d.id,
            type: d.type,
            fieldDefinitions: d.fields.map((f) => ({
              key: f.key,
              required: f.required ?? false,
              type: { name: f.type },
              // Shopify returns choices with its own spacing; the runner must not care.
              validations: (f.validations ?? []).map((v) =>
                v.name === "choices" ? { ...v, value: JSON.stringify(JSON.parse(v.value), null, 1) } : v,
              ),
              capabilities: { adminFilterable: { enabled: f.capabilities?.adminFilterable?.enabled ?? false } },
            })),
          },
        };
      }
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
        if (badRef(d.fieldDefinitions)) {
          return { metaobjectDefinitionCreate: { metaobjectDefinition: null, userErrors: [{ message: "bad ref" }] } };
        }
        const def = { id: `gid://shopify/MetaobjectDefinition/${++n}`, type: d.type, fields: structuredClone(d.fieldDefinitions) };
        metaobjects.set(d.type, def);
        return { metaobjectDefinitionCreate: { metaobjectDefinition: def, userErrors: [] } };
      }
      case "UpdateMetaobjectDefinition": {
        const def = [...metaobjects.values()].find((m) => m.id === vars.id);
        if (!def) return { metaobjectDefinitionUpdate: { metaobjectDefinition: null, userErrors: [{ message: "no def" }] } };
        for (const o of vars.definition.fieldDefinitions) {
          if (o.create) {
            if (badRef([o.create])) {
              return { metaobjectDefinitionUpdate: { metaobjectDefinition: null, userErrors: [{ message: "bad ref" }] } };
            }
            def.fields.push(structuredClone(o.create));
          } else if (o.update) {
            const f = def.fields.find((x) => x.key === o.update.key)!;
            if (o.update.required !== undefined) f.required = o.update.required;
            if (o.update.validations) f.validations = o.update.validations;
            if (o.update.capabilities) f.capabilities = o.update.capabilities;
          } else if (o.delete) {
            const removed = METAOBJECTS.find((m) => m.type === def.type)?.removedFields ?? [];
            if (!removed.includes(o.delete.key)) throw new Error(`setup deleted ${def.type}.${o.delete.key}, which isn't listed as removed`);
            def.fields = def.fields.filter((f) => f.key !== o.delete.key);
          } else {
            throw new Error("unknown field operation");
          }
        }
        return { metaobjectDefinitionUpdate: { metaobjectDefinition: def, userErrors: [] } };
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

const field = (type: string, key: string) =>
  METAOBJECTS.find((d) => d.type === type)!.fields.find((f) => f.key === key)!;

/** The receiving_lot definition as the Dec 6 setup created it (before the receiving redesign). */
function dec6Lot(distributorId: string, offerId: string): StoredField[] {
  const choices = (c: string[]) => ({ name: "choices", value: JSON.stringify(c) });
  const ref = (id: string) => ({ name: "metaobject_definition_id", value: id });
  return [
    { key: "label", type: "single_line_text_field", required: true },
    { key: "variant", type: "variant_reference", required: true },
    { key: "distributor", type: "metaobject_reference", required: true, validations: [ref(distributorId)] },
    { key: "offer", type: "metaobject_reference", required: true, validations: [ref(offerId)] },
    { key: "vendor_item_id", type: "single_line_text_field" },
    { key: "quantity_received", type: "number_integer", required: true, validations: [{ name: "min", value: "1" }] },
    { key: "unit_cost_paid", type: "money", required: true },
    { key: "date_received", type: "date", required: true },
    { key: "invoice_number", type: "single_line_text_field", capabilities: { adminFilterable: { enabled: true } } },
    { key: "received_by", type: "single_line_text_field", required: true },
    { key: "quantity_left", type: "number_integer", required: true, validations: [{ name: "min", value: "0" }] },
    { key: "status", type: "single_line_text_field", required: true, validations: [choices(["pending", "posted"])] },
  ];
}

describe("runSetup", () => {
  it("creates every metaobject definition and both variant fields", async () => {
    const store = fakeStore();
    const report = await runSetup(store.graphql);
    expect(report.created).toEqual([
      ...METAOBJECTS.map((d) => `metaobject:${d.type}`),
      ...VARIANT_METAFIELDS.map((m) => `variant:zei_ops.${m.key}`),
    ]);
    expect([...store.metaobjects.keys()]).toEqual([
      "distributor", "supplier_offer", "receipt", "receiving_lot", "receiving_count", "customer_request", "order_plan_line", "order_plan",
    ]);
    expect(store.metafields.size).toBe(2);
  });

  it("changes nothing on a second run", async () => {
    const store = fakeStore();
    await runSetup(store.graphql);
    store.calls.length = 0;
    const report = await runSetup(store.graphql);
    expect(report.created).toEqual([]);
    expect(report.updated).toEqual([]);
    expect(report.existing).toHaveLength(METAOBJECTS.length + VARIANT_METAFIELDS.length);
    expect(store.calls.filter((c) => c.startsWith("Create") || c.startsWith("Update"))).toEqual([]);
  });

  it("brings a store set up before the receiving redesign up to date", async () => {
    const store = fakeStore();
    await runSetup(store.graphql);
    // Roll receiving back to the Dec 6 shape.
    store.metaobjects.delete("receipt");
    store.metaobjects.delete("receiving_count");
    const lot = store.metaobjects.get("receiving_lot")!;
    lot.fields = dec6Lot(store.metaobjects.get("distributor")!.id, store.metaobjects.get("supplier_offer")!.id);

    const report = await runSetup(store.graphql);
    expect(report.created).toEqual(["metaobject:receipt", "metaobject:receiving_count"]);
    expect(report.updated).toEqual(["metaobject:receiving_lot"]);

    const byKey = new Map(lot.fields.map((f) => [f.key, f]));
    // New fields added, including the reference to the receipt type created first.
    for (const k of ["source", "cost_basis", "shelf_count", "receipt", "entered_cost"]) {
      expect(byKey.has(k), k).toBe(true);
    }
    expect(byKey.get("receipt")!.validations).toEqual([
      { name: "metaobject_definition_id", value: store.metaobjects.get("receipt")!.id },
    ]);
    // Changed fields: offer and cost optional; quantity received from 0; lot status choices.
    expect(byKey.get("offer")!.required).toBe(false);
    expect(byKey.get("unit_cost_paid")!.required).toBe(false);
    // quantity_left is dropped from the data model, so setup removed it.
    expect(byKey.has("quantity_left")).toBe(false);
    expect(byKey.get("quantity_received")!.validations).toEqual([{ name: "min", value: "0" }]);
    expect(JSON.parse(byKey.get("status")!.validations![0]!.value)).toEqual(field("receiving_lot", "status").choices);
    expect(byKey.get("status")!.capabilities?.adminFilterable?.enabled).toBe(true);

    // And a third run changes nothing.
    store.calls.length = 0;
    const again = await runSetup(store.graphql);
    expect(again.updated).toEqual([]);
    expect(store.calls.filter((c) => c.startsWith("Create") || c.startsWith("Update"))).toEqual([]);
  });

  it("removes the fields the Dec 16 simplification dropped, and no others", async () => {
    const store = fakeStore();
    await runSetup(store.graphql);
    const receipt = store.metaobjects.get("receipt")!;
    const lot = store.metaobjects.get("receiving_lot")!;
    // The Dec 15 shape: the invoice-first fields, plus a field someone added by hand in Admin.
    receipt.fields.push(
      ...["lines", "pages_done", "boxes", "finished_at"].map((key) => ({ key, type: key === "finished_at" ? "date_time" : key === "boxes" ? "number_integer" : "json" })),
      { key: "store_note", type: "single_line_text_field" },
    );
    lot.fields.push({ key: "line_number", type: "number_integer" }, { key: "confirmed_price", type: "money" });
    const report = await runSetup(store.graphql);
    expect(report.updated.sort()).toEqual(["metaobject:receipt", "metaobject:receiving_lot"]);
    const keys = (d: { fields: { key: string }[] }) => d.fields.map((f) => f.key);
    expect(keys(receipt)).not.toContain("lines");
    expect(keys(receipt)).not.toContain("finished_at");
    expect(keys(receipt)).toContain("store_note");
    expect(keys(lot)).not.toContain("line_number");
    expect(keys(lot)).not.toContain("confirmed_price");
    store.calls.length = 0;
    expect((await runSetup(store.graphql)).updated).toEqual([]);
  });

  it("a dry run reports what is out of date and writes nothing", async () => {
    const empty = fakeStore();
    const fresh = await runSetup(empty.graphql, { dryRun: true });
    expect(fresh.created.length).toBe(METAOBJECTS.length + VARIANT_METAFIELDS.length);
    expect(empty.calls.filter((c) => !c.startsWith("Find"))).toEqual([]);
    expect(empty.metaobjects.size).toBe(0);

    // A receipt definition from before the rework: required `lines`, no `history`.
    const store = fakeStore();
    await runSetup(store.graphql);
    const receipt = store.metaobjects.get("receipt")!;
    receipt.fields = receipt.fields.filter((f) => f.key !== "history");
    receipt.fields.push({ key: "lines", type: "list.metaobject_reference", required: true });
    store.calls.length = 0;
    const report = await runSetup(store.graphql, { dryRun: true });
    expect(report.updated).toEqual(["metaobject:receipt"]);
    expect(report.created).toEqual([]);
    expect(store.calls.filter((c) => !c.startsWith("Find"))).toEqual([]);
    expect(receipt.fields.map((f) => f.key)).toContain("lines");

    // Then the real run fixes it.
    await runSetup(store.graphql);
    const keys = receipt.fields.map((f) => f.key);
    expect(keys).toContain("history");
    expect(keys).not.toContain("lines");
  });

  it("never lists a removed field that is still in the data model", () => {
    for (const d of METAOBJECTS) {
      for (const key of d.removedFields ?? []) expect(d.fields.some((f) => f.key === key), `${d.type}.${key}`).toBe(false);
    }
  });

  it("stops on a field whose type differs, without changing anything", async () => {
    const store = fakeStore();
    store.metaobjects.set("distributor", {
      id: "x",
      type: "distributor",
      fields: [{ key: "name", type: "multi_line_text_field", required: true }],
    });
    await expect(runSetup(store.graphql)).rejects.toThrow(/name is multi_line_text_field/);
    expect(store.calls.filter((c) => c.startsWith("Update") || c.startsWith("Create"))).toEqual([]);
  });

  it("uses the field keys from the data model", () => {
    const keys = Object.fromEntries(METAOBJECTS.map((d) => [d.type, d.fields.map((f) => f.key)]));
    expect(keys.supplier_offer).toEqual([
      "label", "variant", "distributor", "vendor_item_id", "unit_cost", "pack_size", "moq", "price_source", "price_date", "status",
    ]);
    expect(keys.receipt).toEqual([
      "label", "distributor", "invoice_number", "invoice_date", "started_by", "started_at", "first_scan", "freight",
      "invoice_discount", "status", "closed_by", "closed_at", "paid_at", "paid_by", "history",
    ]);
    expect([...keys.receiving_lot!].sort()).toEqual(
      [
        "label", "receipt", "variant", "distributor", "offer", "vendor_item_id", "entered_cost", "quantity_received",
        "unit_cost_paid", "date_received", "invoice_number", "received_by", "status", "source", "cost_basis",
        "shelf_count", "on_hand_before",
      ].sort(),
    );
    expect(keys.receiving_count).toEqual([
      "label", "receipt", "lot", "kind", "quantity", "corrects", "entered_by", "entered_at", "status",
    ]);
    expect(field("receipt", "status").choices).toEqual(["open", "closed"]);
    expect(field("receipt", "invoice_date").required).toBe(true);
    expect(field("receiving_lot", "status").choices).toEqual(["open", "closed"]);
    expect(field("receiving_count", "status").choices).toEqual(["pending", "posted"]);
    expect(keys.order_plan_line).toContain("below_moq");
  });
});
