import { afterEach, describe, expect, it, vi } from "vitest";
import { reportCheck } from "../apps/shopify-admin/app/alert.server";

describe("the nightly-check report to the dead-man's switch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function stubFetch(ok = true) {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      calls.push({ url, body: init.body });
      return { ok } as Response;
    });
    return calls;
  }

  it("is off without a URL", async () => {
    vi.stubEnv("ZEI_OPS_HEALTHCHECK_URL", "");
    const calls = stubFetch();
    expect(await reportCheck({ products: 3, mismatches: 0, unitsBooked: 0 })).toBe("off");
    expect(calls).toEqual([]);
  });

  it("pings success when nothing is off, and /fail with a summary on a mismatch or an error", async () => {
    vi.stubEnv("ZEI_OPS_HEALTHCHECK_URL", "https://hc.example/abc/");
    const calls = stubFetch();
    await reportCheck({ products: 3, mismatches: 0, unitsBooked: 0 });
    await reportCheck({ products: 3, mismatches: 2, unitsBooked: 5 });
    await reportCheck({ error: "Shopify said no" });
    expect(calls.map((c) => c.url)).toEqual(["https://hc.example/abc", "https://hc.example/abc/fail", "https://hc.example/abc/fail"]);
    expect(calls[1]!.body).toContain("2 mismatches");
    expect(calls[2]!.body).toContain("Shopify said no");
  });

  it("never throws when the report can't be sent", async () => {
    vi.stubEnv("ZEI_OPS_HEALTHCHECK_URL", "https://hc.example/abc");
    vi.stubGlobal("fetch", async () => {
      throw new Error("network down");
    });
    expect(await reportCheck({ products: 1, mismatches: 0, unitsBooked: 0 })).toBe("failed");
  });
});
