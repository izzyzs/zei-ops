import { describe, expect, it } from "vitest";
import { bulkDecisions, freightAgrees, planImport, reviewInvoice, type InvoiceResult, type LineDecision } from "./importPlan";
import type { CatalogItem } from "./ports";
import type { SupplierOffer } from "./types";

const D = "acme-wholesale";

function invoice(over: Partial<InvoiceResult> = {}): InvoiceResult {
  return {
    schema_version: "1",
    header: { invoice_number: "88213", invoice_date: "2026-03-10", freight: "0.00", invoice_total: "41.40" },
    lines: [
      { vendor_item_id: "AW101", barcode: null, description: "WIDE TOOTH COMB", quantity: 12, unit_cost: "1.25", line_total: "15.00", confidence: 0.95 },
      { vendor_item_id: "AW205", barcode: null, description: "SATIN BONNET", quantity: 6, unit_cost: "2.97", line_total: "17.82", confidence: 0.95 },
      { vendor_item_id: "AW310", barcode: null, description: "SNAP CLIPS", quantity: 4, unit_cost: "2.145", line_total: "8.58", confidence: 0.6 },
    ],
    adjustments: [],
    checks: { total_matches: true },
    ...over,
  };
}

const all: LineDecision[] = [
  { lineIndex: 0, itemId: "101" },
  { lineIndex: 1, itemId: "205" },
  { lineIndex: 2, itemId: "310" },
];

const plan = (over: Partial<Parameters<typeof planImport>[0]> = {}) =>
  planImport({ invoice: invoice(), distributorHandle: D, decisions: all, existing: new Map(), totalsConfirmed: false, ...over });

const asMap = (offers: SupplierOffer[]) => new Map(offers.map((o) => [o.handle, o]));

describe("planImport", () => {
  it("writes one offer per decided line, with the landed unit cost", () => {
    const p = plan();
    expect(p.blockers).toEqual([]);
    expect(p.writes.map((w) => [w.handle, w.itemId, w.unitCost.amount, w.priceDate])).toEqual([
      ["acme-wholesale--aw101", "101", "1.25", "2026-03-10"],
      ["acme-wholesale--aw205", "205", "2.97", "2026-03-10"],
      ["acme-wholesale--aw310", "310", "2.15", "2026-03-10"],
    ]);
  });

  it("spreads freight and discounts into the unit cost", () => {
    const p = plan({ invoice: invoice({ header: { ...invoice().header, freight: "4.14" } }) });
    expect(p.writes[0]!.unitCost.amount).toBe("1.38"); // 1.25 × 1.1
  });

  it("O3: produces offers only", () => {
    for (const w of plan().writes) expect(Object.keys(w).sort()).toEqual(
      ["distributorHandle", "handle", "itemId", "moq", "packSize", "priceDate", "priceSource", "status", "unitCost", "vendorItemId"],
    );
  });

  it("O1: the same item code twice on an invoice gives one offer", () => {
    const inv = invoice();
    inv.lines.push({ ...inv.lines[0]! });
    const p = plan({ invoice: inv, decisions: [...all, { lineIndex: 3, itemId: "101" }] });
    expect(p.writes.filter((w) => w.handle === "acme-wholesale--aw101")).toHaveLength(1);
    expect(p.outcomes[3]).toBe("duplicate");
  });

  it("O1: two invoices for the same item update one offer", () => {
    const first = plan();
    const later = plan({
      invoice: invoice({ header: { ...invoice().header, invoice_date: "2026-04-01" } }),
      existing: asMap(first.writes),
    });
    expect(new Set([...first.writes, ...later.writes].map((w) => w.handle)).size).toBe(3);
  });

  const received = (over: Partial<SupplierOffer> = {}): SupplierOffer => ({
    handle: "acme-wholesale--v101",
    itemId: "101",
    distributorHandle: D,
    unitCost: { amount: "1.10", currencyCode: "USD" },
    packSize: 1,
    priceSource: "invoice",
    priceDate: "2026-02-01",
    status: "active",
    ...over,
  });

  it("O1: a product received without an item code keeps its one offer, which learns the code", () => {
    const first = plan({ existing: asMap([received()]) });
    expect(first.writes[0]).toMatchObject({ handle: "acme-wholesale--v101", vendorItemId: "AW101", unitCost: { amount: "1.25" } });
    const again = plan({ existing: asMap(first.writes) });
    expect(again.outcomes).toEqual(["unchanged", "unchanged", "unchanged"]);
  });

  it("O1, O2: an older invoice doesn't add a second offer beside a newer one from receiving", () => {
    const p = plan({ existing: asMap([received({ priceDate: "2026-06-01" })]) });
    expect(p.outcomes[0]).toBe("older");
    expect(p.writes.map((w) => w.itemId)).toEqual(["205", "310"]);
  });

  it("O1: a line printed without a code updates the product's newest offer and keeps its code", () => {
    const inv = invoice();
    inv.lines[0] = { ...inv.lines[0]!, vendor_item_id: null };
    const p = plan({
      invoice: inv,
      existing: asMap([
        received({ handle: "acme-wholesale--aw100", vendorItemId: "AW100", priceDate: "2025-01-01" }),
        received({ handle: "acme-wholesale--aw101", vendorItemId: "AW101" }),
      ]),
    });
    expect(p.writes[0]).toMatchObject({ handle: "acme-wholesale--aw101", vendorItemId: "AW101" });
  });

  it("O1: two codes for one product on one invoice both keep their price, and a repeated line is seen", () => {
    const inv = invoice();
    inv.lines.push({ ...inv.lines[0]!, vendor_item_id: "AW102", unit_cost: "1.40" }, { ...inv.lines[0]! });
    const p = plan({ invoice: inv, decisions: [...all, { lineIndex: 3, itemId: "101" }, { lineIndex: 4, itemId: "101" }], existing: asMap([received()]) });
    expect(p.outcomes).toEqual(["write", "write", "write", "write", "duplicate"]);
    expect(p.writes.filter((w) => w.itemId === "101").map((w) => [w.handle, w.vendorItemId])).toEqual([
      ["acme-wholesale--v101", "AW101"],
      ["acme-wholesale--aw102", "AW102"],
    ]);
  });

  it("O1: a code picked for another product is taken off the first product's offer", () => {
    const first = received({ vendorItemId: "AW101" });
    const p = plan({ existing: asMap([first]), decisions: [{ lineIndex: 0, itemId: "999" }, ...all.slice(1)] });
    expect(p.writes.filter((w) => w.vendorItemId === "AW101").map((w) => w.itemId)).toEqual(["999"]);
    expect(p.writes.find((w) => w.itemId === "101")).toEqual({ ...first, vendorItemId: undefined });
  });

  it("O5: a charge whose amount couldn't be read doesn't stop the review", () => {
    const inv = invoice({ adjustments: [{ description: "Handling", amount: null }], checks: { total_matches: false } });
    expect(reviewInvoice(inv, D, [], [])).toHaveLength(3);
    expect(plan({ invoice: inv }).writes).toEqual([]);
  });

  it("O1: a different item code for the same product stays a separate offer", () => {
    const p = plan({ existing: asMap([received({ handle: "acme-wholesale--aw100", vendorItemId: "AW100" })]) });
    expect(p.writes[0]).toMatchObject({ handle: "acme-wholesale--aw101", vendorItemId: "AW101" });
  });

  it("O2: an older invoice never overwrites a newer price", () => {
    const newer = plan({ invoice: invoice({ header: { ...invoice().header, invoice_date: "2026-06-01" } }) });
    const older = plan({ existing: asMap(newer.writes) });
    expect(older.writes).toEqual([]);
    expect(older.outcomes).toEqual(["older", "older", "older"]);
  });

  it("O4: importing the same invoice twice changes nothing the second time", () => {
    const first = plan();
    const again = plan({ existing: asMap(first.writes) });
    expect(again.writes).toEqual([]);
    expect(again.outcomes).toEqual(["unchanged", "unchanged", "unchanged"]);
  });

  it("O5: nothing is written while a line has no decision", () => {
    const p = plan({ decisions: all.slice(0, 2) });
    expect(p.writes).toEqual([]);
    expect(p.outcomes[2]).toBe("undecided");
    expect(p.blockers.join(" ")).toMatch(/1 line still need/);
  });

  it("O5: nothing is written from an invoice that doesn't add up until the totals are confirmed", () => {
    const bad = invoice({ checks: { total_matches: false, difference: "1.30" } });
    expect(plan({ invoice: bad }).writes).toEqual([]);
    expect(plan({ invoice: bad, totalsConfirmed: true }).writes).toHaveLength(3);
  });

  it("O5: a skipped line is never written", () => {
    const p = plan({ decisions: [{ lineIndex: 0, itemId: null }, ...all.slice(1)] });
    expect(p.outcomes[0]).toBe("skipped");
    expect(p.writes.map((w) => w.itemId)).toEqual(["205", "310"]);
  });

  it("O6: free lines are not costed, and every written cost is positive USD", () => {
    const inv = invoice();
    inv.lines[1] = { ...inv.lines[1]!, unit_cost: "0.000", line_total: "0.00" };
    const p = plan({ invoice: inv });
    expect(p.outcomes[1]).toBe("free");
    for (const w of p.writes) {
      expect(w.unitCost.currencyCode).toBe("USD");
      expect(Number(w.unitCost.amount)).toBeGreaterThan(0);
    }
  });

  it("refuses an invoice with no date", () => {
    const p = plan({ invoice: invoice({ header: { ...invoice().header, invoice_date: null } }) });
    expect(p.writes).toEqual([]);
    expect(p.blockers[0]).toMatch(/no date/);
  });

  it("keeps an existing pack size and MOQ when the price changes", () => {
    const first = plan().writes.map((w) => ({ ...w, packSize: 12, moq: 24 }));
    const later = plan({
      invoice: invoice({ header: { ...invoice().header, invoice_date: "2026-04-01" } }),
      existing: asMap(first),
    });
    expect(later.writes[0]).toMatchObject({ packSize: 12, moq: 24 });
  });
});

describe("reviewInvoice", () => {
  const catalog: CatalogItem[] = [
    { itemId: "101", title: "Acme Wide Tooth Comb AW101", barcodes: [], unitCost: "1.25" },
    { itemId: "205", title: "Acme Satin Bonnet AW205", barcodes: [], unitCost: "0.99" },
    { itemId: "311", title: "Acme Snap Clips AW311", barcodes: [] },
  ];

  it("pre-selects only sure, readable lines whose cost looks right", () => {
    const rows = reviewInvoice(invoice(), D, catalog, []);
    expect(rows.map((r) => r.preselect)).toEqual(["101", null, null]);
    expect(rows[1]!.flags.join()).toMatch(/far from the store's 0.99/); // 2.97 vs 0.99
    expect(rows[2]!.flags).toEqual(expect.arrayContaining(["Item code is close, not exact", "Price or quantity hard to read"]));
  });

  it("an earlier pick saved as an offer makes the next invoice a sure match", () => {
    const rows = reviewInvoice(invoice(), D, catalog, [{ itemId: "311", distributorHandle: D, vendorItemId: "AW310" }]);
    expect(rows[2]).toMatchObject({ match: "offer", candidates: [{ itemId: "311" }] });
  });

  it("never pre-selects a free line", () => {
    const inv = invoice();
    inv.lines[0] = { ...inv.lines[0]!, unit_cost: "0.000", line_total: "0.00" };
    const row = reviewInvoice(inv, D, catalog, [])[0]!;
    expect(row.preselect).toBeNull();
    expect(row.unitCost).toBeNull();
  });

  it("a line with nothing shipped is shown but never needs a pick", () => {
    const inv = invoice();
    inv.lines[0] = { ...inv.lines[0]!, quantity: 0, backordered: 24, line_total: "0.00" };
    const row = reviewInvoice(inv, D, catalog, [])[0]!;
    expect(row).toMatchObject({ shipped: false, preselect: null, unitCost: null, flags: [] });
    expect(reviewInvoice(invoice(), D, catalog, [])[0]!.shipped).toBe(true);
  });
});

describe("lines with nothing shipped", () => {
  const backordered = () => {
    const inv = invoice();
    inv.lines[1] = { ...inv.lines[1]!, quantity: 0, backordered: 6, line_total: "0.00" };
    return inv;
  };

  it("never write an offer, even when a product was picked", () => {
    const p = plan({ invoice: backordered() });
    expect(p.outcomes[1]).toBe("not_shipped");
    expect(p.writes.map((w) => w.itemId)).toEqual(["101", "310"]);
  });

  it("need no decision to save", () => {
    const p = plan({ invoice: backordered(), decisions: all.filter((d) => d.lineIndex !== 1) });
    expect(p.blockers).toEqual([]);
    expect(p.writes).toHaveLength(2);
  });

  it("an unread quantity is not treated as nothing shipped", () => {
    const inv = invoice();
    inv.lines[0] = { ...inv.lines[0]!, quantity: null };
    expect(plan({ invoice: inv }).outcomes[0]).toBe("write");
  });
});

describe("bulkDecisions", () => {
  const row = (lineIndex: number, preselect: string | null, shipped = true) =>
    ({ lineIndex, preselect, shipped, match: preselect ? "sku" : "none", candidates: [], unitCost: null, flags: [] }) as Parameters<typeof bulkDecisions>[0][number];
  const rows = [row(0, "101"), row(1, null), row(2, null), row(3, null, false)];

  it("O5: only sure lines are saved without a person; the rest are skipped and named", () => {
    expect(bulkDecisions(rows)).toEqual({
      decisions: [{ lineIndex: 0, itemId: "101" }, { lineIndex: 1, itemId: null }, { lineIndex: 2, itemId: null }],
      left: [1, 2],
    });
  });

  it("O5: a code found in a title is left for a person", () => {
    expect(bulkDecisions([{ ...row(0, "101"), match: "title_code" }])).toEqual({ decisions: [{ lineIndex: 0, itemId: null }], left: [0] });
  });

  it("a person's pick comes before the match, and a skip counts as decided", () => {
    expect(bulkDecisions(rows, [{ line: 0, itemId: "999" }, { line: 1, itemId: "205" }, { line: 2, itemId: null }])).toEqual({
      decisions: [{ lineIndex: 0, itemId: "999" }, { lineIndex: 1, itemId: "205" }, { lineIndex: 2, itemId: null }],
      left: [],
    });
  });

  it("refuses picks that fit no line or name no product", () => {
    expect(() => bulkDecisions(rows, [{ line: 3, itemId: "1" }])).toThrow("isn't a shipped line");
    expect(() => bulkDecisions(rows, [{ line: 9, itemId: "1" }])).toThrow("isn't a shipped line");
    expect(() => bulkDecisions(rows, [{ line: 1, itemId: "1" }, { line: 1, itemId: "2" }])).toThrow("picked twice");
    expect(() => bulkDecisions(rows, [{ line: 1, itemId: "SATIN" }])).toThrow("needs a variant id");
    expect(() => bulkDecisions(rows, [{ line: 1 } as never])).toThrow("needs a variant id");
  });
});

describe("freightAgrees", () => {
  const header = (subtotal: string | null, freight: string | null, invoice_total: string | null) => ({ invoice_number: "1", invoice_date: "2026-03-10", subtotal, freight, invoice_total });

  it("catches a misread freight", () => {
    expect(freightAgrees(header("15.00", "0.60", "15.60"))).toBe(true);
    expect(freightAgrees(header("15.00", "6.00", "15.60"))).toBe(false);
    expect(freightAgrees(header("15.00", null, "15.00"))).toBe(true);
  });

  it("doesn't trust a freight it can't check", () => {
    expect(freightAgrees(header("15.00", "0.60", null))).toBe(false);
    expect(freightAgrees(header("15.00", null, null))).toBe(true);
    expect(freightAgrees(header(null, "0.60", "15.60"))).toBe(true);
    expect(freightAgrees(header(null, "0.60", null))).toBe(false);
  });
});
