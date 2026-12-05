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

export interface ReceivingLot {
  handle: string;
  itemId: string;
  distributorHandle: string;
  offerHandle: string;
  vendorItemId?: string;
  quantityReceived: number;
  unitCostPaid: Money;
  dateReceived: string; // YYYY-MM-DD
  invoiceNumber?: string;
  receivedBy: string;
  quantityLeft: number;
  status: "pending" | "posted";
}
