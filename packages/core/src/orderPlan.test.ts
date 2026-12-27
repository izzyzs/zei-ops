import { describe, expect, it } from "vitest";
import { sumMoney, toMicros, lineValue } from "./money";
import { addOns, coverDays, expectedBack, suggestOrder, type OrderInputs, type OrderItem, type OrderLine } from "./orderPlan";

const inputs: OrderInputs = { daysToNextOrder: 23, recentDays: 60 }; // 30 days with the buffer
const item = (over: Partial<OrderItem> = {}): OrderItem => ({
  itemId: "1",
  onHand: 0,
  recentUnits: 60,
  yearUnits: 365,
  unitCost: "2.00",
  price: "5.00",
  ...over,
});
const one = (over: Partial<OrderItem> = {}, more: Partial<OrderInputs> = {}): OrderLine => suggestOrder([item(over)], { ...inputs, ...more })[0]!;

/** A small fixed random generator, so a failure repeats. */
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
}
function randomItems(next: () => number, count: number): OrderItem[] {
  const whole = (max: number) => Math.floor(next() * (max + 1));
  return Array.from({ length: count }, (_, n) => ({
    itemId: String(n + 1),
    onHand: next() < 0.05 ? null : whole(40) - 8,
    shelfCount: next() < 0.1 ? whole(20) : null,
    onOrder: whole(3) * 6,
    heldForRequests: whole(3),
    requested: next() < 0.15 ? whole(5) : 0,
    recentUnits: whole(80) - 2,
    yearUnits: whole(300),
    unitCost: next() < 0.1 ? null : (next() * 20).toFixed(2),
    price: next() < 0.1 ? null : (next() * 40).toFixed(2),
    packSize: next() < 0.3 ? null : 1 + whole(23),
    moq: next() < 0.5 ? null : whole(48),
    mustHave: next() < 0.1,
    vendorOnly: next() < 0.1,
  }));
}
const spent = (items: OrderItem[], lines: OrderLine[]) => toMicros(sumMoney(lines.flatMap((l, n) => (items[n]!.unitCost === null ? [] : [lineValue(l.approved, items[n]!.unitCost!)]))));

describe("needed quantity", () => {
  it("covers the days until the next order plus the buffer, less what is available", () => {
    expect(one()).toMatchObject({ status: "order", dailySales: 1, needed: 30, approved: 30 });
    expect(one({ onHand: 12 })).toMatchObject({ available: 12, needed: 18 });
    expect(one({ onHand: 12, onOrder: 10, heldForRequests: 4 })).toMatchObject({ available: 18, needed: 12 });
    expect(one({ onHand: 30 })).toMatchObject({ status: "enough", needed: 0 });
  });

  it("rounds up to the pack", () => {
    expect(one({ packSize: 12 }).needed).toBe(36);
    expect(one({ onHand: 6, packSize: 12 }).needed).toBe(24);
  });

  it("uses the 12-month pace for an empty shelf when it is higher, and only then", () => {
    expect(one({ recentUnits: 6 }).dailySales).toBe(1);
    expect(one({ recentUnits: 6, onHand: 1 }).dailySales).toBeCloseTo(0.1);
  });

  it("counts negative stock as 0 and marks it", () => {
    expect(one({ onHand: -5 })).toMatchObject({ available: 0, needed: 30, negativeStock: true });
    expect(one({ onHand: -5, shelfCount: 10 })).toMatchObject({ available: 10, needed: 20, negativeStock: false });
  });

  it("uses the shelf count instead of on hand", () => {
    expect(one({ onHand: 40, shelfCount: 0 }).needed).toBe(30);
  });

  it("adds open requests, and lists a requested item that never sold", () => {
    expect(one({ onHand: 20, requested: 3 }).needed).toBe(13);
    expect(one({ recentUnits: 0, yearUnits: 0, requested: 2 })).toMatchObject({ status: "order", needed: 2 });
  });

  it("counts net returns as no sales", () => {
    expect(one({ recentUnits: -3, yearUnits: -1 })).toMatchObject({ status: "slow", dailySales: 0, needed: 0 });
  });

  it("gives the days the stock will last", () => {
    expect(coverDays(one({ onHand: 12, packSize: 12 }), 24)).toBe(36);
    expect(coverDays(one({ recentUnits: 0, yearUnits: 0, onHand: 3 }), 0)).toBeNull();
  });

  it("marks a product whose stock isn't tracked, without taking the shelf for empty", () => {
    expect(one({ onHand: null, recentUnits: 6 })).toMatchObject({ unknownStock: true, status: "order" });
    expect(one({ onHand: null, recentUnits: 6 }).dailySales).toBeCloseTo(0.1);
    expect(one({ onHand: null, shelfCount: 0, recentUnits: 6 })).toMatchObject({ unknownStock: false, dailySales: 1 });
  });

  it("starts a must-have with no sales at one pack", () => {
    expect(one({ recentUnits: 0, yearUnits: 0, mustHave: true, packSize: 6 })).toMatchObject({ status: "order", needed: 6 });
    expect(one({ recentUnits: 0, yearUnits: 0, mustHave: true, onHand: 2 })).toMatchObject({ status: "enough", needed: 0 });
  });

  it("refuses bad input", () => {
    expect(() => one({ packSize: 0 })).toThrow(/Pack size/);
    expect(() => suggestOrder([item(), item()], inputs)).toThrow(/twice/);
    expect(() => one({}, { recentDays: 0 })).toThrow(/window/);
  });
});

describe("items with no quantity filled in", () => {
  it("puts an item gone for a while on the bring-back list, unless it is requested or a must-have", () => {
    expect(one({ recentUnits: 0, yearUnits: 40 })).toMatchObject({ status: "bring_back", needed: 0 });
    expect(one({ recentUnits: 0, yearUnits: 40, requested: 1 }).status).toBe("order");
    expect(one({ recentUnits: 0, yearUnits: 40, onOrder: 24 }).status).toBe("enough");
    expect(one({ recentUnits: 0, yearUnits: 40, mustHave: true }).status).toBe("order");
  });

  it("leaves out an item that barely sells", () => {
    expect(one({ recentUnits: 1, yearUnits: 7 })).toMatchObject({ status: "slow", needed: 0 });
    expect(one({ recentUnits: 1, yearUnits: 8 }).status).toBe("order");
    expect(one({ recentUnits: 2, yearUnits: 2 }).status).toBe("order");
  });

  it("never fills in a pack that would last over 120 days", () => {
    expect(one({ onHand: 1, recentUnits: 6, yearUnits: 36, packSize: 12 })).toMatchObject({ status: "slow", needed: 0 });
    expect(one({ onHand: 1, recentUnits: 6, yearUnits: 36, packSize: 11 })).toMatchObject({ status: "order", needed: 11 });
  });

  it("asks the buyer when that item is out of stock", () => {
    expect(one({ recentUnits: 6, yearUnits: 36, packSize: 24 })).toMatchObject({ status: "your_call", needed: 0 });
    expect(one({ recentUnits: 6, yearUnits: 36, packSize: 24, mustHave: true })).toMatchObject({ status: "order", needed: 24 });
  });

  it("gives no quantity to a product known only by its Vendor, unless it is requested", () => {
    expect(one({ vendorOnly: true })).toMatchObject({ status: "vendor_only", needed: 0, approved: 0 });
    expect(one({ vendorOnly: true, requested: 2 }).status).toBe("order");
  });
});

describe("budget", () => {
  const run = (items: OrderItem[], budget: string) => new Map(suggestOrder(items, { ...inputs, budget }).map((l) => [l.itemId, l]));

  it("buys requested items first, then must-haves, then the rest", () => {
    const items = [
      item({ itemId: "seller", price: "50.00" }),
      item({ itemId: "asked", recentUnits: 0, yearUnits: 0, requested: 2, price: "2.10" }),
      item({ itemId: "must", recentUnits: 1, yearUnits: 1, mustHave: true, packSize: 3, price: "2.10" }),
    ];
    const got = run(items, "12.00");
    expect([got.get("asked")!.approved, got.get("must")!.approved, got.get("seller")!.approved]).toEqual([2, 3, 1]);
    expect(run(items, "4.00").get("asked")!.approved).toBe(2);
    expect(run(items, "4.00").get("must")!.approved).toBe(0);
  });

  it("gives steady sellers two weeks of stock first, then lets profit decide", () => {
    const items = [item({ itemId: "steady" }), item({ itemId: "slow", recentUnits: 4, yearUnits: 24, price: "40.00" })];
    const units = (budget: string) => {
      const got = run(items, budget);
      return [got.get("steady")!.approved, got.get("slow")!.approved];
    };
    expect(units("28.00")).toEqual([14, 0]);
    expect(units("32.00")).toEqual([14, 2]);
    expect(units("50.00")).toEqual([23, 2]);
  });

  it("counts stock and requests when it gives a steady seller its two weeks", () => {
    const other = item({ itemId: "other", recentUnits: 4, yearUnits: 24, price: "40.00" });
    expect(run([item({ itemId: "steady", onHand: 10 }), other], "8.00").get("steady")!.approved).toBe(4);
    expect(run([item({ itemId: "steady", onHand: 14 }), other], "4.00").get("steady")!.approved).toBe(0);
    // 3 units go to the customer, so 14 more are left for the shelf.
    expect(run([item({ itemId: "steady", requested: 3 }), other], "34.00").get("steady")!.approved).toBe(17);
  });

  it("then goes by expected gross profit per dollar", () => {
    const slow = { recentUnits: 8, yearUnits: 48 };
    const got = run([item({ itemId: "low", ...slow, price: "3.00" }), item({ itemId: "high", ...slow, price: "6.00" })], "4.00");
    expect(got.get("high")!.approved).toBe(2);
    expect(got.get("low")!.approved).toBe(0);
  });

  it("leaves items with no cost out of the budget, still with what they need", () => {
    const got = run([item({ itemId: "a", unitCost: null }), item({ itemId: "b" })], "10.00");
    expect(got.get("a")).toMatchObject({ noCost: true, needed: 30, approved: 30 });
    expect(got.get("b")!.approved).toBe(5);
  });

  it("covers every customer request before restocking any one item", () => {
    const got = run([item({ itemId: "a", recentUnits: 400, requested: 1, price: "9.00" }), item({ itemId: "b", recentUnits: 0, yearUnits: 0, requested: 2 })], "20.00");
    expect(got.get("b")!.approved).toBe(2);
    expect(got.get("a")!.approved).toBe(8);
  });

  it("spends what is left on needed items with no selling price", () => {
    const slow = { recentUnits: 8, yearUnits: 48, price: null };
    expect(run([item(slow)], "1000.00").get("1")!.approved).toBe(4);
  });

  it("reads a blank budget or cost as none", () => {
    expect(run([item()], " ").get("1")!.approved).toBe(30);
    expect(run([item({ unitCost: "" })], "5.00").get("1")).toMatchObject({ noCost: true, approved: 30 });
  });

  it("gives the same list whatever order the items come in", () => {
    const items = randomItems(random(5), 60);
    const byId = (l: OrderLine[]) => [...l].sort((a, b) => Number(a.itemId) - Number(b.itemId));
    const budget = "300.00";
    expect(byId(suggestOrder([...items].reverse(), { ...inputs, budget }))).toEqual(suggestOrder(items, { ...inputs, budget }));
  });
});

describe("what an order earns back", () => {
  const back = (over: Partial<OrderItem>, approved: number, days: number) => expectedBack({ ...one(over), approved }, item(over), days);

  it("counts only sales the order adds", () => {
    expect(back({}, 10, 30)).toBeCloseTo(50, 1); // sells 1 a day at $5: all 10 go
    expect(back({ onHand: 100 }, 10, 30)).toBeCloseTo(0, 5); // the shelf already covers it
    expect(back({}, 200, 30)).toBeCloseTo(150, 5); // no more than what sells
  });

  it("a later due date earns back more, and nothing is counted without sales or a price", () => {
    expect(back({}, 40, 40)).toBeGreaterThan(back({}, 40, 30));
    expect(back({ recentUnits: 0, yearUnits: 0 }, 12, 30)).toBe(0);
    expect(back({ price: null }, 12, 30)).toBe(0);
    expect(back({ recentUnits: 0, yearUnits: 0, requested: 2 }, 2, 30)).toBe(10); // a customer is waiting
  });

  it("stays right for a very fast seller", () => {
    expect(back({ recentUnits: 60_000 }, 2_000_00, 30) / 5).toBeCloseTo(30_000, 0);
    expect(back({ recentUnits: 1490, yearUnits: 1490 }, 2757, 30) / 5).toBeCloseTo(745, 0);
  });
});

describe("invariants", () => {
  it("P1: MOQ never changes a quantity, it only flags", () => {
    const next = random(1);
    for (let n = 0; n < 60; n++) {
      const items = randomItems(next, 30);
      const budget = n % 2 ? (next() * 800).toFixed(2) : null;
      const withMoq = suggestOrder(items, { ...inputs, budget });
      const without = suggestOrder(items.map((i) => ({ ...i, moq: null })), { ...inputs, budget });
      expect(withMoq.map((l) => ({ ...l, belowMoq: false }))).toEqual(without);
      withMoq.forEach((l, k) => expect(l.belowMoq).toBe(l.approved > 0 && l.approved < (items[k]!.moq ?? 0)));
    }
  });

  it("P2: every quantity is 0 or more and a whole number of packs", () => {
    const next = random(2);
    for (let n = 0; n < 100; n++) {
      const items = randomItems(next, 30);
      for (const [k, l] of suggestOrder(items, { ...inputs, budget: n % 2 ? (next() * 800).toFixed(2) : null }).entries()) {
        const pack = items[k]!.packSize ?? 1;
        for (const q of [l.needed, l.approved]) {
          expect(q).toBeGreaterThanOrEqual(0);
          expect(q % pack).toBe(0);
        }
        expect(l.approved).toBeLessThanOrEqual(l.needed);
      }
    }
  });

  it("P3: the approved total stays within the budget, which never changes what is needed", () => {
    const next = random(3);
    for (let n = 0; n < 100; n++) {
      const items = randomItems(next, 30);
      const budget = (next() * 1200).toFixed(2);
      const cut = suggestOrder(items, { ...inputs, budget });
      expect(spent(items, cut) <= toMicros(budget)).toBe(true);
      expect(cut.map((l) => l.needed)).toEqual(suggestOrder(items, inputs).map((l) => l.needed));
    }
  });
});

describe("quantities a person set", () => {
  it("stay as set, keep the needed quantity visible, and are flagged under MOQ", () => {
    expect(one({ fixedQty: 5, packSize: 12, moq: 24 })).toMatchObject({ needed: 36, approved: 5, belowMoq: true });
    expect(one({ fixedQty: 0 })).toMatchObject({ needed: 30, approved: 0 });
    expect(one({ fixedQty: 6, vendorOnly: true })).toMatchObject({ status: "vendor_only", needed: 0, approved: 6 });
  });

  it("are paid for first, and only they can take the total over the budget", () => {
    const next = random(11);
    for (let run = 0; run < 200; run++) {
      const items = randomItems(next, 25).map((i) => (next() < 0.2 ? { ...i, fixedQty: Math.floor(next() * 30) } : i));
      const budget = (next() * 800).toFixed(2);
      const lines = suggestOrder(items, { ...inputs, budget });
      const fixed = spent(items, lines.map((l, n) => ({ ...l, approved: items[n]!.fixedQty ?? 0 })));
      const total = spent(items, lines);
      expect(total <= toMicros(budget) || total === fixed).toBe(true);
      lines.forEach((l, n) => items[n]!.fixedQty != null && expect(l.approved).toBe(items[n]!.fixedQty));
    }
  });
});

describe("addOns", () => {
  it("lists unordered sellers with under 30 days of cover, lowest first", () => {
    const lines = suggestOrder(
      [item({ itemId: "a", onHand: 29 }), item({ itemId: "b", onHand: 25, fixedQty: 0 }), item({ itemId: "c", onHand: 31 }), item({ itemId: "d", onHand: 5 }), item({ itemId: "e", onHand: 5, vendorOnly: true })],
      { ...inputs, daysToNextOrder: 7 },
    );
    expect(addOns(lines).map((l) => l.itemId)).toEqual(["b", "a"]);
  });
});
