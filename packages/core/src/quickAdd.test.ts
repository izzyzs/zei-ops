import { describe, expect, it } from "vitest";
import { lotHandle } from "./handles";
import { quickAdd, resolveTags, similarTags, type QuickAddInput } from "./quickAdd";
import { ReceivingError } from "./receiving";
import { closeInvoice } from "./receivingSave";
import { memoryDeps, type FaultMode } from "./testing/memory";
import { acmeReceipt } from "./testing/receiptFixture";

const RECEIPT = "receipt-acme-wholesale-88213";
const TAGS = ["Hair Care", "Edge Control", "Wigs", "Braiding hair", "Aisle 3"];

function input(overrides: Partial<QuickAddInput> = {}): QuickAddInput {
  return {
    receiptHandle: RECEIPT,
    vendorName: "Acme Wholesale",
    barcode: "0123456789012",
    title: "Edge gel 4 oz",
    price: "6.99",
    cost: "3.25",
    quantity: 12,
    tags: [{ name: "Edge Control" }],
    existingTags: TAGS,
    countHandle: "rc-q1",
    enteredBy: "Ana",
    enteredAt: "2026-12-15T15:00:00Z",
    today: "2026-12-15",
    ...overrides,
  };
}

function setup() {
  const deps = memoryDeps();
  deps.records.receipts.set(RECEIPT, acmeReceipt());
  return deps;
}

describe("tag picker", () => {
  it("shows the same tag but for case or spaces first, then close spellings, then ones containing it", () => {
    expect(similarTags("edge control", TAGS)[0]).toBe("Edge Control");
    expect(similarTags("EdgeControl", TAGS)[0]).toBe("Edge Control");
    expect(similarTags("Edge Contrl", TAGS)).toContain("Edge Control");
    expect(similarTags("haircare", TAGS)).toEqual(["Hair Care"]);
    expect(similarTags("wig", TAGS)).toEqual(["Wigs"]);
    expect(similarTags("hair", TAGS)).toEqual(["Hair Care", "Braiding hair"]);
    expect(similarTags("  ", TAGS)).toEqual([]);
  });

  it("N1: an existing tag keeps the store's spelling; a new one only with Create tag", () => {
    expect(resolveTags([{ name: "edge  control" }, { name: "Wigs" }], TAGS)).toEqual(["Edge Control", "Wigs"]);
    expect(() => resolveTags([{ name: "Edge Contrl" }], TAGS)).toThrow(/Create tag/);
    expect(resolveTags([{ name: "Aisle 4", create: true }], TAGS)).toEqual(["Aisle 4"]);
    // "Create tag" on a tag the store has but for case or spaces uses the existing one.
    expect(resolveTags([{ name: "hair care", create: true }], TAGS)).toEqual(["Hair Care"]);
    expect(resolveTags([{ name: "Wigs" }, { name: "wigs" }], TAGS)).toEqual(["Wigs"]);
    expect(() => resolveTags([{ name: "a,b", create: true }], TAGS)).toThrow(/comma/);
  });
});

describe("N1: Quick add creates at most one product per barcode, with no stock, then receives it", () => {
  it("creates the product, then its count is the product's first and only stock change", async () => {
    const deps = setup();
    const r = await quickAdd(deps, input());
    expect(r.created).toBe(true);
    expect(deps.products.created).toEqual([
      { title: "Edge gel 4 oz", vendor: "Acme Wholesale", barcode: "0123456789012", sku: "0123456789012", price: "6.99", cost: "3.25", tags: ["Edge Control"] },
    ]);
    expect(deps.inventory.applied.filter((a) => a.itemId === r.item.itemId)).toEqual([
      { itemId: r.item.itemId, delta: 12, reason: "received", idempotencyKey: "rc-q1", referenceId: "rc-q1" },
    ]);
    expect(r.lot).toMatchObject({ handle: lotHandle("acme-wholesale", "88213", r.item.itemId), quantityReceived: 12, enteredCost: { amount: "3.25" } });
    expect(deps.records.offers.get(`acme-wholesale--v${r.item.itemId}`)?.unitCost.amount).toBe("3.25");
    expect(deps.faults.events.indexOf(`product:0123456789012`)).toBeLessThan(deps.faults.events.indexOf("inventory:rc-q1"));
  });

  it("killed at every write, before or after it lands, then retried: one product, stock added once", async () => {
    const probe = setup();
    await quickAdd(probe, input());
    const n = probe.faults.writeCount;
    const modes: FaultMode[] = ["before", "after"];
    for (const mode of modes) {
      for (let k = 1; k <= n; k++) {
        const deps = setup();
        deps.faults.failAt(k, mode);
        await expect(quickAdd(deps, input())).rejects.toThrow(/Injected/);
        await quickAdd(deps, input());
        await quickAdd(deps, input());
        expect(deps.products.items, `${mode} write ${k}`).toHaveLength(1);
        const id = deps.products.items[0]!.itemId;
        expect(deps.inventory.onHandByItem.get(id)).toBe(12);
        expect(deps.inventory.applied.filter((a) => a.itemId === id)).toHaveLength(1);
      }
    }
  });

  it("uses a product that already has the barcode instead of making another", async () => {
    const deps = setup();
    const first = await quickAdd(deps, input());
    const second = await quickAdd(deps, input({ countHandle: "rc-q2", quantity: 3 }));
    expect(second).toMatchObject({ created: false, item: { itemId: first.item.itemId } });
    expect(deps.products.items).toHaveLength(1);
    expect(second.lot.quantityReceived).toBe(15);
  });

  it("never sends a tag that wasn't picked explicitly as new, and creates nothing when refused", async () => {
    const deps = setup();
    await expect(quickAdd(deps, input({ tags: [{ name: "Edge Contrl" }] }))).rejects.toThrow(ReceivingError);
    expect(deps.products.created).toHaveLength(0);
    await quickAdd(deps, input({ tags: [{ name: "edge control" }, { name: "Aisle 4", create: true }] }));
    expect(deps.products.created[0]!.tags).toEqual(["Edge Control", "Aisle 4"]);
  });

  it("checks the form and the invoice before creating anything", async () => {
    const deps = setup();
    await expect(quickAdd(deps, input({ title: " " }))).rejects.toThrow(/title/);
    await expect(quickAdd(deps, input({ barcode: "" }))).rejects.toThrow(/barcode/);
    await expect(quickAdd(deps, input({ price: "6.9" }))).rejects.toThrow(ReceivingError);
    await expect(quickAdd(deps, input({ cost: "" }))).rejects.toThrow(ReceivingError);
    await expect(quickAdd(deps, input({ quantity: 0 }))).rejects.toThrow(ReceivingError);
    expect(deps.products.created).toHaveLength(0);
  });

  it("works on a closed invoice too, and the count is logged (C5)", async () => {
    const deps = setup();
    await closeInvoice(deps, { receiptHandle: RECEIPT, freight: "0.00", confirmed: true, by: "Ben", at: "t" });
    await quickAdd(deps, input());
    expect(deps.products.created).toHaveLength(1);
    expect(deps.records.receipts.get(RECEIPT)!.history.at(-1)).toMatchObject({ what: "count", old: 0 });
  });
});
