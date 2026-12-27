import { beforeEach, describe, expect, it, vi } from "vitest";
import { typedItemId, type OrderPlan } from "@zei-ops/core";
import type { StoredOffer, StoredPlan, StoredRequest } from "@zei-ops/adapter-shopify";

/** Build order's server side over an in-memory store: what the page is given, saving a draft, and the steps of a sent order. */

const w = vi.hoisted(() => ({
  plans: new Map<string, any>(),
  offers: [] as any[],
  requests: [] as any[],
  arrivals: [] as any[],
  sales: new Map<string, { vendor: string; days: Record<string, number> }>(),
  items: new Map<string, any>(),
  bills: [] as any[],
  lots: {} as Record<string, any[]>,
  billsFail: false,
  n: 0,
}));
const distributors = [
  { id: "gid://shopify/Metaobject/900", handle: "acme", name: "Acme Wholesale", orderIntervalDays: 14, orderMinimum: "100.00", daysToPay: 30, reserved: false },
  { id: "gid://shopify/Metaobject/901", handle: "northside", name: "Northside Distributors", reserved: false },
];

vi.mock("@zei-ops/adapter-shopify", () => {
  class PlanChanged extends Error {}
  const summary = (p: any) => ({ ...p, lineIds: p.lines.map((l: any) => l.itemId) });
  return {
    PlanChanged,
    patient: (g: unknown) => g,
    listDistributors: async () => distributors,
    receivingLocation: async () => ({ id: "gid://shopify/Location/1" }),
    loadAllOffers: async () => w.offers,
    openRequests: async () => w.requests,
    orderableItems: async (_g: unknown, _l: string, ids: string[]) => ids.flatMap((id) => (w.items.has(id) ? [w.items.get(id)] : [])),
    findVariantsByCode: async (_g: unknown, code: string) => [...w.items.values()].filter((i) => i.barcode === code),
    listPlans: async () => [...w.plans.values()].map(summary),
    loadPlan: async (_g: unknown, h: string) => (w.plans.has(h) ? structuredClone(w.plans.get(h)) : null),
    withLines: async (_g: unknown, p: any) => p,
    savePlan: async (_g: unknown, p: any, _d: unknown, version: string | null) => {
      if ((w.plans.get(p.handle)?.version ?? null) !== version) throw new PlanChanged("changed");
      const next = { ...structuredClone(p), version: `v${++w.n}` };
      w.plans.set(p.handle, next);
      return next;
    },
    arrivedSince: async () => w.arrivals,
    receivedLinesFor: async () => [],
    receiptBills: async () => {
      if (w.billsFail) throw new Error("Shopify is busy");
      return w.bills;
    },
    receivingRecords: () => ({ lotsForReceipt: async (h: string) => w.lots[h] ?? [] }),
  };
});
vi.mock("../apps/shopify-admin/app/salesHistory.server", () => ({
  salesFor: () => {
    const pick = (f: (id: string, s: { vendor: string }) => boolean) => new Map([...w.sales].filter(([id, s]) => f(id, s)).map(([id, s]) => [id, s.days]));
    return {
      coverage: async () => ({ finishedAt: "", throughDay: "2026-12-25", firstDay: "2025-12-26", orders: 1 }),
      forVendor: async (v: string) => pick((_i, s) => s.vendor === v),
      forItems: async (ids: string[]) => pick((i) => ids.includes(i)),
      withVendor: async () => new Set<string>(),
    };
  },
}));
vi.mock("../apps/shopify-admin/app/ledger.server", () => ({ ledgerLotHandlesByPrefix: async () => [] }));
vi.mock("../apps/shopify-admin/app/zei.server", () => ({ receivingConfig: { location: () => undefined } }));

import { changeStatus, loadBuildOrder, loadPurchaseOrder, lookUpItems, saveDraft, type SaveOrder } from "../apps/shopify-admin/app/buildOrder.server";
import { buildOrder, planLines } from "../apps/shopify-admin/app/buildOrder";

const graphql = async () => ({ shop: { name: "Corner Store", ianaTimezone: "America/New_York" } });
const item = (itemId: string) => ({ itemId, title: `Item ${itemId}`, barcode: `99${itemId}`, price: "5.00", onHand: 0, costPerItem: "2.00", color: "Red", size: "" });
const offer = (itemId: string, over: Partial<StoredOffer> = {}) =>
  ({ id: `gid://shopify/Metaobject/5${itemId}`, handle: `acme-${itemId}`, itemId, distributorHandle: "acme", status: "active", unitCost: { amount: "1.50" }, priceDate: "2026-12-01", vendorItemId: `AC-${itemId}`, packSize: 12, ...over }) as StoredOffer;
const load = (plan = "") => loadBuildOrder("shop", graphql as never, { distributor: "acme", plan, recentDays: 0 });
const draft = (view: Awaited<ReturnType<typeof load>>, over: Partial<SaveOrder> = {}): SaveOrder => ({
  handle: view.handle, version: null, distributor: "acme", plannedDate: view.today, days: 14, recentDays: 60, budget: "", notes: "",
  lines: planLines(buildOrder(view, {}, { days: 14, recentDays: 60, budget: "" })), ...over,
});

beforeEach(() => {
  w.plans.clear();
  w.sales.clear();
  w.items.clear();
  w.requests = [];
  w.arrivals = [];
  w.bills = [];
  w.lots = {};
  w.billsFail = false;
  w.offers = [offer("1")];
  for (const id of ["1", "2", "3"]) w.items.set(id, item(id));
  w.sales.set("1", { vendor: "Other brand", days: { "2026-12-20": 60 } });
  w.sales.set("2", { vendor: "Acme Wholesale", days: { "2026-12-20": 60 } });
  w.sales.set("3", { vendor: "Northside Distributors", days: { "2026-12-20": 60 } });
});

describe("opening an order", () => {
  it("lists what the distributor offers and what carries its Vendor, and nobody else's", async () => {
    const v = await load();
    expect(v.items.map((i) => [i.itemId, i.vendorOnly, i.packSize, i.recentUnits]).sort()).toEqual([["1", false, 12, 60], ["2", true, 1, 60]]);
    expect(v.handle).toBe(`plan-acme-${v.today}-1`);
  });

  it("leaves out an archived product, unless it is already on the order", async () => {
    const s = await saveDraft(graphql as never, draft(await load()));
    w.items.set("1", { ...item("1"), inactive: "archived" });
    expect((await load()).items.map((i) => i.itemId)).toEqual(["2"]);
    expect((await load(s.handle)).items.map((i) => i.itemId).sort()).toEqual(["1", "2"]);
  });

  it("remembers pack sizes from placed orders, not from drafts or cancelled ones", async () => {
    const v = await load();
    const d = draft(v);
    const line = { itemId: "2", suggestedQty: 0, approvedQty: 6, belowMoq: false, packSize: 6, requestRefs: [] };
    const s = await saveDraft(graphql as never, { ...d, lines: [line] });
    expect((await load()).packs).toEqual({});
    await changeStatus("shop", graphql as never, { ...s, to: "sent" });
    const again = await load();
    expect(again.packs).toEqual({ 2: 6 });
    expect(again.items.find((i) => i.itemId === "2")).toMatchObject({ packSize: 6, vendorOnly: false });
  });

  it("adds any other product by its code", async () => {
    expect(await lookUpItems("shop", graphql as never, { distributor: "acme", code: "993", recentDays: 60 })).toMatchObject([{ itemId: "3", vendorOnly: false, recentUnits: 60 }]);
    expect(await lookUpItems("shop", graphql as never, { distributor: "acme", code: "nope", recentDays: 60 })).toEqual([]);
  });

  it("a request already on a sent order isn't counted again", async () => {
    const r = { id: "gid://shopify/Metaobject/70", itemId: "1", quantity: 2, requestedAt: "2026-12-20T15:00:00.000Z", status: "open", photoRefs: [], photos: [] } as unknown as StoredRequest;
    w.requests = [r];
    const v = await load();
    expect(v.requests["1"]).toHaveLength(1);
    const s = await saveDraft(graphql as never, draft(v));
    await changeStatus("shop", graphql as never, { ...s, to: "sent" });
    const again = await load();
    expect(again.requests["1"]).toBeUndefined();
    expect(again.onOrder["1"]).toMatchObject({ units: 24, held: 2 });
    expect(again.handle).toBe(`plan-acme-${v.today}-2`);
  });
});

describe("unpaid bills beside the budget", () => {
  const receipt = (n: number, over: object = {}) => ({ handle: `receipt-acme-${n}`, distributorHandle: "acme", invoiceNumber: String(n), invoiceDate: "2020-01-01", status: "closed", ...over });

  it("adds up what nobody has marked paid", async () => {
    w.bills = [receipt(1, { freight: { amount: "5.00" } }), receipt(2, { paidAt: "2026-12-20T12:00:00Z" }), receipt(3, { distributorHandle: "northside" })];
    for (const n of [1, 2, 3]) w.lots[`receipt-acme-${n}`] = [{ quantityReceived: 10, enteredCost: { amount: "2.00" } }];
    const { bills } = await load();
    expect(bills!.total).toBe("45.00");
    expect(bills!.groups.map((g) => [g.kind, g.total])).toEqual([["overdue", "25.00"], ["unknown", "20.00"]]);
  });

  it("an order can still be built when they can't be read", async () => {
    w.billsFail = true;
    const v = await load();
    expect(v.bills).toBeNull();
    expect(v.items).toHaveLength(2);
  });
});

describe("products that aren't in Shopify", () => {
  const typed = { name: "Shea Curl Cream", itemNumber: "SC-12" };
  const asked = { id: "gid://shopify/Metaobject/71", handle: "req-1", barcode: "0123", quantity: 2, requestedBy: "Dana", requestedAt: "2026-12-20T15:00:00.000Z", status: "open" } as unknown as StoredRequest;
  const line = { itemId: typedItemId(typed), typed, newItem: true, suggestedQty: 0, approvedQty: 12, unitCost: "2.00", belowMoq: false, packSize: 1, requestRefs: [asked.id] };

  it("one typed on an order reopens, prints, and takes its request off the list once sent", async () => {
    w.requests = [asked];
    const v = await load();
    expect(v.notInCatalog.map((n) => n.asked)).toEqual([[{ ref: asked.id, quantity: 2, requestedAt: asked.requestedAt }]]);
    const s = await saveDraft(graphql as never, draft(v, { lines: [line], newItemShare: 20 }));
    const again = await load(s.handle);
    expect(again.saved).toMatchObject({ newItemShare: 20, lines: [{ typed, requestRefs: [asked.id] }] });
    expect(again.notInCatalog).toHaveLength(1); // still a draft
    const po = await loadPurchaseOrder("shop", graphql as never, s.handle);
    expect(po.lines).toMatchObject([{ title: "Shea Curl Cream", itemNumber: "SC-12", quantity: 12, unitCost: "2.00", arrived: null }]);
    await changeStatus("shop", graphql as never, { ...s, to: "sent" });
    const next = await load();
    expect(next.notInCatalog).toEqual([]);
    expect(next.lastNewItems).toEqual({ set: 20, used: 100, plannedDate: v.today });
  });

  it("refuses a typed line whose name doesn't fit its id, and a share that isn't a percent", async () => {
    const v = await load();
    await expect(saveDraft(graphql as never, draft(v, { newItemShare: 20, lines: [{ ...line, itemId: "typed-x" }] }))).rejects.toThrow(/can't be saved/);
    await expect(saveDraft(graphql as never, draft(v, { newItemShare: 20, lines: [{ ...line, typed: undefined }] }))).rejects.toThrow(/can't be saved/);
    await expect(saveDraft(graphql as never, draft(v, { lines: [line] }))).rejects.toThrow(/share for new items/);
    await expect(saveDraft(graphql as never, draft(v, { newItemShare: 101 }))).rejects.toThrow(/percent/);
    expect(w.plans.size).toBe(0);
  });
});

describe("saving a draft", () => {
  it("saves and reopens, and takes the next number when someone else took this one", async () => {
    const v = await load();
    const first = await saveDraft(graphql as never, draft(v));
    const second = await saveDraft(graphql as never, draft(v, { notes: "mine" }));
    expect([first.handle, second.handle]).toEqual([`plan-acme-${v.today}-1`, `plan-acme-${v.today}-2`]);
    expect((await load(first.handle)).saved).toMatchObject({ version: first.version, daysToNextOrder: 14 });
  });

  it("refuses values that can't be right, and saves nothing", async () => {
    const v = await load();
    const d = draft(v);
    const bad = (over: object) => [{ ...d.lines[0]!, ...over }];
    for (const over of [{ budget: "lots" }, { days: -1 }, { distributor: "nobody" }, { handle: "plan-northside-1" }, { lines: bad({ approvedQty: 1.5 }) }, { lines: bad({ unitCost: "abc" }) }, { lines: bad({ offerRef: "x" }) }])
      await expect(saveDraft(graphql as never, { ...d, ...over } as SaveOrder)).rejects.toThrow();
    expect(w.plans.size).toBe(0);
  });

  it("refuses to change an order that was sent meanwhile", async () => {
    const v = await load();
    const s = await saveDraft(graphql as never, draft(v));
    await changeStatus("shop", graphql as never, { ...s, to: "sent" });
    await expect(saveDraft(graphql as never, draft(v, { version: s.version }))).rejects.toThrow("sent or closed");
    await expect(load(s.handle)).rejects.toThrow("Only a draft");
  });
});

describe("a saved order's steps", () => {
  const status = (h: string) => (w.plans.get(h) as StoredPlan & OrderPlan).status;

  it("goes to sent, received and back, and a repeated tap changes nothing", async () => {
    const s = await saveDraft(graphql as never, draft(await load()));
    await changeStatus("shop", graphql as never, { ...s, to: "sent" });
    await changeStatus("shop", graphql as never, { ...s, to: "sent" });
    const po = await loadPurchaseOrder("shop", graphql as never, s.handle);
    expect(po).toMatchObject({ status: "sent", storeName: "Corner Store", lines: [{ itemNumber: "AC-1", color: "Red", quantity: 24, unitCost: "1.50" }] });
    await changeStatus("shop", graphql as never, { handle: s.handle, version: po.version, to: "received" });
    expect(status(s.handle)).toBe("received");
    await expect(changeStatus("shop", graphql as never, { handle: s.handle, version: po.version, to: "sent" })).rejects.toThrow();
    await changeStatus("shop", graphql as never, { handle: s.handle, version: w.plans.get(s.handle).version, to: "sent" });
    await expect(changeStatus("shop", graphql as never, { handle: s.handle, version: w.plans.get(s.handle).version, to: "nonsense" as never })).rejects.toThrow("can't be marked");
  });

  it("an order set back to draft by mistake can go back to its old sent date, also after an edit", async () => {
    const d = draft(await load());
    const s = await saveDraft(graphql as never, d);
    await changeStatus("shop", graphql as never, { ...s, to: "sent" });
    w.plans.get(s.handle).sentAt = "2026-12-01T15:00:00.000Z";
    const v = () => ({ handle: s.handle, version: w.plans.get(s.handle).version });
    await changeStatus("shop", graphql as never, { ...v(), to: "draft" });
    await saveDraft(graphql as never, { ...d, ...v(), notes: "edited" });
    await changeStatus("shop", graphql as never, { ...v(), to: "sent", keepSentDate: true });
    expect(w.plans.get(s.handle)).toMatchObject({ sentAt: "2026-12-01T15:00:00.000Z", notes: "edited" });
    await changeStatus("shop", graphql as never, { ...v(), to: "draft" });
    await changeStatus("shop", graphql as never, { ...v(), to: "sent" });
    expect(Date.parse(w.plans.get(s.handle).sentAt)).toBeGreaterThan(Date.parse("2026-12-02"));
  });

  it("prints the current item number, not a discontinued one", async () => {
    const s = await saveDraft(graphql as never, draft(await load()));
    w.offers = [offer("1"), offer("1", { id: "gid://shopify/Metaobject/59", handle: "z", status: "discontinued", vendorItemId: "OLD-1" } as never)];
    expect((await loadPurchaseOrder("shop", graphql as never, s.handle)).lines[0]!.itemNumber).toBe("AC-1");
  });

  it("an order with no quantities can't be sent", async () => {
    const d = draft(await load());
    const s = await saveDraft(graphql as never, { ...d, lines: d.lines.map((l) => ({ ...l, approvedQty: 0 })) });
    await expect(changeStatus("shop", graphql as never, { ...s, to: "sent" })).rejects.toThrow("Nothing on this order");
  });
});
