import { describe, expect, it } from "vitest";
import { planImport, reviewInvoice, type InvoiceResult } from "./importPlan";
import { emptyRow, emptySheet, sheetFrom, sheetToResult, type InvoiceSheet, type SheetRow } from "./invoiceSheet";

const row = (over: Partial<SheetRow>): SheetRow => ({ ...emptyRow(), ...over });
const typed = (over: Partial<InvoiceSheet> = {}): InvoiceSheet => ({
  ...emptySheet(),
  invoiceNumber: " 88213 ",
  invoiceDate: "2026-03-10",
  subtotal: "$1,030.00",
  freight: "5",
  adjustments: "-20",
  rows: [row({ code: "AW101", quantity: "1,000", price: "1.05" }), emptyRow()],
  ...over,
});
const result = (sheet: InvoiceSheet) => {
  const out = sheetToResult(sheet, "Acme Wholesale");
  if ("problems" in out) throw new Error(out.problems.join(" "));
  return out.result;
};
const problems = (sheet: InvoiceSheet) => {
  const out = sheetToResult(sheet, "Acme Wholesale");
  return "problems" in out ? out.problems : [];
};

describe("an invoice sheet typed by hand", () => {
  it("becomes the same result a reader returns, with the shared checks", () => {
    const r = result(typed());
    expect(r.header).toEqual({ distributor: "Acme Wholesale", invoice_number: "88213", invoice_date: "2026-03-10", subtotal: "1030.00", freight: "5.00", invoice_total: null });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ vendor_item_id: "AW101", quantity: 1000, pack_size: 1, unit_cost: "1.05", line_total: "1050.00", confidence: 1 });
    expect(r.checks.total_matches).toBe(true);
    expect(r.extractor).toEqual({ name: "hand", version: "1", cost_usd: 0 });
  });

  it("a typed amount is kept, so a wrong one fails the total check", () => {
    const r = result(typed({ rows: [row({ code: "AW101", quantity: "1000", price: "1.05", amount: "1040" })] }));
    expect(r.checks).toMatchObject({ total_matches: false, difference: "-10.00" });
  });

  it("says what to fix instead of guessing", () => {
    expect(problems(emptySheet())).toEqual(["Enter the invoice date.", "Enter at least one line."]);
    expect(problems(typed({ invoiceDate: "2026-02-30" }))).toEqual(["Enter the invoice date."]);
    expect(problems(typed({ rows: [row({ quantity: "2", price: "1" })] }))[0]).toMatch(/needs an item code/);
    expect(problems(typed({ rows: [row({ code: "A" })] }))).toEqual(["Line 1 needs a quantity (0 if it didn't ship).", "Line 1 needs a price (0 if it was free)."]);
    expect(problems(typed({ rows: [row({ code: "A", quantity: "1.5", price: "abc", packSize: "0" })] }))).toHaveLength(3);
    expect(problems(typed({ rows: [row({ code: "A", quantity: "1", price: "-2" })] }))[0]).toMatch(/negative/);
  });
});

describe("correcting a reading", () => {
  const reading: InvoiceResult = {
    schema_version: "1",
    header: { invoice_number: "88213", invoice_date: "2026-03-10", subtotal: "10.20", freight: null, invoice_total: "10.20" },
    lines: [{ vendor_item_id: "AW101", barcode: null, description: "SNAP CLIPS 12PK", quantity: 1, pack_size: 12, unit_cost: "10.20", line_total: "10.20", confidence: 0.6 }],
    adjustments: [{ description: "a", amount: "1.00" }, { description: "b", amount: "-1.00" }],
    checks: { total_matches: true },
  };
  const review = (invoice: InvoiceResult) =>
    reviewInvoice(invoice, "acme", [{ itemId: "101", title: "Snap clips AW101", barcodes: [] }], []);

  it("opens with what was read and changes nothing by itself", () => {
    const r = result(sheetFrom(reading));
    expect(r.header).toMatchObject({ invoice_number: "88213", invoice_date: "2026-03-10", subtotal: "10.20" });
    expect(r.lines[0]).toMatchObject({ pack_size: 12, unit_cost: "10.20", line_total: "10.20" });
    expect(r.adjustments).toEqual([]); // they cancel out
  });

  it("O6: a pack price is written per unit, and the line needs a look", () => {
    const [r] = review(reading);
    expect(r).toMatchObject({ unitCost: "0.85", preselect: null });
    expect(r!.flags.join()).toContain("per pack of 12");
    const plan = planImport({ invoice: reading, distributorHandle: "acme", decisions: [{ lineIndex: 0, itemId: "101" }], existing: new Map(), totalsConfirmed: false });
    expect(plan.writes[0]!.unitCost.amount).toBe("0.85");
  });

  it("O5: a line nobody changed keeps the reader's doubt", () => {
    const r = result(sheetFrom(reading));
    expect(r.lines[0]!.confidence).toBe(0.6);
  });

  it("a pack misread from the description is fixed by clearing the pack size", () => {
    const sheet = sheetFrom(reading);
    sheet.rows[0]!.packSize = "";
    const [r] = review(result(sheet) as unknown as InvoiceResult);
    expect(r).toMatchObject({ unitCost: "10.20", flags: [] });
  });
});
