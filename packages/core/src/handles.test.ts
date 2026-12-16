import { describe, expect, it } from "vitest";
import {
  countHandle,
  distributorHandle,
  lotHandle,
  notOnInvoiceLotHandle,
  offerHandle,
  receiptHandle,
  shelfCountKey,
} from "./handles";

describe("distributorHandle", () => {
  it("slugs the name", () => {
    expect(distributorHandle("Acme Wholesale & Co.")).toBe("acme-wholesale-and-co");
  });
  it("rejects names with no letters or digits", () => {
    expect(() => distributorHandle("  --  ")).toThrow();
  });
});

describe("offerHandle (O1: one offer per distributor and item)", () => {
  it("uses the vendor item id when there is one", () => {
    expect(offerHandle("acme-wholesale", { vendorItemId: "D8123", itemId: "1" })).toBe(
      "acme-wholesale--d8123",
    );
  });
  it("is the same for the same distributor and code, whatever the case or spacing", () => {
    const a = offerHandle("acme-wholesale", { vendorItemId: " d8123 ", itemId: "1" });
    const b = offerHandle("acme-wholesale", { vendorItemId: "D8123", itemId: "2" });
    expect(a).toBe(b);
  });
  it("falls back to the item id", () => {
    expect(offerHandle("acme-wholesale", { itemId: "4471" })).toBe("acme-wholesale--v4471");
  });
  it("differs across distributors for the same code", () => {
    expect(offerHandle("a", { vendorItemId: "X1", itemId: "1" })).not.toBe(
      offerHandle("b", { vendorItemId: "X1", itemId: "1" }),
    );
  });
});

describe("receipt, lot and count handles", () => {
  it("one receipt per distributor and invoice number", () => {
    expect(receiptHandle("acme-wholesale", "INV 88213")).toBe("receipt-acme-wholesale-inv-88213");
    expect(receiptHandle("acme-wholesale", " inv-88213 ")).toBe(receiptHandle("acme-wholesale", "INV 88213"));
  });
  it("is stable for the same invoice line, so a retry upserts the same lot", () => {
    expect(lotHandle("acme-wholesale", "88213", 4)).toBe("lot-acme-wholesale-88213-4");
    expect(lotHandle("acme-wholesale", "88213", 4)).toBe(lotHandle("acme-wholesale", "88213", 4));
  });
  it("rejects line numbers below 1", () => {
    expect(() => lotHandle("a", "1", 0)).toThrow();
  });
  it("names a not-on-invoice lot by the product", () => {
    expect(notOnInvoiceLotHandle("acme-wholesale", "88213", "4471")).toBe("lot-acme-wholesale-88213-x4471");
    expect(() => notOnInvoiceLotHandle("a", "1", "gid://x")).toThrow();
  });
  it("count handles and the shelf-count key", () => {
    expect(countHandle("01HZX")).toBe("rc-01hzx");
    expect(shelfCountKey("lot-a-1-2")).toBe("count-lot-a-1-2");
    expect(() => countHandle(" ")).toThrow();
  });
});
