import { describe, expect, it } from "vitest";
import { nextDay, todayIn, zonedMidnight } from "./dates";

describe("Margins date range in the store's time zone", () => {
  it("finds midnight in New York, in winter and in summer", () => {
    expect(zonedMidnight("2026-12-17", "America/New_York")).toBe("2026-12-17T05:00:00.000Z");
    expect(zonedMidnight("2026-07-01", "America/New_York")).toBe("2026-07-01T04:00:00.000Z");
    expect(zonedMidnight("2026-12-17", "UTC")).toBe("2026-12-17T00:00:00.000Z");
  });
  it("crosses month and year ends", () => {
    expect(nextDay("2026-12-31")).toBe("2027-01-01");
    expect(nextDay("2026-02-28")).toBe("2026-03-01");
  });
  it("knows today in the store's zone", () => {
    expect(todayIn("America/New_York", new Date("2026-12-17T03:00:00Z"))).toBe("2026-12-16");
  });
});
