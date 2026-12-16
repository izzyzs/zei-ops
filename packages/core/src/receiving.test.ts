import { describe, expect, it } from "vitest";
import {
  canMarkPageDone,
  checkCorrection,
  checkReceivingChange,
  lotStatus,
  planFinish,
  quantityReceived,
  shelfAdjustment,
  unitCostFor,
} from "./receiving";
import { acmeReceipt } from "./testing/receiptFixture";
import type { ReceivingCount, ReceivingLot } from "./types";

function lot(overrides: Partial<ReceivingLot> = {}): ReceivingLot {
  return {
    handle: "lot-acme-wholesale-88213-1",
    receiptHandle: "receipt-acme-wholesale-88213",
    lineNumber: 1,
    page: 1,
    itemId: "1001",
    distributorHandle: "acme-wholesale",
    offerHandle: "acme-wholesale--d8123",
    quantityInvoiced: 12,
    invoicePrice: { amount: "2.50", currencyCode: "USD" },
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
    lotHandle: "lot-acme-wholesale-88213-1",
    kind: "count",
    quantity: 6,
    enteredBy: "Ana",
    enteredAt: "2026-12-15T14:05:00Z",
    status: "posted",
    ...overrides,
  };
}

const confirmed = { confirmedPrice: { amount: "2.50", currencyCode: "USD" as const }, priceConfirmedBy: "Ben" };

describe("C1: a lot is checked only with its price confirmed and its count equal to the invoice", () => {
  it("is open until both hold", () => {
    expect(lotStatus(lot({ quantityReceived: 12 }), "open")).toBe("open");
    expect(lotStatus(lot({ ...confirmed, quantityReceived: 10 }), "open")).toBe("open");
    expect(lotStatus(lot({ ...confirmed, quantityReceived: 12 }), "open")).toBe("checked");
  });
  it("goes back to open when a count goes over or a correction takes it under", () => {
    expect(lotStatus(lot({ ...confirmed, quantityReceived: 13 }), "open")).toBe("open");
  });
});

describe("C2: short and over only at Finish", () => {
  it("never short or over on an open receipt", () => {
    for (const q of [0, 5, 12, 20]) {
      expect(["short", "over"]).not.toContain(lotStatus(lot({ ...confirmed, quantityReceived: q }), "open"));
    }
  });
  it("finished: under is short, over is over, equal is checked", () => {
    expect(lotStatus(lot({ ...confirmed, quantityReceived: 10 }), "finished")).toBe("short");
    expect(lotStatus(lot({ ...confirmed, quantityReceived: 14 }), "finished")).toBe("over");
    expect(lotStatus(lot({ ...confirmed, quantityReceived: 12 }), "finished")).toBe("checked");
  });
  it("a product not on the invoice stays not_on_invoice, open or finished, whatever was received", () => {
    const extra = lot({ lineNumber: undefined, quantityInvoiced: 0, quantityReceived: 2, ...confirmed });
    expect(lotStatus(extra, "open")).toBe("not_on_invoice");
    expect(lotStatus(extra, "finished")).toBe("not_on_invoice");
    expect(lotStatus({ ...extra, quantityReceived: 0 }, "finished")).toBe("not_on_invoice");
  });
});

describe("R5: received is the sum of posted counts", () => {
  it("counts posted counts and corrections, not pending or held ones", () => {
    const counts = [
      count({ handle: "rc-1", quantity: 6 }),
      count({ handle: "rc-2", quantity: 60 }),
      count({ handle: "rc-3", kind: "correction", quantity: -54, corrects: "rc-2" }),
      count({ handle: "rc-4", quantity: 5, status: "pending" }),
      count({ handle: "rc-5", quantity: 5, status: "held" }),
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

describe("unit cost", () => {
  it("spreads freight and discounts by the receipt's factor", () => {
    expect(unitCostFor({ costFactor: "1.100000" }, "2.50")).toBe("2.75");
    expect(() => unitCostFor({ costFactor: "1" }, "-1.00")).toThrow();
  });
});

describe("Mark page done", () => {
  const receipt = acmeReceipt();
  it("needs a count on every shipped product on the page", () => {
    const l1 = lot();
    const l2 = lot({ handle: "lot-acme-wholesale-88213-2", lineNumber: 2, itemId: "1002" });
    const counts = new Map([[l1.handle, [count()]]]);
    expect(canMarkPageDone(receipt, 1, [l1], counts)).toBe(false);
    expect(canMarkPageDone(receipt, 1, [l1, l2], counts)).toBe(false);
    counts.set(l2.handle, [count({ handle: "rc-2", lotHandle: l2.handle, status: "pending" })]);
    expect(canMarkPageDone(receipt, 1, [l1, l2], counts)).toBe(true);
  });
  it("ignores lines with nothing shipped", () => {
    const l4 = lot({ handle: "lot-acme-wholesale-88213-4", lineNumber: 4, page: 2, itemId: "1004" });
    expect(canMarkPageDone(receipt, 2, [l4], new Map([[l4.handle, [count({ lotHandle: l4.handle })]]]))).toBe(true);
  });
});

describe("Finish plan and completion report (C2)", () => {
  const receipt = acmeReceipt();
  const l1 = lot({ ...confirmed, quantityReceived: 10 });
  const l2 = lot({
    handle: "lot-acme-wholesale-88213-2",
    lineNumber: 2,
    itemId: "1002",
    quantityInvoiced: 6,
    invoicePrice: { amount: "4.00", currencyCode: "USD" },
    confirmedPrice: { amount: "3.75", currencyCode: "USD" },
    priceConfirmedBy: "Ben",
    quantityReceived: 7,
  });
  const extra = lot({ handle: "lot-acme-wholesale-88213-x2001", lineNumber: undefined, itemId: "2001", quantityInvoiced: 0, status: "not_on_invoice" });
  const counts = new Map([
    [l1.handle, [count({ quantity: 10 })]],
    [l2.handle, [count({ handle: "rc-2", lotHandle: l2.handle, quantity: 7 })]],
    [extra.handle, [count({ handle: "rc-3", lotHandle: extra.handle, quantity: 2, status: "held" })]],
  ]);

  it("is refused while a count is pending", () => {
    const pending = new Map(counts).set(l1.handle, [count({ quantity: 10, status: "pending" })]);
    const plan = planFinish(receipt, [l1, l2, extra], pending);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.pendingCounts).toEqual(["rc-1"]);
  });

  it("sets short and over, and lists every line that is off, untouched lines included", () => {
    const plan = planFinish(receipt, [l1, l2, extra], counts);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.lots.map((l) => l.status)).toEqual(["short", "over", "not_on_invoice"]);
    expect(plan.report.discrepancies.map((d) => [d.lineNumber, d.kind, d.difference])).toEqual([
      [1, "short", -2],
      [2, "over", 1],
      [4, "short", -3],
    ]);
    expect(plan.report.notOnInvoice).toEqual([{ itemId: "2001", lotHandle: extra.handle, received: 0, held: 2 }]);
    expect(plan.report.discrepancies.some((d) => d.lineNumber === undefined)).toBe(false);
    expect(plan.report.priceChanges).toEqual([{ lineNumber: 2, readPrice: "4.00", confirmedPrice: "3.75", by: "Ben" }]);
    expect(plan.report.unconfirmedPrices).toEqual([4]);
    expect(plan.report.totals).toMatchObject({
      lines: 4,
      unitsInvoiced: 21,
      unitsReceived: 17,
      valueReceived: "51.25",
      valueInvoiced: "54.00",
      invoiceTotal: "54.00",
    });
  });

  it("a received product not on the invoice is listed under not on the invoice, never short or over", () => {
    const got = { ...extra, quantityReceived: 3, confirmedPrice: { amount: "1.10", currencyCode: "USD" as const } };
    const plan = planFinish(receipt, [got], new Map([[got.handle, [count({ handle: "rc-3", lotHandle: got.handle, quantity: 3 })]]]));
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.lots[0]!.status).toBe("not_on_invoice");
    expect(plan.report.notOnInvoice).toEqual([{ itemId: "2001", lotHandle: got.handle, received: 3, held: 0 }]);
    expect(plan.report.totals.unitsReceived).toBe(3);
  });

  it("no lot is short or over unless its count differs (property)", () => {
    for (let q = 0; q <= 15; q++) {
      const plan = planFinish(receipt, [lot({ ...confirmed, quantityReceived: q })], new Map());
      if (!plan.ok) throw new Error(plan.reason);
      const status = plan.lots[0]!.status;
      expect(status).toBe(q < 12 ? "short" : q > 12 ? "over" : "checked");
      expect(plan.report.discrepancies.some((d) => d.lineNumber === 1)).toBe(q !== 12);
    }
  });
});
