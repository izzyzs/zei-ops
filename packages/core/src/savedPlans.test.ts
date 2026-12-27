import { describe, expect, it } from "vitest";
import type { CustomerRequest } from "./requests";
import {
  arrivedByLine, canChangeStatus, cheaperElsewhere, cleanTyped, coveredRequests, isTypedId, markReceived, newItemPercent, notInCatalog, onOrder, perUnit, planLineAmount, reopenReceived, requestsCovered, salesTotals, typedItemId,
  type ArrivedUnits, type OpenRequests, type OrderPlan, type PlanLine,
} from "./savedPlans";
import type { SupplierOffer } from "./types";

const now = new Date("2026-12-26T12:00:00Z");
const line = (itemId: string, approvedQty: number, over: Partial<PlanLine> = {}): PlanLine => ({ itemId, suggestedQty: approvedQty, approvedQty, belowMoq: false, requestRefs: [], ...over });
const plan = (n: number, sent: string, lines: PlanLine[], over: Partial<OrderPlan> = {}): OrderPlan => ({
  handle: `p${n}`, distributorHandle: "acme", status: "sent", plannedDate: sent, sentAt: `${sent}T12:00:00.000Z`, daysToNextOrder: 14, lines, ...over,
});
const came = (day: string, itemId: string, units: number, distributorHandle = "acme"): ArrivedUnits => ({ distributorHandle, itemId, units, openedAt: `${day}T15:00:00.000Z` });
const units = (plans: OrderPlan[], arrivals: ArrivedUnits[] = [], requests: OpenRequests = new Map()) => onOrder(plans, arrivals, requests, now).get("1")?.units ?? 0;

describe("units on order", () => {
  it("counts sent plans only", () => {
    const p = [line("1", 12)];
    expect(units([plan(1, "2026-12-20", p)])).toBe(12);
    for (const status of ["draft", "received", "cancelled"] as const) expect(units([plan(1, "2026-12-20", p, { status })])).toBe(0);
  });

  it("goes down as the item arrives from that distributor on invoices opened after the plan was sent", () => {
    const p = [plan(1, "2026-12-10", [line("1", 12)])];
    expect(units(p, [came("2026-12-15", "1", 5)])).toBe(7);
    expect(units(p, [came("2026-12-15", "1", 50)])).toBe(0);
    expect(units(p, [came("2026-12-09", "1", 5)])).toBe(12);
    expect(units(p, [came("2026-12-15", "1", 5, "other")])).toBe(12);
    expect(units(p, [came("2026-12-15", "2", 5)])).toBe(12);
  });

  it("fills the oldest plan first, and a received plan keeps only what had arrived", () => {
    const two = [plan(2, "2026-12-14", [line("1", 6)]), plan(1, "2026-12-10", [line("1", 12)])];
    expect(Object.fromEntries(arrivedByLine(two, [came("2026-12-15", "1", 14)]))).toEqual({ "p1-v1": 12, "p2-v1": 2 });
    const closed = [two[0]!, plan(1, "2026-12-10", [line("1", 12, { receivedQty: 3 })], { status: "received" })];
    expect(units(closed, [came("2026-12-15", "1", 3)])).toBe(6);
    expect(units(closed, [came("2026-12-15", "1", 3), came("2026-12-20", "1", 4)])).toBe(2);
  });

  it("doesn't let a forgotten plan take a newer plan's delivery", () => {
    const both = [plan(1, "2026-11-01", [line("1", 12)]), plan(2, "2026-12-10", [line("1", 12)])];
    expect(units(both, [came("2026-12-15", "1", 12)])).toBe(0);
    expect(Object.fromEntries(arrivedByLine(both, [came("2026-12-15", "1", 14)]))).toEqual({ "p2-v1": 12, "p1-v1": 2 });
  });

  it("stops after 30 days", () => {
    expect(units([plan(1, "2026-11-27", [line("1", 12)])])).toBe(12);
    expect(units([plan(1, "2026-11-25", [line("1", 12)])])).toBe(0);
  });

  it("holds units for linked requests that are still open", () => {
    const p = [plan(1, "2026-12-10", [line("1", 12, { requestRefs: ["a", "b"] })])];
    expect(onOrder(p, [], new Map([["a", { quantity: 2, requestedAt: "2026-12-01" }]]), now).get("1")).toMatchObject({ units: 12, held: 2 });
    expect(onOrder(p, [came("2026-12-11", "1", 11)], new Map([["a", { quantity: 2, requestedAt: "2026-12-01" }]]), now).get("1")).toMatchObject({ units: 1, held: 1 });
  });
});

describe("requests a plan covers", () => {
  const open: OpenRequests = new Map([["a", { quantity: 5, requestedAt: "2026-12-01" }], ["b", { quantity: 5, requestedAt: "2026-12-02" }]]);
  const l = line("1", 12, { requestRefs: ["a", "b", "closed"] });
  const p = (over: Partial<OrderPlan> = {}, sent = "2026-12-10") => [plan(1, sent, [l], over)];
  const covered = (plans: OrderPlan[], arrivals: ArrivedUnits[] = [], received: PlanLine[] = []) => [...coveredRequests(plans, received, arrivals, open, now)];
  it("don't count again while on order or once arrived, and do after a cancel, an expiry or a receipt without the item", () => {
    expect(covered(p())).toEqual(["a", "b"]);
    expect(covered(p(), [came("2026-12-12", "1", 12)])).toEqual(["a", "b"]);
    expect(covered(p({}, "2026-11-01"), [came("2026-11-05", "1", 12)])).toEqual(["a", "b"]);
    expect(covered([], [], [{ ...l, receivedQty: 12 }])).toEqual(["a", "b"]);
    expect(covered(p({ status: "draft" }))).toEqual([]);
    expect(covered(p({ status: "cancelled" }))).toEqual([]);
    expect(covered(p({}, "2026-11-01"))).toEqual([]);
    expect(covered([], [], [{ ...l, receivedQty: 0 }])).toEqual([]);
  });

  it("counts again the ones a short delivery didn't fill", () => {
    expect(covered([], [], [{ ...l, receivedQty: 6 }])).toEqual(["a"]);
    expect(covered([], [], [{ ...l, receivedQty: 1 }])).toEqual([]);
    expect(covered(p({}, "2026-11-01"), [came("2026-11-05", "1", 6)])).toEqual(["a"]);
  });

  it("marking received keeps what arrived for this plan, and undoing it forgets that", () => {
    const [first, second] = [plan(1, "2026-12-10", [line("1", 12), line("2", 3)]), plan(2, "2026-12-14", [line("1", 6)])];
    const arrivals = [came("2026-12-15", "1", 14)];
    const done = markReceived(second!, [first!, second!], arrivals);
    expect([done.status, done.lines[0]!.receivedQty]).toEqual(["received", 2]);
    expect(markReceived(first!, [first!, second!], arrivals).lines.map((x) => x.receivedQty)).toEqual([12, 0]);
    expect(reopenReceived(done)).toEqual(second);
  });

  it("link oldest first, only in full", () => {
    const r = (id: string, quantity: number, day: string) => ({ id, quantity, requestedAt: day });
    const all = [r("c", 1, "2026-12-03"), r("a", 2, "2026-12-01"), r("b", 5, "2026-12-02")];
    expect(requestsCovered(all, 3).map((x) => x.id)).toEqual(["a", "c"]);
    expect(requestsCovered(all, 0)).toEqual([]);
  });
});

describe("not in the catalog", () => {
  const req = (over: Partial<CustomerRequest>): CustomerRequest => ({ handle: `r${Math.random()}`, quantity: 1, requestedBy: "Dana", requestedAt: "2026-12-01T00:00:00Z", status: "open", ...over });
  it("groups by barcode, else by link, and leaves out unconfirmed (Q2), closed and catalog ones", () => {
    const g = notInCatalog([
      req({ barcode: "111", quantity: 2 }), req({ barcode: "111", freeText: "pink one" }), req({ link: "https://a.example/x" }), req({ link: "https://a.example/x" }),
      req({ photoFile: "f1" }), req({ photoFile: "f2" }), req({ freeText: "some gel" }), req({ barcode: "222", status: "closed" }), req({ itemId: "9" }),
    ]);
    expect(g.map((x) => [x.barcode ?? x.link ?? x.photos[0], x.requests, x.units])).toEqual([["111", 2, 3], ["https://a.example/x", 2, 2], ["f1", 1, 1], ["f2", 1, 1]]);
    expect(g[0]!.notes).toEqual(["pink one"]);
    expect(g[0]!.asked.map((a) => a.quantity)).toEqual([2, 1]);
  });
});

describe("products typed on the order", () => {
  const typed = { name: "Shea Curl Cream", itemNumber: "SC-12" };
  const id = typedItemId(typed);
  const line = (over: Partial<PlanLine> = {}): PlanLine => ({ itemId: id, typed, suggestedQty: 0, approvedQty: 12, unitCost: "2.00", belowMoq: false, requestRefs: ["a"], ...over });
  const sent: OrderPlan = { handle: "plan-acme-1", distributorHandle: "acme", status: "sent", plannedDate: "2026-12-01", daysToNextOrder: 14, sentAt: "2026-12-01T12:00:00Z", lines: [line()] };
  const open = new Map([["a", { quantity: 3, requestedAt: "2026-11-30T00:00:00Z" }]]);

  it("the same name and number is the same product, however it is spaced or cased", () => {
    expect(typedItemId({ name: " shea  curl CREAM", itemNumber: "sc-12" })).toBe(id);
    expect(typedItemId({ name: typed.name })).not.toBe(id);
    expect([isTypedId(id), isTypedId("123")]).toEqual([true, false]);
    expect(cleanTyped({ name: " Shea\n Curl  Cream ", itemNumber: " " })).toEqual({ name: "Shea Curl Cream" });
    expect([cleanTyped({ name: "  " }), cleanTyped({ name: "x".repeat(201) })]).toEqual([null, null]);
  });

  it("covers its request while on order and once received, and not after a cancel or 30 days", () => {
    const at = (p: OrderPlan, now = "2026-12-10T00:00:00Z") => [...coveredRequests([p], p.status === "received" ? p.lines : [], [], open, new Date(now))];
    expect(at(sent)).toEqual(["a"]);
    expect(at({ ...sent, status: "cancelled" })).toEqual([]);
    expect(at(sent, "2027-01-15T00:00:00Z")).toEqual([]);
    const received = markReceived(sent, [sent], []);
    expect(received.lines[0]!.receivedQty).toBe(12);
    expect(at(received, "2027-01-15T00:00:00Z")).toEqual(["a"]);
  });

  it("gives the percent of an order that went to new items", () => {
    expect(newItemPercent({ lines: [line({ newItem: true }), line({ approvedQty: 36 }), line({ unitCost: undefined, newItem: true })] })).toBe(25);
    expect(newItemPercent({ lines: [line({ newItem: true })], budget: "240.00" })).toBe(10);
    expect(newItemPercent({ lines: [] })).toBe(0);
  });
});

describe("prices", () => {
  const offer = (distributorHandle: string, amount: string, over: Partial<SupplierOffer> = {}): SupplierOffer => ({
    handle: `${distributorHandle}--${amount}`, itemId: "1", distributorHandle, unitCost: { amount, currencyCode: "USD" }, priceSource: "invoice", priceDate: "2026-12-01", status: "active", ...over,
  });
  it("shows another distributor's current price only when it is 5% cheaper or more", () => {
    const at = (amount: string, over = {}) => cheaperElsewhere([offer("acme", "1.00"), offer("north", amount, over)], "acme", "10.00", "2026-12-26")?.distributorHandle;
    expect(at("9.50")).toBe("north");
    expect(at("9.51")).toBeUndefined();
    expect(at("5.00", { status: "discontinued" })).toBeUndefined();
    expect(cheaperElsewhere([offer("north", "5.00"), offer("north", "11.00", { priceDate: "2026-12-20" })], "acme", "10.00", "2026-12-26")).toBeNull();
    expect(cheaperElsewhere([offer("north", "5.00")], "acme", null, "2026-12-26")).toBeNull();
  });

  it("uses a dozen price as typed for the amount, and rounds the unit up for the budget", () => {
    expect(perUnit("10.00")).toBe("0.833334");
    expect(perUnit("12")).toBe("1.000000");
    expect(planLineAmount({ approvedQty: 24, dozenPrice: "10.00", unitCost: "0.83" })).toBe("20.00");
    expect(planLineAmount({ approvedQty: 3, unitCost: "2.50" })).toBe("7.50");
    expect(planLineAmount({ approvedQty: 3 })).toBeNull();
  });
});

describe("small rules", () => {
  it("adds up sales windows that end on the last full day", () => {
    const daily = { "2026-12-26": 100, "2026-12-25": 1, "2026-10-27": 2, "2026-10-26": 4, "2025-12-26": 8, "2025-12-25": 16 };
    expect(salesTotals(daily, "2026-12-25", 60)).toEqual({ recentUnits: 3, yearUnits: 15 });
  });
  it("lets every status step be undone", () => {
    for (const [a, b] of [["draft", "sent"], ["sent", "received"], ["draft", "cancelled"]] as const) expect([canChangeStatus(a, b), canChangeStatus(b, a)]).toEqual([true, true]);
    expect(canChangeStatus("draft", "received")).toBe(false);
  });
});
