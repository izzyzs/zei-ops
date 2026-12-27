import { billAmount, billsByWeek, sumMoney, todayIn, type Bill, type BillGroup } from "@zei-ops/core";
import { listDistributors, patient, receiptBills, receivingRecords, type AdminGraphql, type DistributorEntry, type ReceiptBill } from "@zei-ops/adapter-shopify";
import { ledgerLotHandlesByPrefix } from "./ledger.server";

/** Bills to pay: what the store owes on invoices received in the app. Only reads. */

export interface BillsView {
  groups: BillGroup[];
  total: string;
}

async function owed(shop: string, graphql: AdminGraphql, receipts: ReceiptBill[], distributors: DistributorEntry[], today: string): Promise<BillsView> {
  const byHandle = new Map(distributors.map((d) => [d.handle, d]));
  // One paid on delivery is never owed, so its lots needn't be read.
  const unpaid = receipts.filter((r) => !r.paidAt && byHandle.has(r.distributorHandle) && byHandle.get(r.distributorHandle)!.daysToPay !== 0);
  const bills: Bill[] = [];
  for (let i = 0; i < unpaid.length; i += 8) {
    bills.push(
      ...(await Promise.all(
        unpaid.slice(i, i + 8).map(async (r) => {
          const records = receivingRecords(graphql, byHandle.get(r.distributorHandle)!, { ledgerLotsByPrefix: (prefix) => ledgerLotHandlesByPrefix(shop, prefix) });
          return { receiptHandle: r.handle, distributorHandle: r.distributorHandle, invoiceNumber: r.invoiceNumber, invoiceDate: r.invoiceDate, amount: billAmount(r, await records.lotsForReceipt(r.handle)), open: r.status === "open" };
        }),
      )),
    );
  }
  const groups = billsByWeek(bills, new Map(distributors.map((d) => [d.handle, d.daysToPay])), today);
  return { groups, total: sumMoney(groups.map((g) => g.total)) };
}

export const unpaidBills = async (shop: string, graphql: AdminGraphql, distributors: DistributorEntry[], today: string): Promise<BillsView> => owed(shop, graphql, await receiptBills(graphql), distributors, today);

export interface BillsPage extends BillsView {
  names: Record<string, string>;
  /** The latest marked paid, to undo a wrong tap. */
  paid: { handle: string; distributor: string; invoiceNumber: string; paidDay: string; paidBy: string }[];
  /** Paid upfront or on delivery, so never listed. */
  upfront: string[];
}

export async function loadBills(shop: string, admin: AdminGraphql): Promise<BillsPage> {
  const graphql = patient(admin);
  const [distributors, receipts, store] = await Promise.all([listDistributors(graphql), receiptBills(graphql), graphql(`#graphql
    query BillsStore { shop { ianaTimezone } }`)]);
  const zone = store.shop.ianaTimezone || "UTC";
  const names = Object.fromEntries(distributors.map((d) => [d.handle, d.name]));
  return {
    ...(await owed(shop, graphql, receipts, distributors, todayIn(zone))),
    names,
    paid: receipts
      .filter((r) => r.paidAt)
      .sort((a, b) => Date.parse(b.paidAt!) - Date.parse(a.paidAt!))
      .slice(0, 20)
      .map((r) => ({ handle: r.handle, distributor: names[r.distributorHandle] ?? r.distributorHandle, invoiceNumber: r.invoiceNumber, paidDay: todayIn(zone, new Date(r.paidAt!)), paidBy: r.paidBy ?? "" })),
    upfront: distributors.filter((d) => d.daysToPay === 0).map((d) => d.name),
  };
}
