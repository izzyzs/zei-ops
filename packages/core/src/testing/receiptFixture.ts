import { receiptHandle } from "../handles";
import type { Receipt } from "../types";

/** A synthetic open invoice: Acme Wholesale, INV 88213. */
export function acmeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    handle: receiptHandle("acme-wholesale", "88213"),
    distributorHandle: "acme-wholesale",
    invoiceNumber: "88213",
    invoiceDate: "2026-12-10",
    status: "open",
    startedBy: "Ana",
    startedAt: "2026-12-15T14:00:00Z",
    history: [],
    ...overrides,
  };
}
