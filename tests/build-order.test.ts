import { describe, expect, it } from "vitest";
import { buildOrder, editsFromPlan, planLines, recalculate, type BuyData, type BuyInputs, type BuyItem } from "../apps/shopify-admin/app/buildOrder";

const item = (itemId: string, over: Partial<BuyItem> = {}): BuyItem => ({
  itemId, title: `Item ${itemId}`, price: "5.00", onHand: 0, recentUnits: 60, yearUnits: 365, costPerItem: "2.00", packSize: 1, vendorOnly: false, ...over,
});
const data = (items: BuyItem[], over: Partial<BuyData> = {}): BuyData => ({ items, onOrder: {}, requests: {}, ...over });
const inputs: BuyInputs = { days: 23, recentDays: 60, budget: "" }; // 30 days with the buffer
const ids = (rows: { item: BuyItem }[]) => rows.map((r) => r.item.itemId);

describe("the order on the screen", () => {
  it("sorts products into the lists and adds up the total", () => {
    const o = buildOrder(
      data([item("1"), item("2", { onHand: 100 }), item("3", { recentUnits: 0 }), item("4", { vendorOnly: true }), item("5", { packSize: 500 }), item("6", { recentUnits: 1, yearUnits: 2 })], { orderMinimum: "100.00" }),
      {},
      inputs,
    );
    expect(Object.fromEntries(Object.entries(o.sections).map(([k, v]) => [k, ids(v)]))).toEqual({ order: ["1"], enough: ["2"], bring_back: ["3"], vendor_only: ["4"], your_call: ["5"], slow: ["6"] });
    expect([o.total, o.products, o.units, o.shortOfMinimum]).toEqual(["60.00", 1, 30, "40.00"]);
  });

  it("moves a product onto the order once the buyer sets a quantity, and keeps to the budget otherwise", () => {
    const items = [item("1"), item("2", { vendorOnly: true })];
    const o = buildOrder(data(items), { 2: { qty: 10 } }, { ...inputs, budget: "50" });
    expect(ids(o.sections.order)).toEqual(["1", "2"]);
    expect([o.total, o.budgetLeft, o.overBudget]).toEqual(["50.00", "0.00", null]);
    expect(buildOrder(data(items), { 2: { qty: 40 } }, { ...inputs, budget: "50" }).overBudget).toBe("30.00");
  });

  it("uses a price typed per dozen, and ignores one it can't read", () => {
    const o = buildOrder(data([item("1", { packSize: 12 })]), { 1: { cost: "10", perDozen: true, qty: 24 } }, inputs);
    expect(o.total).toBe("20.00");
    expect(planLines(o)[0]).toMatchObject({ unitCost: "0.83", dozenPrice: "10.00", approvedQty: 24 });
    expect(buildOrder(data([item("1")]), { 1: { cost: "abc", qty: 1 } }, inputs).total).toBe("2.00");
  });

  it("an offer's price wins over Cost per item, and is linked only when it was used", () => {
    const offer = { ref: "gid://shopify/Metaobject/5", unitCost: "1.50", priceDate: "2026-12-01", old: false, moq: 48 };
    const d = data([item("1", { offer })]);
    expect(planLines(buildOrder(d, {}, inputs))[0]).toMatchObject({ unitCost: "1.50", offerRef: offer.ref, belowMoq: true });
    expect(planLines(buildOrder(d, { 1: { cost: "1.75" } }, inputs))[0]!.offerRef).toBeUndefined();
  });

  it("a Cost per item of 0 counts as no cost", () => {
    const o = buildOrder(data([item("1", { costPerItem: "0.00" })]), {}, inputs);
    expect([o.withoutCost, o.total, planLines(o)[0]!.unitCost]).toEqual([1, "0.00", undefined]);
  });

  it("links the requests the quantity covers", () => {
    const requests = { 1: [{ ref: "a", quantity: 2, requestedAt: "1" }, { ref: "b", quantity: 40, requestedAt: "2" }] };
    expect(planLines(buildOrder(data([item("1")], { requests }), { 1: { qty: 10 } }, inputs))[0]!.requestRefs).toEqual(["a"]);
  });

  it("offers add-ons only when there is room", () => {
    const items = [item("1"), item("2", { onHand: 25, recentUnits: 60 })];
    const short = { ...inputs, days: 7 };
    expect(ids(buildOrder(data(items), {}, short).addOns)).toEqual([]);
    expect(ids(buildOrder(data(items, { orderMinimum: "500" }), {}, short).addOns)).toEqual(["2"]);
  });
});

describe("saving and reopening", () => {
  const items = [item("1", { packSize: 12 }), item("2"), item("3", { onHand: 100 }), item("4", { vendorOnly: true }), item("5", { onHand: 100 })];
  const edits = { 1: { shelf: 3, must: true, cost: "10", perDozen: true, pack: 6 }, 2: { qty: 0, cost: "2.25" }, 4: { qty: 5 } };

  it("keeps what is ordered, needed or touched, and reopens to the same order", () => {
    const before = buildOrder(data(items), edits, inputs);
    const lines = planLines(before);
    expect(lines.map((l) => l.itemId).sort()).toEqual(["1", "2", "4"]);
    const back = buildOrder(data(items), editsFromPlan(data(items), lines, inputs), inputs);
    expect(back.total).toBe(before.total);
    const byId = (x: typeof lines) => [...x].sort((a, b) => a.itemId.localeCompare(b.itemId));
    expect(byId(planLines(back))).toEqual(byId(lines));
  });

  it("brings in what is needed now at 0, marked, and can be recalculated", () => {
    const saved = planLines(buildOrder(data([items[0]!]), {}, inputs));
    const e = editsFromPlan(data(items), saved, inputs);
    expect(e["2"]).toEqual({ qty: 0, fresh: true });
    const again = buildOrder(data(items), recalculate(e), inputs);
    expect(again.sections.order.find((r) => r.item.itemId === "2")!.line.approved).toBe(30);
  });

  it("a product deleted since is left out", () => {
    expect(editsFromPlan(data([]), [{ itemId: "9", suggestedQty: 1, approvedQty: 1, belowMoq: false, requestRefs: [] }], inputs)).toEqual({});
  });
});
