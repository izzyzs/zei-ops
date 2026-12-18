import { describe, expect, it } from "vitest";
import { invoiceKey, looksLikeSameInvoice, similarInvoices } from "./invoiceMatch";
import { receiptHandle } from "./handles";

describe("invoiceKey", () => {
  it("drops spaces, dashes, case, INV and leading zeros", () => {
    expect(invoiceKey(" INV-0088213 ")).toBe("88213");
    expect(invoiceKey("Invoice 88213")).toBe("88213");
    expect(invoiceKey("ab-12")).toBe("ab12");
    expect(invoiceKey("0")).toBe("0");
  });
});

describe("looksLikeSameInvoice", () => {
  it("matches the same number typed differently", () => {
    expect(looksLikeSameInvoice("88213", "INV 088213")).toBe(true);
  });
  it("matches one keystroke apart: wrong, missing, extra or swapped digit", () => {
    expect(looksLikeSameInvoice("1009334", "1009335")).toBe(true);
    expect(looksLikeSameInvoice("1009334", "100934")).toBe(true);
    expect(looksLikeSameInvoice("1009334", "10093344")).toBe(true);
    expect(looksLikeSameInvoice("1009334", "1009343")).toBe(true);
  });
  it("doesn't match numbers two keystrokes apart or short numbers", () => {
    expect(looksLikeSameInvoice("1009334", "1018719")).toBe(false);
    expect(looksLikeSameInvoice("1009334", "1009355")).toBe(false);
    expect(looksLikeSameInvoice("123", "124")).toBe(false);
    expect(looksLikeSameInvoice("", "")).toBe(false);
  });
});

describe("similarInvoices", () => {
  const r = (d: string, n: string, status: "open" | "closed" = "open") => ({ handle: receiptHandle(d, n), distributorHandle: d, invoiceNumber: n, status });
  const existing = [r("acme-wholesale", "88213"), r("acme-wholesale", "90001"), r("northside-distributors", "88214"), r("acme-wholesale", "77100", "closed")];
  it("finds the distributor's look-alikes only", () => {
    expect(similarInvoices(r("acme-wholesale", "88214"), existing).map((x) => x.invoiceNumber)).toEqual(["88213"]);
  });
  it("checks closed invoices only for the same number typed differently, not the next number in sequence", () => {
    expect(similarInvoices(r("acme-wholesale", "77101"), existing)).toEqual([]);
    expect(similarInvoices(r("acme-wholesale", "INV 077100"), existing).map((x) => x.invoiceNumber)).toEqual(["77100"]);
  });
  it("leaves out the exact same invoice, which opens again", () => {
    expect(similarInvoices(r("acme-wholesale", "88213"), existing)).toEqual([]);
  });
});
