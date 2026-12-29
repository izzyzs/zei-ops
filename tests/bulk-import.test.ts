import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InvoiceResult } from "@zei-ops/core";

/** The bulk loader over an in-memory store: what one call reads, and what it may save. */

const w = vi.hoisted(() => ({
  read: { status: "done", result: null } as any,
  offers: new Map<string, any>(),
  written: [] as any[],
  kept: [] as any[],
  allowed: true,
  before: 0,
  options: null as any,
  readFor: "Acme Wholesale",
  catalogFails: false,
}));
const acme = { id: "gid://shopify/Metaobject/900", handle: "acme-wholesale", name: "Acme Wholesale" };

vi.mock("@zei-ops/adapter-shopify", () => ({
  loadDistributors: async () => [acme],
  loadOffers: async () => w.offers,
  existingVariants: async (_g: unknown, ids: string[]) => ids.filter((id) => ["101", "205", "310"].includes(id)),
  loadCatalogForVendor: async () => (w.catalogFails ? Promise.reject(new Error("Throttled")) : [
    { itemId: "101", title: "Wide tooth comb", sku: "AW101", barcodes: [], unitCost: "1.25" },
    { itemId: "205", title: "Satin bonnet large", sku: "X", barcodes: [] },
  ]),
  loadItemsByBarcode: async (_g: unknown, codes: string[]) => [{ itemId: "310", title: "Snap clips", barcodes: ["012345678912"] }].filter((i) => codes.includes(i.barcodes[0]!)),
  loadItemsById: async (_g: unknown, ids: string[]) => ids.map((itemId) => ({ itemId, title: `Item ${itemId}`, barcodes: [] })),
  writeOffers: async (_g: unknown, _d: unknown, writes: any[]) => {
    w.written.push(...writes);
    return { written: writes.map((o) => ({ handle: o.handle, id: "1" })), failed: [] };
  },
}));
vi.mock("../apps/shopify-admin/app/invoiceReads.server", () => ({ startRead: async () => "read-1", readProgress: async () => w.read, readFor: async () => w.readFor }));
vi.mock("../apps/shopify-admin/app/pastDeliveries.server", () => ({
  countPastDeliveries: async () => w.before,
  savePastDeliveries: async (_s: string, _i: unknown, deliveries: any[], options: any) => {
    w.kept.push(...deliveries);
    w.options = options;
  },
}));
vi.mock("../apps/shopify-admin/app/zei.server", () => ({
  assertWritableStore: () => {
    if (!w.allowed) throw new Error("not on the allowlist");
  },
  parseInvoice: (t: string) => JSON.parse(t),
}));

import { BadImport, bulkRead, bulkSave } from "../apps/shopify-admin/app/importInvoice.server";

const graphql = async () => ({});
const invoice = (over: Partial<InvoiceResult> = {}): InvoiceResult => ({
  schema_version: "1",
  header: { invoice_number: "88213", invoice_date: "2026-03-10", freight: "0.00", invoice_total: "32.82" },
  lines: [
    { vendor_item_id: "AW101", barcode: null, description: "WIDE TOOTH COMB", quantity: 12, unit_cost: "1.25", line_total: "15.00", confidence: 0.95 },
    { vendor_item_id: "AW205", barcode: null, description: "SATIN BONNET LARGE", quantity: 6, unit_cost: "2.97", line_total: "17.82", confidence: 0.95 },
  ],
  adjustments: [],
  checks: { total_matches: true },
  ...over,
});
const save = (body: object = {}) => bulkSave("s.myshopify.com", graphql, { distributor: "Acme Wholesale", readId: "read-1", ...body });

beforeEach(() => {
  Object.assign(w, { read: { status: "done", result: invoice() }, offers: new Map(), written: [], kept: [], allowed: true, before: 0, options: null, readFor: "Acme Wholesale", catalogFails: false });
});

describe("bulk loader", () => {
  it("reading answers with the matches and writes nothing", async () => {
    const r: any = await bulkRead("s.myshopify.com", graphql, { distributor: "acme wholesale", filename: "a.pdf", data: "JVBERg==" });
    expect(r.readId).toBe("read-1");
    expect(r.lines.map((l: any) => l.preselect)).toEqual(["101", null]);
    expect([w.written, w.kept]).toEqual([[], []]);
  });

  it("a failed read says why", async () => {
    w.read = { status: "failed", error: "Unreadable." };
    expect(await bulkRead("s.myshopify.com", graphql, { distributor: "Acme Wholesale", filename: "a.pdf", data: "JVBERg==" })).toMatchObject({ error: "Unreadable." });
  });

  it("O5: saves only the sure lines and names the rest", async () => {
    expect(await save()).toMatchObject({ left: [1], written: 1, deliveries: 1 });
    expect(w.written.map((o) => o.itemId)).toEqual(["101"]);
    expect(w.kept.map((d) => [d.itemId, d.units])).toEqual([["101", 12]]);
  });

  it("saves a line a person picked", async () => {
    expect(await save({ picks: [{ line: 1, itemId: "205" }] })).toMatchObject({ left: [], written: 2 });
  });

  it("matches a barcode, or a code sold before, on a product under another Vendor", async () => {
    w.read.result.lines[1].barcode = "012345678912";
    expect(await save()).toMatchObject({ left: [], written: 2 });
    expect(w.written.map((o) => o.itemId)).toEqual(["101", "310"]);
    w.read.result.lines[1].barcode = null;
    w.offers = new Map([["x", { itemId: "310", distributorHandle: "acme-wholesale", vendorItemId: "AW205" }]]);
    expect(await save()).toMatchObject({ left: [] });
  });

  it("takes a pick by barcode, only when one product has it", async () => {
    expect(await save({ picks: [{ line: 1, barcode: "012345678912" }] })).toMatchObject({ left: [], written: 2 });
    await expect(save({ picks: [{ line: 1, barcode: "999999999999" }] })).rejects.toThrow("No products have the barcode");
  });

  it("O6: a pick's pack size gives units and a cost per piece", async () => {
    await save({ picks: [{ line: 1, itemId: "205", packSize: 3 }] });
    expect(w.kept.map((d) => [d.itemId, d.units])).toContainEqual(["205", 18]);
    expect(w.written.find((o) => o.itemId === "205").unitCost.amount).toBe("0.99");
    await expect(save({ picks: [{ line: 1, itemId: "205", packSize: 0 }] })).rejects.toBeInstanceOf(BadImport);
  });

  it("O5: refuses an invoice that doesn't add up, and nothing in the call can confirm it", async () => {
    w.read.result = invoice({ checks: { total_matches: false, difference: "4.00" } });
    expect(await save({ totalsConfirmed: true })).toMatchObject({ error: expect.stringContaining("don't add up") });
    expect([w.written, w.kept]).toEqual([[], []]);
  });

  it("keeps the paid read's id when matching fails after it", async () => {
    w.catalogFails = true;
    expect(await bulkRead("s.myshopify.com", graphql, { distributor: "Acme Wholesale", filename: "a.pdf", data: "JVBERg==" })).toMatchObject({ readId: "read-1", error: expect.stringContaining("Throttled") });
  });

  it("an invoice saved before is only replaced or added to when told", async () => {
    w.before = 40;
    await expect(save()).rejects.toThrow("was saved before");
    expect(w.kept).toEqual([]);
    await save({ again: "add" });
    expect(w.options.addPart).toBe(true);
    await save({ again: "replace" });
    expect(w.options.addPart).toBe(false);
  });

  it("refuses a misread freight, a read made for another distributor, and a pick that is no variant", async () => {
    await expect(save({ picks: [{ line: 1, itemId: "777" }] })).rejects.toThrow("No variant has the id 777");
    w.readFor = "Northside Distributors";
    await expect(save()).rejects.toThrow("read for Northside Distributors");
    w.readFor = "Acme Wholesale";
    w.read.result = invoice({ header: { ...invoice().header, subtotal: "32.82", freight: "6.00" } });
    await expect(save()).rejects.toThrow("don't add up to the invoice total");
    expect([w.written, w.kept]).toEqual([[], []]);
  });

  it("refuses a store off the allowlist, an unknown distributor, a bad pick and an unread number", async () => {
    await expect(save({ distributor: "Northside" })).rejects.toBeInstanceOf(BadImport);
    await expect(save({ picks: [{ line: 7, itemId: "1" }] })).rejects.toBeInstanceOf(BadImport);
    w.allowed = false;
    await expect(save()).rejects.toThrow("allowlist");
    w.allowed = true;
    w.read.result = invoice({ header: { ...invoice().header, invoice_number: null } });
    await expect(save()).rejects.toBeInstanceOf(BadImport);
    expect([w.written, w.kept]).toEqual([[], []]);
  });
});
