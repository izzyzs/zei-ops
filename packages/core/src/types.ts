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

/** One invoice received (docs/architecture.md, `receipt`). */
export interface Receipt {
  handle: string;
  distributorHandle: string;
  invoiceNumber: string;
  invoiceDate?: string; // YYYY-MM-DD
  invoiceTotal?: Money;
  /** Scales every read or confirmed price into a unit cost: freight and invoice discounts spread in (landedCost). */
  costFactor: string;
  lines: ReceiptLine[];
  pagesDone: PageDone[];
  /** The delivery stamp, as written on the paper at the door. */
  stamp?: DeliveryStamp;
  /** The first-scan file, as the adapter names it. Opaque to core. */
  firstScanFile?: string;
  status: "open" | "finished";
  startedBy: string;
  startedAt: string; // ISO date-time
  finishedBy?: string;
  finishedAt?: string;
}

/** An invoice line as read and reviewed at Start receipt. */
export interface ReceiptLine {
  lineNumber: number;
  page?: number;
  vendorItemId?: string;
  description: string;
  quantityInvoiced: number;
  /** Price per unit as read. Null when it could not be read. */
  price: string | null;
  lineTotal?: string | null;
  /** The matched product. Null for a line skipped at review. */
  itemId: string | null;
}

export interface DeliveryStamp {
  boxes?: number;
  deliveryService?: string;
  receivedBy?: string;
  date?: string; // YYYY-MM-DD
}

export interface PageDone {
  page: number;
  by: string;
  at: string;
}

export type LotStatus = "open" | "checked" | "short" | "over" | "not_on_invoice";

export type CostBasis = "invoice" | "shopify_cost" | "offer" | "first_delivery" | "pending";

export interface ReceivingLot {
  handle: string;
  receiptHandle?: string; // empty on opening lots
  /** Invoice line number. Empty for a product not on the invoice. */
  lineNumber?: number;
  page?: number;
  itemId: string;
  distributorHandle: string;
  offerHandle?: string; // empty on opening lots
  vendorItemId?: string;
  quantityInvoiced: number;
  invoicePrice?: Money;
  confirmedPrice?: Money;
  priceConfirmedBy?: string;
  priceConfirmedAt?: string;
  /** Sum of the lot's posted counts, corrections included (R5). */
  quantityReceived: number;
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

export type CountStatus = "pending" | "posted" | "held";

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
