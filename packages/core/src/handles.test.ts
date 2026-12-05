import { describe, expect, it } from "vitest";
import { distributorHandle, lotHandle, offerHandle } from "./handles";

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

describe("lotHandle", () => {
  it("is stable for the same receipt line, so a retry upserts the same lot", () => {
    expect(lotHandle("R-20261210-01", 4)).toBe(lotHandle("R-20261210-01", 4));
    expect(lotHandle("R-20261210-01", 4)).toBe("lot-r-20261210-01-4");
  });
  it("rejects line numbers below 1", () => {
    expect(() => lotHandle("r1", 0)).toThrow();
  });
});
