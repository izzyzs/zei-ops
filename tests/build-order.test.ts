import { describe, expect, it } from "vitest";
import { buildOrder, editsFromPlan, isNewItem, planLines, recalculate, typedItem, typedLines, withTyped, type BuyData, type BuyInputs, type BuyItem, type TypedLine } from "../apps/shopify-admin/app/buildOrder";

import { orderSaver, Refused } from "../apps/shopify-admin/app/orderApi";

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

describe("expected payback", () => {
  const of = (over: Partial<BuyData>, budget = "") => buildOrder(data([item("1")], over), {}, { ...inputs, budget }).payback;

  it("uses the days to pay, and the next order when there are none", () => {
    expect(of({ daysToPay: 40 })).toMatchObject({ days: 40 });
    expect(of({ daysToPay: 0 })).toMatchObject({ days: 23 });
    const p = of({ daysToPay: 40 })!; // 30 units for $60, selling at $5
    expect(Number(p.back)).toBeGreaterThan(140);
    expect(p.percent).toBe(Math.round((Number(p.back) / 60) * 100));
  });

  it("isn't shown without a target, without days to pay, or for an empty order", () => {
    expect(of({ daysToPay: 0, noPaybackTarget: true })).toBeNull();
    expect(of({})).toBeNull();
    expect(of({ daysToPay: 30 }, "1")).toBeNull();
  });

  it("counts new items as zero", () => {
    const o = buildOrder(data([item("1", { recentUnits: 0, yearUnits: 0 })], { daysToPay: 30 }), { 1: { qty: 10 } }, inputs);
    expect(o.payback).toEqual({ days: 30, back: "0.00", percent: 0 });
  });
});

describe("new items", () => {
  const never = { recentUnits: 0, yearUnits: 0 };
  const items = [item("1"), item("new", never), item("gone", { recentUnits: 0, yearUnits: 40 }), item("asked", never)];
  const d = data(items, { requests: { asked: [{ ref: "a", quantity: 1, requestedAt: "1" }] } });
  const edits = { new: { qty: 10 }, gone: { qty: 5 }, asked: { qty: 1 } }; // $20, $10 and $2 on top of $60

  it("counts items with no sales in 12 months, and keeps requested and bring-back items apart", () => {
    const o = buildOrder(d, edits, { ...inputs, newShare: 20 });
    expect(o.newItems).toEqual({ products: 1, amount: "20.00", percent: 22, allowed: "18.40", over: "1.60" });
    expect(o.bringBack).toEqual({ products: 1, amount: "10.00" });
    expect(planLines(o).filter((l) => l.newItem).map((l) => l.itemId)).toEqual(["new"]);
    expect(items.map((i) => isNewItem(i, d))).toEqual([false, true, false, false]);
  });

  it("is a share of the budget when there is one, and nothing is allowed before it is set", () => {
    expect(buildOrder(d, edits, { ...inputs, budget: "200", newShare: 10 }).newItems).toMatchObject({ percent: 10, allowed: "20.00", over: null });
    expect(buildOrder(d, edits, inputs).newItems).toMatchObject({ allowed: null, over: null });
    expect(buildOrder(d, edits, { ...inputs, newShare: 0 }).newItems.over).toBe("20.00");
  });
});

describe("a product typed on the order", () => {
  const typed: TypedLine[] = [
    { product: { name: "Shea Curl Cream", itemNumber: "SC-12" }, requests: [] },
    { product: { name: "Edge Gel" }, requests: [{ ref: "r1", quantity: 2, requestedAt: "1" }] },
  ];
  const [cream, gel] = typed.map((t) => typedItem(t).itemId) as [string, string];
  const d = withTyped(data([item("1")]), typed);
  const edits = { [cream]: { qty: 12, cost: "24", perDozen: true }, [gel]: { qty: 6, cost: "1.50" } };

  it("adds to the total and the new-item share, unless a customer asked for it", () => {
    const o = buildOrder(d, edits, { ...inputs, newShare: 50 });
    expect(o.total).toBe("93.00");
    expect(o.newItems).toMatchObject({ products: 1, amount: "24.00" });
    expect(ids(o.sections.order).sort()).toEqual(["1", cream, gel].sort());
  });

  it("saves, reopens and recalculates to the same line", () => {
    const lines = planLines(buildOrder(d, edits, inputs));
    expect(lines.find((l) => l.itemId === cream)).toMatchObject({ typed: typed[0]!.product, approvedQty: 12, dozenPrice: "24.00", newItem: true });
    expect(lines.find((l) => l.itemId === gel)).toMatchObject({ typed: { name: "Edge Gel" }, requestRefs: ["r1"] });
    const back = typedLines(lines, typed[1]!.requests);
    expect(back.map((t) => t.product.name).sort()).toEqual(["Edge Gel", "Shea Curl Cream"]);
    const again = withTyped(data([item("1")]), back);
    const e = editsFromPlan(again, lines, inputs);
    expect(planLines(buildOrder(again, e, inputs)).sort((a, b) => a.itemId.localeCompare(b.itemId))).toEqual([...lines].sort((a, b) => a.itemId.localeCompare(b.itemId)));
    expect(recalculate(e)[cream]).toEqual(e[cream]);
  });

  it("keeps every request it was made for, even while its quantity doesn't cover them", () => {
    for (const qty of [0, 1]) {
      const lines = planLines(buildOrder(d, { ...edits, [gel]: { qty } }, inputs));
      expect(lines.find((l) => l.itemId === gel)).toMatchObject({ approvedQty: qty, requestRefs: ["r1"] });
      expect(lines.find((l) => l.itemId === gel)!.newItem).toBeUndefined();
    }
  });

  it("isn't cut by the budget, which pays for it first", () => {
    const o = buildOrder(d, edits, { ...inputs, budget: "50" });
    expect([o.total, o.overBudget]).toEqual(["49.00", null]);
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

  it("follows a changed offer price and says what it was, but keeps a typed one", () => {
    const offer = { ref: "gid://shopify/Metaobject/5", unitCost: "2.00", priceDate: "2026-12-01", old: false };
    const saved = planLines(buildOrder(data([item("1", { offer }), item("2", { offer })]), { 2: { cost: "1.90" } }, inputs));
    const now = data([item("1", { offer: { ...offer, unitCost: "2.50" } }), item("2", { offer: { ...offer, unitCost: "2.50" } })]);
    const e = editsFromPlan(now, saved, inputs);
    expect([e["1"]!.was, e["1"]!.cost, e["2"]!.was, e["2"]!.cost]).toEqual(["2.00", undefined, undefined, "1.90"]);
    expect(planLines(buildOrder(now, e, inputs)).map((l) => [l.itemId, l.unitCost, l.offerRef]).sort()).toEqual([["1", "2.50", offer.ref], ["2", "1.90", undefined]]);
  });

  it("a product deleted since is left out", () => {
    expect(editsFromPlan(data([]), [{ itemId: "9", suggestedQty: 1, approvedQty: 1, belowMoq: false, requestRefs: [] }], inputs)).toEqual({});
  });
});

describe("saving over a bad connection", () => {
  it("an answer that got lost makes no second order", async () => {
    const stored = new Map<string, { body: string; version: number }>();
    let lose = true;
    const send = async (o: { handle: string; version: string | null; body: string }) => {
      const there = stored.get(o.handle);
      if ((there ? String(there.version) : null) !== o.version && there?.body !== o.body) {
        if (o.version) throw new Refused("changed");
        return send({ ...o, handle: `${o.handle}+` });
      }
      const version = there?.body === o.body ? there.version : (there?.version ?? 0) + 1;
      stored.set(o.handle, { body: o.body, version });
      if (lose) {
        lose = false;
        throw new Error("No answer");
      }
      return { handle: o.handle, version: String(version) };
    };
    const save = orderSaver(send);
    await expect(save({ handle: "p", version: null, body: "a" })).rejects.toThrow("No answer");
    const r = await save({ handle: "p", version: null, body: "b" });
    expect([...stored]).toEqual([["p", { body: "b", version: 2 }]]);
    lose = true;
    await expect(save({ ...r, body: "c" })).rejects.toThrow("No answer");
    await save({ ...r, body: "d" });
    expect([...stored]).toEqual([["p", { body: "d", version: 4 }]]);
  });
});
