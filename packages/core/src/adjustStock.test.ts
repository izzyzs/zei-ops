import { describe, expect, it } from "vitest";
import { AdjustError, adjustStock, changeFromEntry, planAdjust, postAdjust, type AdjustInput } from "./adjustStock";
import { Faults, MemoryInventory, MemoryLedger } from "./testing/memory";

const ITEM = "gid://shopify/ProductVariant/1";

function setup(onHand = 10) {
  const faults = new Faults();
  const inventory = new MemoryInventory(faults);
  const ledger = new MemoryLedger(faults);
  inventory.onHandByItem.set(ITEM, onHand);
  return { faults, inventory, ledger };
}

const input = (over: Partial<AdjustInput> = {}): AdjustInput => ({
  id: "test-adjustment-one",
  itemId: ITEM,
  mode: "change",
  quantity: -2,
  reason: "damaged",
  onHandShown: 10,
  availableShown: 10,
  enteredBy: "Sam",
  ...over,
});

describe("Adjust stock: what a save may change (R2)", () => {
  it("a new count becomes the difference from the count shown", () => {
    expect(planAdjust(input({ mode: "count", quantity: 7, reason: "correction" })).delta).toBe(-3);
    expect(planAdjust(input({ mode: "count", quantity: 12, reason: "correction" })).delta).toBe(2);
  });

  it("damaged and lost or stolen only remove units; recount may add", () => {
    expect(() => planAdjust(input({ quantity: 2, reason: "damaged" }))).toThrow(AdjustError);
    expect(() => planAdjust(input({ quantity: 2, reason: "shrinkage" }))).toThrow(AdjustError);
    expect(planAdjust(input({ quantity: 2, reason: "correction" })).delta).toBe(2);
  });

  it("refuses no change, fractions, negative counts and going below 0", () => {
    expect(() => planAdjust(input({ quantity: 0 }))).toThrow(AdjustError);
    expect(() => planAdjust(input({ mode: "count", quantity: 10, reason: "correction" }))).toThrow(AdjustError);
    expect(() => planAdjust(input({ quantity: -1.5 }))).toThrow(AdjustError);
    expect(() => planAdjust(input({ mode: "count", quantity: -1, reason: "correction" }))).toThrow(AdjustError);
    expect(() => planAdjust(input({ quantity: -11 }))).toThrow(AdjustError);
  });

  it("refuses a reason that isn't damaged, lost or stolen, or recount", () => {
    expect(() => planAdjust(input({ reason: "received" as never, quantity: 2 }))).toThrow(AdjustError);
  });

  it("each change carries its reason, the adj- key as both key and reference, and the count shown", () => {
    const c = planAdjust(input());
    expect(c).toMatchObject({ reason: "damaged", idempotencyKey: "adj-test-adjustment-one", referenceId: "adj-test-adjustment-one", changeFromQuantity: 10 });
  });
});

describe("Adjust stock: ledger first, then Shopify (L2, R1)", () => {
  it("writes the entry pending before Shopify, then confirms it", async () => {
    const d = setup();
    const r = await adjustStock(d, input({ note: "  dropped  " }));
    expect(r.status).toBe("saved");
    expect(d.faults.events).toEqual(["ledger-pending:adj-test-adjustment-one", "inventory:adj-test-adjustment-one", "ledger-confirm:adj-test-adjustment-one"]);
    expect(d.inventory.onHandByItem.get(ITEM)).toBe(8);
    expect(d.ledger.entries.get("adj-test-adjustment-one")).toMatchObject({ status: "confirmed", delta: -2, reason: "damaged", enteredBy: "Sam", note: "dropped", lotHandle: "" });
  });

  it("a count that moved since it was shown is refused, changes nothing and cancels the entry", async () => {
    const d = setup();
    d.inventory.onHandByItem.set(ITEM, 9); // a sale since the screen loaded
    const r = await adjustStock(d, input({ mode: "count", quantity: 6, reason: "correction" }));
    expect(r).toMatchObject({ status: "refused", stale: true });
    expect(d.inventory.onHandByItem.get(ITEM)).toBe(9);
    expect(d.inventory.applied).toEqual([]);
    expect(d.ledger.entries.get("adj-test-adjustment-one")?.status).toBe("cancelled");
  });

  it("a lost answer leaves the entry pending, and Retry with the same request changes stock once", async () => {
    const d = setup();
    d.faults.failAt(2, "after"); // Shopify took the change, the answer was lost
    const first = await adjustStock(d, input());
    expect(first.status).toBe("pending");
    expect(d.ledger.entries.get("adj-test-adjustment-one")?.status).toBe("pending");
    const entry = d.ledger.entries.get("adj-test-adjustment-one")!;
    const again = await postAdjust(d, changeFromEntry(entry), entry);
    expect(again.status).toBe("saved");
    expect(d.inventory.onHandByItem.get(ITEM)).toBe(8);
    expect(d.inventory.applied).toHaveLength(1);
    expect(d.ledger.entries.get("adj-test-adjustment-one")?.status).toBe("confirmed");
  });

  it("a request that never reached Shopify is applied by Retry", async () => {
    const d = setup();
    d.faults.failAt(2, "before");
    expect((await adjustStock(d, input())).status).toBe("pending");
    expect(d.inventory.onHandByItem.get(ITEM)).toBe(10);
    const entry = d.ledger.entries.get("adj-test-adjustment-one")!;
    expect((await postAdjust(d, changeFromEntry(entry), entry)).status).toBe("saved");
    expect(d.inventory.onHandByItem.get(ITEM)).toBe(8);
  });

  it("if the pending entry can't be written, Shopify is never called (L2)", async () => {
    const d = setup();
    d.faults.failAt(1, "before");
    await expect(adjustStock(d, input())).rejects.toThrow();
    expect(d.inventory.applied).toEqual([]);
  });
});
