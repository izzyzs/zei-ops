import { describe, expect, it } from "vitest";
import type { LotBalance, ProductLedger } from "./ledger";
import { lotRows, offerRows, productCosts } from "./productCosts";
import type { ReceivingLot, SupplierOffer } from "./types";

const usd = (amount: string) => ({ amount, currencyCode: "USD" as const });
const offer = (distributorHandle: string, cost: string, priceDate: string, over: Partial<SupplierOffer> = {}): SupplierOffer => ({
  handle: `${distributorHandle}--${over.vendorItemId ?? "v1"}`,
  itemId: "1",
  distributorHandle,
  unitCost: usd(cost),
  priceSource: "invoice",
  priceDate,
  status: "active",
  ...over,
});
const lot = (handle: string, dateReceived: string, cost: string | null, over: Partial<ReceivingLot> = {}): ReceivingLot => ({
  handle,
  itemId: "1",
  distributorHandle: "acme",
  quantityReceived: 6,
  ...(cost ? { unitCostPaid: usd(cost) } : {}),
  dateReceived,
  receivedBy: "Sam",
  status: "closed",
  source: "receiving",
  costBasis: "invoice",
  ...over,
});
const balance = (lotHandle: string, left: number, over: Partial<LotBalance> = {}): LotBalance => ({
  lotHandle,
  itemId: "1",
  received: 6,
  left,
  unitCost: "2.00",
  costBasis: "invoice",
  dateReceived: "2026-12-01",
  opening: false,
  seq: 1,
  ...over,
});
const ledger = (lots: LotBalance[], unlotted = 0): ProductLedger => ({ itemId: "1", lots, unlotted, costWritten: null });

describe("offerRows", () => {
  it("lists each distributor once, cheapest first by amount, not as text", () => {
    const rows = offerRows([offer("acme", "10.00", "2026-12-01"), offer("northside", "9.50", "2026-12-01")], "2026-12-26");
    expect(rows.map((r) => r.offer.distributorHandle)).toEqual(["northside", "acme"]);
  });

  it("uses a distributor's newest offer even when an older one is cheaper, and keeps the older one under it", () => {
    const rows = offerRows([offer("acme", "2.00", "2026-03-01"), offer("acme", "2.50", "2026-12-01", { vendorItemId: "a-1" })], "2026-12-26");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.offer.unitCost.amount).toBe("2.50");
    expect(rows[0]!.others.map((o) => o.unitCost.amount)).toEqual(["2.00"]);
  });

  it("puts discontinued offers last, and never ahead of the distributor's active one", () => {
    const rows = offerRows(
      [
        offer("gone", "1.00", "2026-12-01", { status: "discontinued" }),
        offer("acme", "3.00", "2026-01-01"),
        offer("acme", "1.50", "2026-12-01", { vendorItemId: "a-1", status: "discontinued" }),
      ],
      "2026-12-26",
    );
    expect(rows.map((r) => r.offer.unitCost.amount)).toEqual(["3.00", "1.00"]);
  });

  it("marks a price older than 90 days, or with no date", () => {
    const old = (date: string) => offerRows([offer("acme", "1.00", date)], "2026-12-26")[0]!.oldPrice;
    expect(old("2026-09-27")).toBe(false); // 90 days
    expect(old("2026-09-26")).toBe(true);
    expect(old("")).toBe(true);
  });
});

describe("lotRows", () => {
  it("joins what came in with what is left, newest first, opening lots last", () => {
    const rows = lotRows(
      [lot("opening-1", "2026-12-10", "1.00", { source: "opening", costBasis: "shopify_cost" }), lot("a", "2026-12-01", "2.00"), lot("b", "2026-12-20", "2.25")],
      ledger([balance("a", 0), balance("b", 5), balance("opening-1", 0, { opening: true })]),
    );
    expect(rows.map((r) => [r.lotHandle, r.left, r.unitCost])).toEqual([
      ["b", 5, "2.25"],
      ["a", 0, "2.00"],
      ["opening-1", 0, "1.00"],
    ]);
  });

  it("marks estimated costs, and leaves a pending cost empty", () => {
    const rows = lotRows([lot("p", "2026-12-01", null, { source: "opening", costBasis: "pending" }), lot("s", "2026-12-01", "1.00", { costBasis: "shopify_cost" })], null);
    expect(rows.map((r) => [r.lotHandle, r.unitCost, r.estimated])).toEqual([
      ["s", "1.00", false],
      ["p", null, true],
    ]);
  });

  it("doesn't guess units left for a lot the ledger doesn't know, and shows a lot only the ledger knows", () => {
    const rows = lotRows([lot("a", "2026-12-02", "2.00")], ledger([balance("ledger-only", 3)]));
    expect(rows.map((r) => [r.lotHandle, r.left, r.distributorHandle])).toEqual([
      ["a", null, "acme"],
      ["ledger-only", 3, ""],
    ]);
  });
});

describe("productCosts", () => {
  it("reports units sold beyond what the lots held", () => {
    const view = productCosts({ offers: [], lots: [lot("a", "2026-12-20", "2.00")], ledger: ledger([balance("a", 6)], -3), today: "2026-12-26" });
    expect([view.lots[0]!.left, view.unlotted]).toEqual([6, -3]);
  });

  it("reports units held with no lot, and works for a product with nothing yet", () => {
    expect(productCosts({ offers: [], lots: [], ledger: ledger([], 4), today: "2026-12-26" })).toEqual({ offers: [], lots: [], unlotted: 4 });
    expect(productCosts({ offers: [], lots: [], ledger: null, today: "2026-12-26" })).toEqual({ offers: [], lots: [], unlotted: 0 });
  });
});
