import { describe, expect, it } from "vitest";
import { landedUnitCosts } from "./landedCost";

describe("landedUnitCosts", () => {
  it("keeps printed prices when there is no freight or discount", () => {
    const r = landedUnitCosts([{ unitPrice: "1.02", lineTotal: "24.48" }], "0.00", []);
    expect(r.unitCosts).toEqual(["1.02"]);
    expect(r.factor).toBe("1.000000");
  });

  it("spreads an off-invoice discount by line value, backorders included", () => {
    // 100.00 of goods, 10.00 off: every price drops 10%
    const r = landedUnitCosts(
      [
        { unitPrice: "2.00", lineTotal: "40.00" },
        { unitPrice: "5.00", lineTotal: "60.00" },
        { unitPrice: "3.00", lineTotal: "0.00" }, // backordered
      ],
      null,
      ["-10.00"],
    );
    expect(r.unitCosts).toEqual(["1.80", "4.50", "2.70"]);
  });

  it("adds freight the same way", () => {
    const r = landedUnitCosts([{ unitPrice: "1.00", lineTotal: "50.00" }], "5.00", []);
    expect(r.unitCosts).toEqual(["1.10"]);
  });

  it("leaves free lines uncosted and lists them", () => {
    const r = landedUnitCosts([{ unitPrice: "1.00", lineTotal: "10.00" }, { unitPrice: "0.000", lineTotal: "0.00" }], null, []);
    expect(r.unitCosts).toEqual(["1.00", null]);
    expect(r.freeLines).toEqual([1]);
  });

  it("rounds half up to the cent", () => {
    // factor 0.9 on 0.25 = 0.225 -> 0.23
    const r = landedUnitCosts([{ unitPrice: "0.25", lineTotal: "100.00" }], null, ["-10.00"]);
    expect(r.unitCosts).toEqual(["0.23"]);
  });
});
