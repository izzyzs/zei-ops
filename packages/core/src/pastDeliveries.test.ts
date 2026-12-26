import { describe, expect, it } from "vitest";
import { reviewInvoice, type InvoiceLine, type InvoiceResult } from "./importPlan";
import { pastDeliveries, pastInvoiceKey } from "./pastDeliveries";

const line = (over: Partial<InvoiceLine>): InvoiceLine => ({
  vendor_item_id: "AW101",
  barcode: null,
  description: "WIDE TOOTH COMB",
  quantity: 12,
  unit_cost: "1.00",
  line_total: "12.00",
  confidence: 1,
  ...over,
});
const invoice = (lines: InvoiceLine[], header: Partial<InvoiceResult["header"]> = {}): InvoiceResult => ({
  schema_version: "1",
  header: { invoice_number: "88213", invoice_date: "2026-03-10", freight: null, invoice_total: null, ...header },
  lines,
  adjustments: [],
  checks: { total_matches: true },
});
const all = (inv: InvoiceResult, items: (string | null)[]) =>
  pastDeliveries({ invoice: inv, distributorHandle: "acme-wholesale", decisions: items.map((itemId, lineIndex) => ({ lineIndex, itemId })) });
const read = (inv: InvoiceResult, items: (string | null)[]) => all(inv, items).deliveries;

describe("past deliveries from an imported invoice", () => {
  it("records units and landed cost for each product a person picked", () => {
    const inv = invoice([line({}), line({ quantity: 6, unit_cost: "2.00", line_total: "12.00" }), line({})], { freight: "3.60" });
    expect(read(inv, ["101", "205", null])).toEqual([
      { distributorHandle: "acme-wholesale", invoiceNumber: "88213", invoiceDate: "2026-03-10", itemId: "101", units: 12, unitCost: "1.10" },
      { distributorHandle: "acme-wholesale", invoiceNumber: "88213", invoiceDate: "2026-03-10", itemId: "205", units: 6, unitCost: "2.20" },
    ]);
  });

  it("O6: a line priced per pack counts sellable units at the cost of one", () => {
    expect(read(invoice([line({ quantity: 2, pack_size: 12, unit_cost: "10.20", line_total: "20.40" })]), ["101"])).toMatchObject([{ units: 24, unitCost: "0.85" }]);
  });

  it("adds up two lines of one product, free units included, at their average cost", () => {
    const inv = invoice([line({ quantity: 10, unit_cost: "3.00", line_total: "30.00" }), line({ quantity: 2, unit_cost: "0.00", line_total: "0.00" })]);
    expect(read(inv, ["101", "101"])).toMatchObject([{ units: 12, unitCost: "2.50" }]);
  });

  it("leaves out lines that didn't ship or whose quantity or price couldn't be read", () => {
    const inv = invoice([line({ quantity: 0 }), line({ quantity: null }), line({ unit_cost: null })]);
    expect(read(inv, ["1", "2", "3"])).toEqual([]);
    expect(all(inv, ["1", "2", "3"]).leftOut).toEqual([1, 2]);
  });

  it("leaves out a line whose amount isn't quantity × price: 24 units read where 2 packs of 12 were printed", () => {
    const inv = invoice([line({ quantity: 24, pack_size: 12, unit_cost: "10.20", line_total: "20.40" })]);
    expect(all(inv, ["101"])).toEqual({ deliveries: [], leftOut: [0] });
    expect(reviewInvoice(inv, "acme-wholesale", [], [])[0]!.flags.join()).toContain("Quantity × price");
  });

  it("O6: a credit bigger than the invoice never gives a negative cost", () => {
    const inv = { ...invoice([line({})]), adjustments: [{ description: "Credit", amount: "-14.00" }] };
    expect(all(inv, ["101"])).toEqual({ deliveries: [], leftOut: [0] });
  });

  it("records nothing without an invoice number and date to file it under", () => {
    expect(read(invoice([line({})], { invoice_number: null }), ["101"])).toEqual([]);
    expect(read(invoice([line({})], { invoice_date: null }), ["101"])).toEqual([]);
    expect(pastInvoiceKey(" INV-12 ")).toBe(pastInvoiceKey("inv 12"));
  });
});
