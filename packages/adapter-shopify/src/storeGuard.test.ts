import { describe, expect, it } from "vitest";
import { assertAllowedStore, parseAllowlist } from "./storeGuard";

describe("assertAllowedStore (B2)", () => {
  it("fails closed when no allowlist is set", () => {
    expect(() => assertAllowedStore("example.myshopify.com", parseAllowlist(undefined))).toThrow();
    expect(() => assertAllowedStore("example.myshopify.com", parseAllowlist(""))).toThrow();
  });
  it("refuses a store that is not listed", () => {
    expect(() =>
      assertAllowedStore("live-store.myshopify.com", parseAllowlist("dev-store.myshopify.com")),
    ).toThrow();
  });
  it("allows a listed store, ignoring case and spaces", () => {
    expect(() =>
      assertAllowedStore("Dev-Store.myshopify.com", parseAllowlist(" dev-store.myshopify.com ,x.myshopify.com")),
    ).not.toThrow();
  });
  it("refuses anything that is not a myshopify.com domain", () => {
    expect(() =>
      assertAllowedStore("dev-store.myshopify.com.evil.io", ["dev-store.myshopify.com.evil.io"]),
    ).toThrow();
  });
});
