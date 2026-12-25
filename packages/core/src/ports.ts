import type { Distributor, Receipt, ReceivingCount, ReceivingLot, SupplierOffer } from "./types";

/** Interfaces each adapter implements (docs/architecture.md, Code structure). */

export interface CatalogItem {
  itemId: string;
  title: string;
  sku?: string;
  barcodes: string[];
  /** The store's current cost for the item, if it keeps one. Used only to flag likely misreads. */
  unitCost?: string;
}

export interface CatalogSource {
  findByCode(code: string): Promise<CatalogItem[]>;
  search(text: string, limit: number): Promise<CatalogItem[]>;
  getItem(itemId: string): Promise<CatalogItem | null>;
}

/** Why stock changed. Received and correction come from Receive stock; the rest from shelf counts and Adjust stock (R2). */
export type AdjustReason = "received" | "correction" | "shrinkage" | "damaged";

export interface InventoryChange {
  itemId: string;
  /** Change in on-hand. Never 0. */
  delta: number;
  reason: AdjustReason;
  /** Idempotent: the same key never changes stock twice (R1, R8). */
  idempotencyKey: string;
  /** The record the change is for: a count, a lot or an adjust entry (R2). */
  referenceId: string;
  /**
   * Adjust stock only: the available count the screen showed. Shopify refuses
   * the change if it has moved since (compare and swap). Absent: no check.
   */
  changeFromQuantity?: number;
}

/**
 * Shopify refused a stock change outright (it answered, with errors), so
 * nothing changed and a retry under the same key would be refused again.
 * Any other failure may have changed stock and is retried, never cancelled.
 */
export class StockChangeRefused extends Error {
  constructor(
    message: string,
    /** True when the count moved since it was shown (compare and swap). */
    readonly stale = false,
  ) {
    super(message);
    this.name = "StockChangeRefused";
  }
}

export interface InventoryStore {
  onHand(itemId: string): Promise<number>;
  adjust(change: InventoryChange): Promise<void>;
}

/** A product as Quick add creates it: no stock, one variant (N1). */
export interface NewProduct {
  title: string;
  /** The invoice's distributor name. */
  vendor: string;
  barcode: string;
  /** The barcode again, for stores whose SKUs are barcodes. */
  sku: string;
  /** Retail price. */
  price: string;
  cost: string;
  /** Existing tags, plus new ones only where "Create tag" was chosen. */
  tags: string[];
}

/** Creating products, for Quick add at receiving. Only the adapter knows how. */
export interface ProductStore {
  /** Products whose barcode or SKU is exactly this code. */
  findByCode(code: string): Promise<CatalogItem[]>;
  /** Creates the product with no stock and returns it. */
  createProduct(product: NewProduct): Promise<CatalogItem>;
  /**
   * Finishes a product that an earlier, failed try of createProduct made (e.g.
   * its sales channels). Does nothing to a product Quick add didn't make.
   */
  finishProduct(product: Pick<NewProduct, "title" | "barcode">): Promise<void>;
}

export interface SalesHistory {
  unitsSold(itemId: string, from: string, to: string): Promise<number>;
}

export interface RecordStore {
  upsertDistributor(d: Distributor): Promise<void>;
  upsertOffer(o: SupplierOffer): Promise<void>;
  getOffer(handle: string): Promise<SupplierOffer | null>;
  upsertReceipt(r: Receipt): Promise<void>;
  getReceipt(handle: string): Promise<Receipt | null>;
  upsertLot(l: ReceivingLot): Promise<void>;
  getLot(handle: string): Promise<ReceivingLot | null>;
  lotsForReceipt(receiptHandle: string): Promise<ReceivingLot[]>;
  upsertCount(c: ReceivingCount): Promise<void>;
  getCount(handle: string): Promise<ReceivingCount | null>;
  countsForLot(lotHandle: string): Promise<ReceivingCount[]>;
}

export interface LedgerEntry {
  /** The same key as the inventory change it stands for (L2). */
  key: string;
  itemId: string;
  lotHandle: string;
  delta: number;
  reason: AdjustReason;
  /** Counts and corrections: the lot's unit cost and date received, for its ledger balance. */
  unitCost?: string;
  dateReceived?: string;
  /** Adjust stock: who saved it, their note, and the compare-and-swap count, so a retry sends the same request. */
  enteredBy?: string;
  note?: string;
  changeFromQuantity?: number;
}

/**
 * The cost ledger's side of an inventory change (L2): written pending before
 * the Shopify change, confirmed after. Writing the same key again changes nothing.
 */
export interface LedgerStore {
  writePending(entries: LedgerEntry[]): Promise<void>;
  confirm(keys: string[]): Promise<void>;
  cancel(keys: string[]): Promise<void>;
}
