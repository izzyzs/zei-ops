import { describe, expect, it } from "vitest";
import { addDistributor, deleteDistributor, distributorFields, editDistributor, listDistributors, loadProductVendors } from "./distributors";
import type { AdminGraphql } from "./setup/runSetup";

type Stored = { id: string; handle: string; fields: { key: string; value: string }[]; refs: number };

/** Distributor metaobjects by handle, like Shopify: upsert merges fields; an empty value clears one. */
function fake(seed: Stored[] = []) {
  const byHandle = new Map(seed.map((s) => [s.handle, s]));
  const calls: { name: string; vars: any }[] = [];
  let n = 100;
  const graphql: AdminGraphql = async (query, vars: any) => {
    const name = /(?:query|mutation) (\w+)/.exec(query)![1]!;
    calls.push({ name, vars });
    const view = (s: Stored) => ({ id: s.id, handle: s.handle, fields: s.fields, referencedBy: { nodes: Array(s.refs).fill({ key: "distributor" }) } });
    switch (name) {
      case "DistributorsPage":
        return { metaobjects: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...byHandle.values()].map(view) } };
      case "DistributorByHandle": {
        const s = byHandle.get(vars.handle);
        return { metaobjectByHandle: s ? view(s) : null };
      }
      case "DistributorUpsert": {
        const prev = byHandle.get(vars.handle);
        const fields = new Map((prev?.fields ?? []).map((f) => [f.key, f.value]));
        for (const f of vars.fields) f.value === "" ? fields.delete(f.key) : fields.set(f.key, f.value);
        const s: Stored = { id: prev?.id ?? `gid://shopify/Metaobject/${++n}`, handle: vars.handle, fields: [...fields].map(([key, value]) => ({ key, value })), refs: prev?.refs ?? 0 };
        byHandle.set(vars.handle, s);
        return { metaobjectUpsert: { metaobject: { id: s.id, handle: s.handle }, userErrors: [] } };
      }
      case "DistributorDelete": {
        for (const [h, s] of byHandle) if (s.id === vars.id) byHandle.delete(h);
        return { metaobjectDelete: { deletedId: vars.id, userErrors: [] } };
      }
      case "ProductVendors":
        return vars.after
          ? { productVendors: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: ["Northside Distributors"] } }
          : { productVendors: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: ["Acme Wholesale"] } };
    }
    throw new Error(`Unexpected ${name}`);
  };
  return { graphql, calls, byHandle };
}

const acme: Stored = {
  id: "gid://shopify/Metaobject/1",
  handle: "acme-wholesale",
  fields: [
    { key: "name", value: "Acme Wholesale" },
    { key: "order_minimum", value: '{"amount":"250.0","currency_code":"USD"}' },
    { key: "ordering_pattern", value: "every 2 weeks" },
    { key: "order_interval_days", value: "14" },
    { key: "notes", value: "Rep: Sam" },
  ],
  refs: 3,
};

describe("Distributors page on Shopify", () => {
  it("lists distributors with their details, whether they're in use, and the reserved one marked", async () => {
    const shop = fake([acme, { id: "gid://shopify/Metaobject/2", handle: "unknown-opening-stock", fields: [{ key: "name", value: "Unknown (opening stock)" }], refs: 0 }]);
    expect(await listDistributors(shop.graphql)).toEqual([
      { id: acme.id, handle: "acme-wholesale", name: "Acme Wholesale", orderMinimum: "250.00", orderingPattern: "every 2 weeks", orderIntervalDays: 14, notes: "Rep: Sam", reserved: false, inUse: true },
      { id: "gid://shopify/Metaobject/2", handle: "unknown-opening-stock", name: "Unknown (opening stock)", reserved: true, inUse: false },
    ]);
  });

  it("adds a distributor by upsert, leaving out empty fields", async () => {
    const shop = fake();
    await addDistributor(shop.graphql, "harbor", { name: "Harbor", orderMinimum: "100.00" });
    const up = shop.calls.find((c) => c.name === "DistributorUpsert")!.vars;
    expect(up).toEqual({ handle: "harbor", fields: [{ key: "name", value: "Harbor" }, { key: "order_minimum", value: '{"amount":"100.00","currency_code":"USD"}' }] });
  });

  it("never overwrites an existing distributor when adding", async () => {
    const shop = fake([acme]);
    await expect(addDistributor(shop.graphql, "acme-wholesale", { name: "Acme Wholesale" })).rejects.toThrow(/already exists/);
    expect(shop.calls.some((c) => c.name === "DistributorUpsert")).toBe(false);
  });

  it("edits by the same handle, renames without changing the handle, and clears removed fields", async () => {
    const shop = fake([acme]);
    const before = { name: "Acme Wholesale", orderMinimum: "250.00", orderingPattern: "every 2 weeks" as const, orderIntervalDays: 14, notes: "Rep: Sam" };
    await editDistributor(shop.graphql, "acme-wholesale", { name: "Acme Wholesale Co", orderingPattern: "monthly" }, before);
    const s = shop.byHandle.get("acme-wholesale")!;
    expect(s.id).toBe(acme.id);
    expect(Object.fromEntries(s.fields.map((f) => [f.key, f.value]))).toEqual({ name: "Acme Wholesale Co", ordering_pattern: "monthly" });
    expect(shop.byHandle.size).toBe(1);
  });

  it("refuses to edit one that's gone, or the reserved one", async () => {
    const shop = fake();
    await expect(editDistributor(shop.graphql, "acme-wholesale", { name: "X" }, { name: "Y" })).rejects.toThrow(/no longer exists/);
    await expect(editDistributor(shop.graphql, "unknown-opening-stock", { name: "X" }, { name: "Y" })).rejects.toThrow(/opening-stock/);
  });

  it("deletes only a distributor nothing references, and a retried delete is done", async () => {
    const unused = { ...acme, handle: "typo-wholesale", id: "gid://shopify/Metaobject/9", refs: 0 };
    const shop = fake([acme, unused]);
    await expect(deleteDistributor(shop.graphql, "acme-wholesale")).rejects.toThrow(/can't be deleted/);
    expect(shop.byHandle.has("acme-wholesale")).toBe(true);
    await deleteDistributor(shop.graphql, "typo-wholesale");
    expect(shop.byHandle.has("typo-wholesale")).toBe(false);
    await deleteDistributor(shop.graphql, "typo-wholesale");
    await expect(deleteDistributor(shop.graphql, "unknown-opening-stock")).rejects.toThrow(/opening-stock/);
  });

  it("sends only what the person changed, so another person's edit to another field survives", async () => {
    const shop = fake([acme]);
    const loaded = { name: "Acme Wholesale", orderMinimum: "250.00", orderingPattern: "every 2 weeks" as const, orderIntervalDays: 14, notes: "Rep: Sam" };
    // Someone else adds a website after this form was loaded.
    shop.byHandle.get("acme-wholesale")!.fields.push({ key: "website", value: "https://acme.example.com/" });
    await editDistributor(shop.graphql, "acme-wholesale", { ...loaded, notes: "Rep: Lee" }, loaded);
    expect(shop.calls.find((c) => c.name === "DistributorUpsert")!.vars.fields).toEqual([{ key: "notes", value: "Rep: Lee" }]);
    expect(shop.byHandle.get("acme-wholesale")!.fields.find((f) => f.key === "website")?.value).toBe("https://acme.example.com/");
  });

  it("sends empty values only for fields the person emptied, and nothing when nothing changed", async () => {
    expect(distributorFields({ name: "A" })).toEqual([{ key: "name", value: "A" }]);
    expect(distributorFields({ name: "A" }, { name: "A", notes: "x" })).toEqual([{ key: "notes", value: "" }]);
    const shop = fake([acme]);
    await editDistributor(shop.graphql, "acme-wholesale", { name: "Acme Wholesale" }, { name: "Acme Wholesale" });
    expect(shop.calls.some((c) => c.name === "DistributorUpsert")).toBe(false);
  });

  it("reads every Vendor name across pages", async () => {
    expect(await loadProductVendors(fake().graphql)).toEqual(["Acme Wholesale", "Northside Distributors"]);
  });
});

describe("payment terms", () => {
  it("writes 0 days to pay, and turns the no-target mark off with false", () => {
    const d = { name: "Acme Wholesale", daysToPay: 0, noPaybackTarget: true };
    expect(distributorFields(d)).toEqual([{ key: "name", value: "Acme Wholesale" }, { key: "days_to_pay", value: "0" }, { key: "no_payback_target", value: "true" }]);
    expect(distributorFields({ name: "Acme Wholesale" }, d)).toEqual([{ key: "days_to_pay", value: "" }, { key: "no_payback_target", value: "false" }]);
  });
});
