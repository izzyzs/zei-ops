/** Domain types. No Shopify field keys or GIDs here (see docs/architecture.md). */

export type Money = { amount: string; currencyCode: "USD" };

export type PriceSource = "invoice" | "website" | "printed catalog" | "sales rep";

export interface Distributor {
  handle: string;
  name: string;
  orderMinimum?: Money;
  orderIntervalDays?: number;
}

export interface SupplierOffer {
  handle: string;
  itemId: string;
  distributorHandle: string;
  vendorItemId?: string;
  unitCost: Money;
  packSize?: number;
  moq?: number;
  priceSource: PriceSource;
  priceDate: string; // YYYY-MM-DD
  status: "active" | "discontinued";
}

/** One invoice received (docs/architecture.md, `receipt`; simplified Dec 16). */
export interface Receipt {
  handle: string;
  distributorHandle: string;
  invoiceNumber: string;
  invoiceDate: string; // YYYY-MM-DD, typed at Open invoice
  /** The first-scan file, as the adapter names it. Opaque to core. Optional. */
  firstScanFile?: string;
  /** Typed at Close, spread into unit costs. */
  freight?: Money;
  /** Typed at Close, only for a discount printed for the whole invoice. */
  invoiceDiscount?: Money;
  /** Closed = completed, not locked: later edits are saved and logged in `history` (C5). */
  status: "open" | "closed";
  startedBy: string;
  startedAt: string; // ISO date-time
  /** Latest close. */
  closedBy?: string;
  closedAt?: string;
  /** Closes, reopens, cost changes and edits after close, oldest first (C5). */
  history: HistoryEntry[];
}

/**
 * The receipt's audit trail (C5). Closes (with the values they replaced, when
 * a closed invoice's freight or discount is changed), reopens, every cost
 * change, and every count or correction saved after the invoice was closed.
 */
export type HistoryEntry =
  | {
      what: "close";
      freight: string;
      invoiceDiscount: string;
      /** Set when a closed invoice was closed again with other values: what they replaced. */
      previous?: { freight: string; invoiceDiscount: string };
      by: string;
      at: string;
    }
  | { what: "reopen"; by: string; at: string }
  | { what: "cost"; lotHandle: string; old: string; new: string; by: string; at: string }
  /** A count or correction saved on a closed invoice: the lot's units received before and after. */
  | { what: "count"; lotHandle: string; countHandle: string; kind: "count" | "correction"; old: number; new: number; by: string; at: string };

/** Receiving lots follow their receipt (open or closed); opening lots are closed. */
export type LotStatus = "open" | "closed";

export type CostBasis = "invoice" | "shopify_cost" | "offer" | "first_delivery" | "pending";

/** One product received on one invoice (one lot per product per invoice, C4), or an opening lot. */
export interface ReceivingLot {
  handle: string;
  receiptHandle?: string; // empty on opening lots
  itemId: string;
  distributorHandle: string;
  offerHandle?: string; // empty on opening lots
  vendorItemId?: string;
  /** Receiving lots: the cost per unit typed at receiving, from the invoice line. */
  enteredCost?: Money;
  /** Sum of the lot's posted counts, corrections included (R5). */
  quantityReceived: number;
  /** The entered cost until the invoice is closed, then with freight and any invoice discount spread in (C6). */
  unitCostPaid?: Money;
  dateReceived: string; // YYYY-MM-DD
  invoiceNumber?: string;
  receivedBy: string;
  status: LotStatus;
  source: "receiving" | "opening";
  costBasis: CostBasis;
  shelfCount?: number;
  onHandBefore?: number;
}

export type CountStatus = "pending" | "posted";

/** One count entry ("this box has 6"), or a correction of a mistyped one. Its handle is the idempotency key. */
export interface ReceivingCount {
  handle: string;
  receiptHandle: string;
  lotHandle: string;
  kind: "count" | "correction";
  /** Positive for a count, negative for a correction. */
  quantity: number;
  /** Corrections only: the handle of the count being corrected. */
  corrects?: string;
  enteredBy: string;
  enteredAt: string;
  status: CountStatus;
}
