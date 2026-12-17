import { describe, expect, it } from "vitest";
import {
  checkCorrection,
  checkReceivingChange,
  invoiceSubtotal,
  planClose,
  planReopen,
  quantityReceived,
  shelfAdjustment,
  spreadUnitCost,
  startingCost,
} from "./receiving";
import { acmeReceipt } from "./testing/receiptFixture";
import type { ReceivingCount, ReceivingLot } from "./types";

function lot(overrides: Partial<ReceivingLot> = {}): ReceivingLot {
  return {
    handle: "lot-acme-wholesale-88213-v1001",
    receiptHandle: "receipt-acme-wholesale-88213",
    itemId: "1001",
    distributorHandle: "acme-wholesale",
    offerHandle: "acme-wholesale--d8123",
    enteredCost: { amount: "2.50", currencyCode: "USD" },
    quantityReceived: 0,
    unitCostPaid: { amount: "2.50", currencyCode: "USD" },
    dateReceived: "2026-12-15",
    receivedBy: "Ana",
    status: "open",
    source: "receiving",
    costBasis: "invoice",
    ...overrides,
  };
}

function count(overrides: Partial<ReceivingCount> = {}): ReceivingCount {
  return {
    handle: "rc-1",
    receiptHandle: "receipt-acme-wholesale-88213",
    lotHandle: "lot-acme-wholesale-88213-v1001",
    kind: "count",
    quantity: 6,
    enteredBy: "Ana",
    enteredAt: "2026-12-15T14:05:00Z",
    status: "posted",
    ...overrides,
  };
}

describe("R5: received is the sum of posted counts", () => {
  it("counts posted counts and corrections, not pending ones", () => {
    const counts = [
      count({ handle: "rc-1", quantity: 6 }),
      count({ handle: "rc-2", quantity: 60 }),
      count({ handle: "rc-3", kind: "correction", quantity: -54, corrects: "rc-2" }),
      count({ handle: "rc-4", quantity: 5, status: "pending" }),
    ];
    expect(quantityReceived(counts)).toBe(12);
  });
});

describe("corrections", () => {
  const counts = [count({ handle: "rc-1", quantity: 60 })];
  const fix = (q: number, extra: Partial<ReceivingCount> = {}) =>
    count({ handle: "rc-9", kind: "correction", quantity: q, corrects: "rc-1", status: "pending", ...extra });

  it("allows taking back up to what the count added", () => {
    expect(() => checkCorrection(fix(-54), counts)).not.toThrow();
    expect(() => checkCorrection(fix(-60), counts)).not.toThrow();
  });
  it("refuses more than the count added, counting earlier corrections", () => {
    expect(() => checkCorrection(fix(-61), counts)).toThrow();
    const withEarlier = [...counts, fix(-50, { handle: "rc-8", status: "posted" })];
    expect(() => checkCorrection(fix(-10), withEarlier)).not.toThrow();
    expect(() => checkCorrection(fix(-11), withEarlier)).toThrow();
  });
  it("ignores itself on a retry", () => {
    expect(() => checkCorrection(fix(-60), [...counts, fix(-60)])).not.toThrow();
  });
  it("must be negative and point at a posted count on the same lot", () => {
    expect(() => checkCorrection(fix(5), counts)).toThrow();
    expect(() => checkCorrection(fix(-1, { corrects: "rc-404" }), counts)).toThrow();
    expect(() => checkCorrection(fix(-1), [count({ handle: "rc-1", status: "pending" })])).toThrow();
    expect(() => checkCorrection(fix(-1), [count({ handle: "rc-1", lotHandle: "lot-other" })])).toThrow();
    expect(() => checkCorrection(fix(-1, { corrects: "rc-8" }), [...counts, fix(-1, { handle: "rc-8", status: "posted" })])).toThrow();
  });
});

describe("R8: shelf count", () => {
  it("is the difference from on-hand, with the reason by direction", () => {
    expect(shelfAdjustment(lot({ shelfCount: 7, onHandBefore: 4 }))).toEqual({ delta: 3, reason: "correction" });
    expect(shelfAdjustment(lot({ shelfCount: 2, onHandBefore: 4 }))).toEqual({ delta: -2, reason: "shrinkage" });
  });
  it("changes nothing when it matches or wasn't entered", () => {
    expect(shelfAdjustment(lot({ shelfCount: 4, onHandBefore: 4 }))).toBeNull();
    expect(shelfAdjustment(lot())).toBeNull();
  });
});

describe("R2: the stock changes receiving may make", () => {
  const base = { itemId: "1001", idempotencyKey: "rc-1", referenceId: "rc-1" };
  it("allows counts, correction counts and shelf counts", () => {
    expect(() => checkReceivingChange({ ...base, delta: 6, reason: "received" })).not.toThrow();
    expect(() => checkReceivingChange({ ...base, delta: -5, reason: "correction" })).not.toThrow();
    const shelf = { itemId: "1001", idempotencyKey: "count-lot-a-1-1", referenceId: "lot-a-1-1" };
    expect(() => checkReceivingChange({ ...shelf, delta: 2, reason: "correction" })).not.toThrow();
    expect(() => checkReceivingChange({ ...shelf, delta: -2, reason: "shrinkage" })).not.toThrow();
  });
  it("refuses anything else", () => {
    expect(() => checkReceivingChange({ ...base, delta: -6, reason: "received" })).toThrow();
    expect(() => checkReceivingChange({ ...base, delta: 6, reason: "correction" })).toThrow();
    expect(() => checkReceivingChange({ ...base, delta: 0, reason: "received" })).toThrow();
    expect(() => checkReceivingChange({ ...base, delta: -1, reason: "damaged" })).toThrow();
    expect(() => checkReceivingChange({ ...base, referenceId: "rc-2", delta: 6, reason: "received" })).toThrow();
    expect(() => checkReceivingChange({ ...base, idempotencyKey: "adj-1", referenceId: "adj-1", delta: -1, reason: "shrinkage" })).toThrow();
  });
});

describe("C6: freight and the invoice discount spread by value", () => {
  it("scales each entered cost by (subtotal + freight − discount) ÷ subtotal, rounded once to the cent", () => {
    // 12 × 2.50 + 6 × 4.00 = 54.00; freight 5.40 is 10%.
    expect(spreadUnitCost("2.50", "54.00", "5.40", "0.00")).toBe("2.75");
    expect(spreadUnitCost("4.00", "54.00", "5.40", "0.00")).toBe("4.40");
    expect(spreadUnitCost("4.00", "54.00", "0.00", "5.40")).toBe("3.60");
    expect(spreadUnitCost("4.00", "54.00", "0.00", "0.00")).toBe("4.00");
    expect(spreadUnitCost("4.00", "0.00", "0.00", "0.00")).toBe("4.00");
  });
  it("the subtotal is entered cost × units received", () => {
    expect(invoiceSubtotal([lot({ quantityReceived: 12 }), lot({ handle: "b", quantityReceived: 6, enteredCost: { amount: "4.00", currencyCode: "USD" } })])).toBe("54.00");
  });
});

describe("Close plan (C5, C6)", () => {
  const lots = [
    lot({ quantityReceived: 12 }),
    lot({ handle: "lot-acme-wholesale-88213-v1002", itemId: "1002", quantityReceived: 6, enteredCost: { amount: "4.00", currencyCode: "USD" }, unitCostPaid: { amount: "4.00", currencyCode: "USD" } }),
  ];
  const counts = new Map(lots.map((l) => [l.handle, [count({ lotHandle: l.handle, quantity: l.quantityReceived })]]));
  const ok = { freight: "5.40", confirmed: true, by: "Ben", at: "2026-12-16T10:00:00Z" };

  it("is refused without the confirmation", () => {
    const plan = planClose(acmeReceipt(), lots, counts, { ...ok, confirmed: false });
    expect(plan.ok).toBe(false);
  });
  it("is refused while a count is pending, and names it", () => {
    const pending = new Map(counts);
    pending.set(lots[0]!.handle, [count({ handle: "rc-p", status: "pending" })]);
    const plan = planClose(acmeReceipt(), lots, pending, ok);
    expect(plan).toMatchObject({ ok: false, pendingCounts: ["rc-p"] });
  });
  it("refuses badly typed money, a discount bigger than the invoice, and freight with nothing to spread over", () => {
    expect(planClose(acmeReceipt(), lots, counts, { ...ok, freight: "5.4" }).ok).toBe(false);
    expect(planClose(acmeReceipt(), lots, counts, { ...ok, freight: "0.00", invoiceDiscount: "60.00" }).ok).toBe(false);
    expect(planClose(acmeReceipt(), [], new Map(), ok).ok).toBe(false);
    expect(planClose(acmeReceipt(), [], new Map(), { ...ok, freight: "0.00" }).ok).toBe(true);
  });
  it("sets unit costs, closes lots and receipt, records who, when and the values", () => {
    const plan = planClose(acmeReceipt(), lots, counts, { ...ok, invoiceDiscount: "2.70" });
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.lots.map((l) => [l.unitCostPaid?.amount, l.status])).toEqual([["2.63", "closed"], ["4.20", "closed"]]);
    expect(plan.receipt).toMatchObject({ status: "closed", closedBy: "Ben", freight: { amount: "5.40" }, invoiceDiscount: { amount: "2.70" } });
    expect(plan.receipt.history.at(-1)).toMatchObject({ what: "close", freight: "5.40", invoiceDiscount: "2.70", by: "Ben" });
    expect(plan.summary).toMatchObject({ products: 2, units: 18, subtotal: "54.00", total: "56.70" });
  });
  it("closing a closed invoice with the same values changes nothing; with other values it's an edit, logged (C5)", () => {
    const first = planClose(acmeReceipt(), lots, counts, ok);
    if (!first.ok) throw new Error(first.reason);
    const again = planClose(first.receipt, first.lots, counts, ok);
    expect(again).toMatchObject({ ok: true, changed: false, lots: [] });
    if (again.ok) expect(again.receipt).toBe(first.receipt);
    const edit = planClose(first.receipt, first.lots, counts, { ...ok, freight: "6.00", by: "Cy" });
    expect(edit).toMatchObject({ ok: true, changed: true, receipt: { status: "closed", freight: { amount: "6.00" }, closedBy: "Cy" } });
    if (edit.ok) expect(edit.receipt.history.at(-1)).toMatchObject({ what: "close", freight: "6.00", previous: { freight: "5.40", invoiceDiscount: "0.00" }, by: "Cy" });
  });
});

describe("Reopen plan", () => {
  it("opens the receipt and its lots and logs who and when, leaving costs alone", () => {
    const closed = acmeReceipt({ status: "closed", freight: { amount: "5.40", currencyCode: "USD" } });
    const plan = planReopen(closed, [lot({ status: "closed", unitCostPaid: { amount: "2.75", currencyCode: "USD" } })], { by: "Cy", at: "t" });
    expect(plan.receipt.status).toBe("open");
    expect(plan.receipt.history.at(-1)).toEqual({ what: "reopen", by: "Cy", at: "t" });
    expect(plan.lots[0]).toMatchObject({ status: "open", unitCostPaid: { amount: "2.75" } });
  });
  it("on an open receipt only puts right lots left closed", () => {
    const plan = planReopen(acmeReceipt(), [lot()], { by: "Cy", at: "t" });
    expect(plan).toMatchObject({ changed: false, lots: [] });
  });
});

describe("starting cost on the Receive product panel", () => {
  it("takes this invoice's lot cost, then the offer, then Shopify's cost per item, else empty", () => {
    expect(startingCost({ lotCost: "2.50", offerCost: "2.40", shopifyCost: "2.00" })).toEqual({ cost: "2.50", source: "lot" });
    expect(startingCost({ offerCost: "2.4", shopifyCost: "2.00" })).toEqual({ cost: "2.40", source: "offer" });
    expect(startingCost({ offerCost: "0.00", shopifyCost: "2" })).toEqual({ cost: "2.00", source: "shopify" });
    expect(startingCost({ shopifyCost: "0.00" })).toEqual({ cost: "", source: "none" });
    expect(startingCost({})).toEqual({ cost: "", source: "none" });
  });
});
