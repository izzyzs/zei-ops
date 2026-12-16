import { receiptHandle } from "../handles";
import type { Receipt } from "../types";

/** A synthetic invoice: Acme Wholesale, INV 88213, two pages. */
export function acmeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    handle: receiptHandle("acme-wholesale", "88213"),
    distributorHandle: "acme-wholesale",
    invoiceNumber: "88213",
    invoiceDate: "2026-12-10",
    invoiceTotal: { amount: "54.00", currencyCode: "USD" },
    costFactor: "1.000000",
    lines: [
      { lineNumber: 1, page: 1, vendorItemId: "D8123", description: "Shea butter 8 oz", quantityInvoiced: 12, price: "2.50", lineTotal: "30.00", itemId: "1001" },
      { lineNumber: 2, page: 1, vendorItemId: "N440", description: "Edge control 4 oz", quantityInvoiced: 6, price: "4.00", lineTotal: "24.00", itemId: "1002" },
      { lineNumber: 3, page: 2, vendorItemId: "Z9", description: "Satin bonnet (backordered)", quantityInvoiced: 0, price: "3.00", lineTotal: "0.00", itemId: "1003" },
      { lineNumber: 4, page: 2, vendorItemId: "X1", description: "Wide-tooth comb", quantityInvoiced: 3, price: null, lineTotal: null, itemId: "1004" },
    ],
    pagesDone: [],
    status: "open",
    startedBy: "Ana",
    startedAt: "2026-12-15T14:00:00Z",
    ...overrides,
  };
}
