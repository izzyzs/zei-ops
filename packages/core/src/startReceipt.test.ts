import { describe, expect, it } from "vitest";
import type { InvoiceResult, LineDecision } from "./importPlan";
import { planReceipt, startReceipt, type ReceiptPlanInput } from "./startReceipt";
import { Faults, MemoryRecords } from "./testing/memory";
import { acmeReceipt } from "./testing/receiptFixture";

function invoice(over: Partial<InvoiceResult> = {}): InvoiceResult {
  return {
    schema_version: "1",
    header: { invoice_number: "88213", invoice_date: "2026-12-10", freight: "5.40", invoice_total: "59.40" },
    lines: [
      { vendor_item_id: "D8123", barcode: null, description: "Shea butter 8 oz", quantity: 12, unit_cost: "2.50", line_total: "30.00", confidence: 0.95, source: { page: 1 } },
      { vendor_item_id: "N440", barcode: null, description: "Edge control 4 oz", quantity: 6, unit_cost: "4.0000", line_total: "24.00", confidence: 0.95, source: { page: 1 } },
      { vendor_item_id: "Z9", barcode: null, description: "Satin bonnet", quantity: 0, backordered: 4, unit_cost: "3.00", line_total: "0.00", confidence: 0.95, source: { page: 2 } },
      { vendor_item_id: null, barcode: null, description: "Wide-tooth comb", quantity: null, unit_cost: null, line_total: null, confidence: 0.4, source: { page: 2 } },
    ],
    adjustments: [],
    checks: { total_matches: true },
    ...over,
  };
}

const decisions: LineDecision[] = [
  { lineIndex: 0, itemId: "1001" },
  { lineIndex: 1, itemId: "1002" },
  { lineIndex: 3, itemId: "1004" },
];

const input = (over: Partial<ReceiptPlanInput> = {}): ReceiptPlanInput => ({
  invoice: invoice(),
  distributorHandle: "acme-wholesale",
  invoiceNumber: "88213",
  invoiceDate: "2026-12-10",
  decisions,
  quantities: { 3: 3 },
  totalsConfirmed: false,
  stamp: { boxes: 2, deliveryService: "UPS", receivedBy: "Ana", date: "2026-12-15" },
  startedBy: "Ana Diaz",
  startedAt: "2026-12-15T14:00:00Z",
  ...over,
});

function plan(over: Partial<ReceiptPlanInput> = {}) {
  const p = planReceipt(input(over));
  if (!p.ok) throw new Error(p.blockers.join(" "));
  return p.receipt;
}

function blockers(over: Partial<ReceiptPlanInput>) {
  const p = planReceipt(input(over));
  return p.ok ? [] : p.blockers;
}

describe("planReceipt", () => {
  it("makes an open receipt with every invoice line, numbered from 1, with its page", () => {
    const r = plan();
    expect(r.handle).toBe("receipt-acme-wholesale-88213");
    expect(r.status).toBe("open");
    expect(r.pagesDone).toEqual([]);
    expect(r.lines.map((l) => [l.lineNumber, l.page, l.itemId, l.quantityInvoiced])).toEqual([
      [1, 1, "1001", 12],
      [2, 1, "1002", 6],
      [3, 2, null, 0],
      [4, 2, "1004", 3],
    ]);
    expect(r.stamp).toEqual({ boxes: 2, deliveryService: "UPS", receivedBy: "Ana", date: "2026-12-15" });
    expect(r.startedBy).toBe("Ana Diaz");
    expect(r.invoiceTotal).toEqual({ amount: "59.40", currencyCode: "USD" });
  });

  it("keeps read prices in cents, and an unread price as null", () => {
    const r = plan();
    expect(r.lines[1]!.price).toBe("4.00");
    expect(r.lines[3]!.price).toBeNull();
    expect(r.lines[3]!.lineTotal).toBeNull();
  });

  it("spreads freight into the cost factor the same way the import does", () => {
    expect(plan().costFactor).toBe("1.100000");
  });

  it("uses the invoice number as entered, so the same invoice always gets the same handle", () => {
    expect(plan({ invoiceNumber: " 88213 " }).handle).toBe("receipt-acme-wholesale-88213");
    expect(plan({ invoiceNumber: "88214" }).handle).toBe("receipt-acme-wholesale-88214");
  });

  it("O5: refuses to start until every shipped line has a product or Skip", () => {
    expect(blockers({ decisions: decisions.slice(1) })).toContain("1 line still need a product or Skip.");
  });

  it("O5: refuses an invoice that doesn't add up until the totals are confirmed", () => {
    const off = invoice({ checks: { total_matches: false, difference: "1.00" } });
    expect(blockers({ invoice: off }).join(" ")).toMatch(/don't add up/);
    expect(planReceipt(input({ invoice: off, totalsConfirmed: true })).ok).toBe(true);
  });

  it("needs a typed quantity for a matched line whose quantity couldn't be read", () => {
    expect(blockers({ quantities: {} })).toContain("Type the quantity from the page for line 4.");
    expect(blockers({ quantities: { 3: 2.5 } }).join(" ")).toMatch(/Line 4: the quantity must be a whole number/);
  });

  it("doesn't need a quantity for a skipped line", () => {
    const r = plan({ decisions: [...decisions.slice(0, 2), { lineIndex: 3, itemId: null }], quantities: {} });
    expect(r.lines[3]).toMatchObject({ itemId: null, quantityInvoiced: 0 });
  });

  it("a line with nothing shipped needs no decision and is never matched", () => {
    const r = plan({ decisions: [...decisions, { lineIndex: 2, itemId: "1003" }] });
    expect(r.lines[2]).toMatchObject({ itemId: null, quantityInvoiced: 0 });
  });

  it("refuses a missing invoice number, bad dates and bad box counts", () => {
    expect(blockers({ invoiceNumber: " " })).toContain("Enter the invoice number.");
    expect(blockers({ invoiceDate: "12/10/2026" })).toContain("The invoice date must look like 2026-12-15.");
    expect(blockers({ stamp: { date: "yesterday" } })).toContain("The stamp date must look like 2026-12-15.");
    expect(blockers({ stamp: { boxes: -1 } })).toContain("Boxes must be a whole number, 0 or more.");
  });

  it("refuses an invoice with nothing to count", () => {
    const skipAll = [0, 1, 3].map((lineIndex) => ({ lineIndex, itemId: null }));
    expect(blockers({ decisions: skipAll })).toContain("No line on this invoice has a product to count.");
  });

  it("needs the staff name from the sign-in", () => {
    expect(blockers({ startedBy: "" })).toContain("No staff name came with your Shopify sign-in.");
  });
});

describe("startReceipt", () => {
  it("saves a new receipt and nothing else (R6)", async () => {
    const faults = new Faults();
    const records = new MemoryRecords(faults);
    const r = plan();
    const result = await startReceipt(records, r);
    expect(result.existed).toBe(false);
    expect(faults.events).toEqual(["receipt:receipt-acme-wholesale-88213"]);
    expect(records.lots.size + records.counts.size + records.offers.size).toBe(0);
  });

  it("opens the existing receipt when the invoice was already started, and never replaces it", async () => {
    const faults = new Faults();
    const records = new MemoryRecords(faults);
    const first = acmeReceipt({ startedBy: "Ben" });
    records.receipts.set(first.handle, first);
    const result = await startReceipt(records, plan());
    expect(result.existed).toBe(true);
    expect(result.receipt.startedBy).toBe("Ben");
    expect(faults.events).toEqual([]);
    expect(records.receipts.get(first.handle)).toEqual(first);
  });

  it("is safe to retry after a failed save", async () => {
    const faults = new Faults();
    const records = new MemoryRecords(faults);
    faults.failAt(1, "after");
    await expect(startReceipt(records, plan())).rejects.toThrow();
    const again = await startReceipt(records, plan());
    expect(again.existed).toBe(true);
    expect(records.receipts.size).toBe(1);
  });
});
