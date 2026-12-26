import { describe, expect, it } from "vitest";
import { addUpSales, startSalesExport } from "./salesHistory";
import { patient } from "./throttle";

const order = (id: string, processedAt: string, over = {}) => JSON.stringify({ id, processedAt, cancelledAt: null, test: false, ...over });
const sold = (parent: string, variant: string | null, units: number) => JSON.stringify({ id: `l${Math.random()}`, currentQuantity: units, variant: variant && { id: `gid://shopify/ProductVariant/${variant}` }, __parentId: parent });

describe("addUpSales", () => {
  it("adds units per product per day in the store's time zone", async () => {
    const h = await addUpSales(
      [order("o1", "2026-12-02T03:30:00Z"), sold("o1", "7", 2), sold("o1", "8", 1), order("o2", "2026-12-01T18:00:00Z"), sold("o2", "7", 3), sold("o2", null, 9), sold("o2", "8", 0)],
      "America/New_York",
    );
    expect(Object.fromEntries(h.items)).toEqual({ 7: { "2026-12-01": 5 }, 8: { "2026-12-01": 1 } });
    expect(h).toMatchObject({ orders: 2, read: 2, firstDay: "2026-12-01" });
  });

  it("leaves out cancelled and test orders, and takes a line that comes before its order", async () => {
    const h = await addUpSales(
      [sold("o3", "7", 4), sold("o1", "7", 1), order("o1", "2026-12-01T18:00:00Z", { cancelledAt: "2026-12-01T19:00:00Z" }), sold("o1", "7", 1), order("o2", "2026-12-01T18:00:00Z", { test: true }), sold("o2", "7", 1), order("o3", "2026-12-05T18:00:00Z")],
      "UTC",
    );
    expect(Object.fromEntries(h.items)).toEqual({ 7: { "2026-12-05": 4 } });
    expect([h.orders, h.read]).toEqual([1, 3]);
  });

  it("asks only for a real day", async () => {
    await expect(startSalesExport(async () => ({}), "2026-1-1 OR x")).rejects.toThrow("Bad day");
  });
});

describe("patient", () => {
  it("waits out a throttled call, and passes any other error on", async () => {
    let n = 0;
    const g = patient(async () => { if (++n < 3) throw new Error("Throttled"); return "ok"; }, 5, 1);
    expect(await g("q")).toBe("ok");
    await expect(patient(async () => { throw new Error("Throttled"); }, 2, 1)("q")).rejects.toThrow("Throttled");
    n = 0;
    await expect(patient(async () => { n++; throw new Error("Access denied"); }, 5, 1)("q")).rejects.toThrow("Access denied");
    expect(n).toBe(1);
  });
});
