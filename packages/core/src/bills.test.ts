import { describe, expect, it } from "vitest";
import { billAmount, billsByWeek, type Bill } from "./bills";
import { usd } from "./receiving";
import type { ReceivingLot } from "./types";

const bill = (receiptHandle: string, invoiceDate: string, over: Partial<Bill> = {}): Bill => ({ receiptHandle, distributorHandle: "acme", invoiceNumber: receiptHandle, invoiceDate, amount: "100.00", open: false, ...over });
const terms = new Map<string, number | undefined>([["acme", 30], ["cash", 0], ["northside", undefined]]);

describe("unpaid bills", () => {
  it("groups by due week, overdue first and unknown last", () => {
    // Sunday Dec 27, 2026. Its week runs from Monday the 21st.
    const got = billsByWeek(
      [bill("later", "2026-12-05"), bill("sunday", "2026-12-04", { amount: "50.50" }), bill("late", "2026-11-26"), bill("today", "2026-11-27"), bill("who", "2026-12-01", { distributorHandle: "northside" })],
      terms,
      "2026-12-27",
    );
    expect(got.map((g) => [g.kind, g.from, g.to, g.total, g.bills.map((b) => `${b.receiptHandle} ${b.due}`)])).toEqual([
      ["overdue", undefined, undefined, "100.00", ["late 2026-12-26"]],
      ["week", "2026-12-21", "2026-12-27", "100.00", ["today 2026-12-27"]],
      ["week", "2026-12-28", "2027-01-03", "50.50", ["sunday 2027-01-03"]],
      ["week", "2027-01-04", "2027-01-10", "100.00", ["later 2027-01-04"]],
      ["unknown", undefined, undefined, "100.00", ["who undefined"]],
    ]);
  });

  it("leaves out what is paid on delivery and invoices with nothing received", () => {
    expect(billsByWeek([bill("cod", "2026-12-20", { distributorHandle: "cash" }), bill("empty", "2026-12-20", { amount: "0.00" })], terms, "2026-12-27")).toEqual([]);
  });

  it("adds freight and takes off the invoice discount", () => {
    const lot = (quantityReceived: number, cost: string) => ({ quantityReceived, enteredCost: usd(cost) }) as ReceivingLot;
    expect(billAmount({ freight: usd("12.00"), invoiceDiscount: usd("2.50") }, [lot(12, "1.25"), lot(3, "4.00")])).toBe("36.50");
    expect(billAmount({}, [])).toBe("0.00");
  });
});
