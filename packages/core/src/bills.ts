/**
 * Unpaid bills (docs/architecture.md, "Bills to pay"): invoices received in
 * the app that nobody has marked paid, by the week they are due. The app
 * never pays anything; it only shows what is still owed beside a budget.
 */

import { addDays } from "./dates";
import { fromMicros, sumMoney, toMicros } from "./money";
import { invoiceSubtotal } from "./receiving";
import type { Receipt, ReceivingLot } from "./types";

export interface Bill {
  receiptHandle: string;
  distributorHandle: string;
  invoiceNumber: string;
  invoiceDate: string; // YYYY-MM-DD
  /** Dollars. */
  amount: string;
  /** Still being received, so the amount can grow. */
  open: boolean;
}

/** What an invoice comes to: what was received at its entered costs, plus freight, less the invoice discount. */
export const billAmount = (receipt: Pick<Receipt, "freight" | "invoiceDiscount">, lots: ReceivingLot[]): string =>
  fromMicros(toMicros(invoiceSubtotal(lots)) + toMicros(receipt.freight?.amount ?? "0") - toMicros(receipt.invoiceDiscount?.amount ?? "0"), 2);

export interface DueBill extends Bill {
  /** Left out when nobody has said how long this distributor gives. */
  due?: string;
}

export interface BillGroup {
  kind: "overdue" | "week" | "unknown";
  /** The week's Monday and Sunday. */
  from?: string;
  to?: string;
  total: string;
  bills: DueBill[];
}

/**
 * Bills by when they are due: overdue ones first, then week by week (Monday
 * to Sunday), then those with no due date. `daysToPay` is by distributor. One
 * with 0 days is left out, because it is paid upfront or on delivery, and so
 * is an invoice nothing has been received on yet.
 */
export function billsByWeek(bills: Bill[], daysToPay: ReadonlyMap<string, number | undefined>, today: string): BillGroup[] {
  const groups = new Map<string, Omit<BillGroup, "total">>();
  for (const b of bills) {
    const days = daysToPay.get(b.distributorHandle);
    if (days === 0 || toMicros(b.amount) <= 0n) continue;
    const due = days === undefined || !b.invoiceDate ? undefined : addDays(b.invoiceDate, days);
    let key = "z";
    let group: Omit<BillGroup, "total"> = { kind: "unknown", bills: [] };
    if (due && due < today) [key, group] = ["", { kind: "overdue", bills: [] }];
    else if (due) {
      const from = addDays(due, -((new Date(`${due}T00:00:00Z`).getUTCDay() + 6) % 7));
      [key, group] = [from, { kind: "week", from, to: addDays(from, 6), bills: [] }];
    }
    if (!groups.has(key)) groups.set(key, group);
    groups.get(key)!.bills.push({ ...b, ...(due ? { due } : {}) });
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, g]) => ({
      ...g,
      bills: g.bills.sort((a, b) => (a.due ?? a.invoiceDate).localeCompare(b.due ?? b.invoiceDate) || a.receiptHandle.localeCompare(b.receiptHandle)),
      total: sumMoney(g.bills.map((b) => b.amount)),
    }));
}
