import { describe, expect, it } from "vitest";
import { Matcher, editDistance } from "./matching";
import type { CatalogItem } from "./ports";

const catalog: CatalogItem[] = [
  { itemId: "i1", title: "Acme Wide Tooth Comb AW101", sku: "012345678905", barcodes: ["012345678905"] },
  { itemId: "i2", title: "Acme Satin Bonnet Large #AW205", sku: "AW205-SKU", barcodes: [] },
  { itemId: "i3", title: "Acme Snap Clips 12 Pack AW310C", barcodes: [] },
  { itemId: "i4", title: "Acme Boar Bristle Brush Medium", barcodes: [] },
  { itemId: "i5", title: "Acme Clipper Cleaning Brush AWB023", barcodes: [] },
  { itemId: "i6", title: "Acme Mini Comb AW10", barcodes: [] },
];

const m = new Matcher(catalog, [{ itemId: "i4", distributorHandle: "acme-wholesale", vendorItemId: "AW412" }]);

describe("Matcher", () => {
  it("matches a barcode first, with no confirmation", () => {
    const r = m.match({ barcode: "012345678905", vendorItemId: "ZZ1" }, "acme-wholesale");
    expect(r).toMatchObject({ kind: "barcode", needsConfirmation: false, candidates: [{ itemId: "i1" }] });
  });

  it("matches a SKU next", () => {
    expect(m.match({ vendorItemId: "aw205-sku" }, "acme-wholesale")).toMatchObject({ kind: "sku", needsConfirmation: false });
  });

  it("matches an existing offer's vendor item ID for the same distributor only", () => {
    expect(m.match({ vendorItemId: "AW412" }, "acme-wholesale")).toMatchObject({ kind: "offer", candidates: [{ itemId: "i4" }] });
    expect(m.match({ vendorItemId: "AW412" }, "northside").kind).not.toBe("offer");
  });

  it("suggests a title that contains the code as a whole word, and asks for confirmation", () => {
    const r = m.match({ vendorItemId: "AW205" }, "acme-wholesale");
    expect(r).toMatchObject({ kind: "title_code", needsConfirmation: true, candidates: [{ itemId: "i2" }] });
  });

  it("does not match a short code inside a longer one", () => {
    const r = m.match({ vendorItemId: "AW10" }, "acme-wholesale");
    expect(r.candidates.map((c) => c.itemId)).toEqual(["i6"]);
  });

  it("suggests a title one character off for OCR slips", () => {
    const r = m.match({ vendorItemId: "AWB0023" }, "acme-wholesale");
    expect(r).toMatchObject({ kind: "title_code_near", candidates: [{ itemId: "i5" }] });
  });

  it("falls back to shared words, then to no match", () => {
    expect(m.match({ vendorItemId: "ZZ999", description: "BOAR BRISTLE BRUSH MED" }, "acme-wholesale")).toMatchObject({
      kind: "title_words",
      candidates: [{ itemId: "i4" }],
    });
    expect(m.match({ vendorItemId: "ZZ999", description: "PLASTIC CAPE" }, "acme-wholesale").kind).toBe("none");
  });

  it("finds another distributor's product by its code, never by its title", () => {
    const mixed = new Matcher(catalog, [], [{ itemId: "n1", title: "Northside Clip AW205", barcodes: ["777"] }]);
    expect(mixed.match({ barcode: "777" }, "acme-wholesale")).toMatchObject({ kind: "barcode", candidates: [{ itemId: "n1" }] });
    expect(mixed.match({ vendorItemId: "AW205" }, "acme-wholesale").candidates.map((c) => c.itemId)).toEqual(["i2"]);
  });

  it("never auto-picks when a sure key is shared by two items", () => {
    const dup = new Matcher([
      { itemId: "a", title: "A", barcodes: ["111"] },
      { itemId: "b", title: "B", barcodes: ["111"] },
    ]);
    expect(dup.match({ barcode: "111" }, "x")).toMatchObject({ ambiguous: true, needsConfirmation: true });
  });
});

describe("editDistance", () => {
  it("counts single edits and stops early", () => {
    expect(editDistance("DBB0023", "DBB023")).toBe(1);
    expect(editDistance("D8123", "D8123")).toBe(0);
    expect(editDistance("ABCDEFG", "A", 2)).toBe(3);
  });
});
