import { describe, expect, it } from "vitest";
import {
  buildRequest,
  countsForOrdering,
  isConfirmed,
  requestHandle,
  RequestInvalid,
  unconfirmedToClose,
  type CustomerRequest,
} from "./requests";

const who = { handle: "req-abc123", requestedBy: "Dana", requestedAt: "2026-12-18T15:00:00.000Z" };

describe("buildRequest", () => {
  it("saves a catalog request against the item, open, with a default quantity of 1", () => {
    expect(buildRequest({ itemId: "1001" }, who)).toEqual({
      handle: "req-abc123",
      itemId: "1001",
      quantity: 1,
      requestedBy: "Dana",
      requestedAt: who.requestedAt,
      status: "open",
    });
  });

  it("keeps a not-in-catalog request's photo, link, barcode, description and contact", () => {
    const r = buildRequest(
      { photoFile: "gid://x/1", link: "example.com/rice-water", barcode: " 0123 4567 ", freeText: "  rice  water\nshampoo ", quantity: "2", customerContact: "555-0100" },
      who,
    );
    expect(r).toMatchObject({
      photoFile: "gid://x/1",
      link: "https://example.com/rice-water",
      barcode: "01234567",
      freeText: "rice water shampoo",
      quantity: 2,
      customerContact: "555-0100",
    });
  });

  it("refuses a request with nothing to identify the item", () => {
    expect(() => buildRequest({ quantity: 2, customerContact: "555-0100" }, who)).toThrow(RequestInvalid);
    expect(() => buildRequest({ freeText: "   " }, who)).toThrow(RequestInvalid);
  });

  it("refuses a quantity below 1, a fraction or a huge number", () => {
    for (const quantity of [0, -1, 1.5, "two", 1000]) {
      expect(() => buildRequest({ itemId: "1001", quantity }, who)).toThrow(RequestInvalid);
    }
  });

  it("refuses links that aren't web addresses", () => {
    for (const link of ["javascript:alert(1)", "ftp://example.com/x", "not a link", "localhost"]) {
      expect(() => buildRequest({ link }, who)).toThrow(RequestInvalid);
    }
  });

  it("refuses a non-numeric item id and a barcode with odd characters", () => {
    expect(() => buildRequest({ itemId: "gid://shopify/ProductVariant/1" }, who)).toThrow(RequestInvalid);
    expect(() => buildRequest({ barcode: "12<script>" }, who)).toThrow(RequestInvalid);
  });

  it("needs a signed-in name", () => {
    expect(() => buildRequest({ itemId: "1001" }, { ...who, requestedBy: " " })).toThrow(RequestInvalid);
  });

  it("cuts long text to one line of 200 characters", () => {
    const r = buildRequest({ freeText: "x".repeat(500) }, who);
    expect(r.freeText).toHaveLength(200);
  });
});

describe("requestHandle", () => {
  it("prefixes the phone's id, taken as it is", () => {
    expect(requestHandle("20261218-ab12cd34ef")).toBe("req-20261218-ab12cd34ef");
  });

  it("refuses short, uppercase or odd ids, so two ids never share a handle", () => {
    for (const id of ["abc", "20261218-AB12cd34ef", "20261218_ab12cd34ef", "x".repeat(65)]) expect(() => requestHandle(id)).toThrow(RequestInvalid);
  });
});

const base: CustomerRequest = { handle: "req-1", quantity: 1, requestedBy: "Dana", requestedAt: "2026-11-01T12:00:00.000Z", status: "open" };

describe("confirmed and unconfirmed", () => {
  it("a product, barcode, photo or link confirms a request; a description alone doesn't", () => {
    expect(isConfirmed({ itemId: "1" })).toBe(true);
    expect(isConfirmed({ barcode: "1" })).toBe(true);
    expect(isConfirmed({ photoFile: "f" })).toBe(true);
    expect(isConfirmed({ link: "https://x.com" })).toBe(true);
    expect(isConfirmed({})).toBe(false);
  });

  it("Q2: an unconfirmed request never counts for ordering; a closed or ordered one neither", () => {
    expect(countsForOrdering({ ...base, freeText: "rice water" })).toBe(false);
    expect(countsForOrdering({ ...base, itemId: "1" })).toBe(true);
    expect(countsForOrdering({ ...base, itemId: "1", status: "closed" })).toBe(false);
    expect(countsForOrdering({ ...base, itemId: "1", status: "ordered" })).toBe(false);
  });
});

describe("Q2: nightly close of unconfirmed requests", () => {
  const at = (days: number) => new Date(Date.parse(base.requestedAt) + days * 24 * 60 * 60 * 1000);
  const vague: CustomerRequest = { ...base, handle: "req-vague", freeText: "rice water shampoo" };
  const confirmed: CustomerRequest = { ...base, handle: "req-photo", freeText: "rice water", photoFile: "f" };
  const closed: CustomerRequest = { ...vague, handle: "req-closed", status: "closed" };

  it("leaves it open on day 44 and closes it on day 45", () => {
    expect(unconfirmedToClose([vague], at(44), 45)).toEqual([]);
    expect(unconfirmedToClose([vague], at(45), 45).map((r) => r.handle)).toEqual(["req-vague"]);
  });

  it("never closes a confirmed request or touches a closed one", () => {
    expect(unconfirmedToClose([confirmed, closed], at(400), 45)).toEqual([]);
  });

  it("uses the configured number of days", () => {
    expect(unconfirmedToClose([vague], at(9), 10)).toEqual([]);
    expect(unconfirmedToClose([vague], at(10), 10)).toHaveLength(1);
    expect(() => unconfirmedToClose([vague], at(10), 0)).toThrow();
  });
});
