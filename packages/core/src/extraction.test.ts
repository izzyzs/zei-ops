import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { computeChecks, finalizeExtraction, isIsoDate, readingProblems, type ExtractionLine, type Reading } from "./extraction";

const schema = JSON.parse(readFileSync("services/invoice-extract/schema/extraction-result.schema.json", "utf8"));
const validate = new Ajv2020({ formats: { date: isIsoDate } }).compile(schema);
const by = { name: "test", version: "1", cost_usd: 0 };

// The same fixture as services/invoice-extract/tests/test_contract.py.
const source = { page: 1, bbox: [0.1, 0.2, 0.9, 0.25] as [number, number, number, number] };
const line = (over: Partial<ExtractionLine>): ExtractionLine => ({
  vendor_item_id: "AW1", barcode: null, description: "A", quantity: 2, backordered: 0, pack_size: 1,
  unit_cost: "5.00", line_total: "10.00", confidence: 1, source, ...over,
});
const fixed = (): Reading => ({
  header: { distributor: "Acme Wholesale", invoice_number: "1", invoice_date: "2026-03-14", subtotal: "27.00", freight: "2.00", invoice_total: "29.00" },
  lines: [line({}), line({ vendor_item_id: null, description: "B", quantity: 4, line_total: "20.00", confidence: 0.5 })],
  adjustments: [{ description: "Discount", amount: "-3.00", confidence: 0.9, source }],
});

describe("E3: shared checks, the same as the Python service's", () => {
  it("compares lines plus adjustments with the subtotal", () => {
    const f = fixed();
    expect(computeChecks(f.header, f.lines, f.adjustments)).toEqual({
      lines_total: "30.00", adjustments_total: "-3.00", expected_lines_total: "27.00", total_matches: true,
      difference: "0.00", lines_missing_ids: [1], low_confidence_lines: [1],
    });
  });

  it("falls back to the total minus freight", () => {
    const f = fixed();
    const checks = computeChecks({ ...f.header, subtotal: null }, f.lines, f.adjustments);
    expect(checks).toMatchObject({ expected_lines_total: "27.00", total_matches: true });
  });

  it("a line with no amount fails the check even when the rest adds up", () => {
    const f = fixed();
    const lines = [f.lines[0]!, { ...f.lines[1]!, line_total: null }];
    expect(computeChecks({ ...f.header, subtotal: "10.00" }, lines, []).total_matches).toBe(false);
  });

  it("allows one cent, not two, and says nothing without a printed total", () => {
    const f = fixed();
    expect(computeChecks({ ...f.header, subtotal: "27.01" }, f.lines, f.adjustments).total_matches).toBe(true);
    expect(computeChecks({ ...f.header, subtotal: "27.02" }, f.lines, f.adjustments)).toMatchObject({ total_matches: false, difference: "-0.02" });
    expect(computeChecks({ ...f.header, subtotal: null, invoice_total: null }, f.lines, []).total_matches).toBeNull();
    expect(computeChecks(f.header, [], []).total_matches).toBeNull();
  });
});

describe("E1: the shape check agrees with the JSON Schema", () => {
  const cases: [string, (r: Reading) => void][] = [
    ["as read", () => {}],
    ["all empty", (r) => { r.header = { ...r.header, invoice_date: null, subtotal: null }; r.lines = []; }],
    ["money as a number", (r) => { (r.header as any).subtotal = 27; }],
    ["money with one decimal", (r) => { r.lines[0]!.unit_cost = "5.0"; }],
    ["money with five decimals", (r) => { r.lines[0]!.unit_cost = "5.00001"; }],
    ["four decimals", (r) => { r.lines[0]!.unit_cost = "5.0125"; }],
    ["a US date", (r) => { r.header.invoice_date = "03/14/2026"; }],
    ["a date that doesn't exist", (r) => { r.header.invoice_date = "2026-02-30"; }],
    ["a negative quantity", (r) => { r.lines[0]!.quantity = -1; }],
    ["a part quantity", (r) => { r.lines[0]!.quantity = 1.5; }],
    ["pack size 0", (r) => { r.lines[0]!.pack_size = 0; }],
    ["confidence over 1", (r) => { r.lines[0]!.confidence = 2; }],
    ["page 0", (r) => { r.lines[0]!.source = { ...source, page: 0 }; }],
    ["a short position", (r) => { (r.adjustments[0]!.source as any) = { page: 1, bbox: [0, 1] }; }],
    ["a missing field", (r) => { delete (r.lines[0] as any).barcode; }],
    ["an unread adjustment", (r) => { r.adjustments[0]!.amount = null; }],
  ];
  it.each(cases)("%s", (_, change) => {
    const reading = fixed();
    change(reading);
    // Checks are left out of the question: they are computed, never read.
    const raw = { ...finalizeExtraction(fixed(), by), ...reading };
    expect(readingProblems(reading).length === 0).toBe(validate(raw));
    const result = finalizeExtraction(reading, by);
    expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
    if (!validate(raw)) expect(result).toMatchObject({ lines: [], errors: [expect.stringContaining("wrong shape")] });
  });
});
