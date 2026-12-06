import type { Distributor, ReceivingLot, SupplierOffer } from "./types";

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

export interface InventoryStore {
  onHand(itemId: string): Promise<number>;
  /** Idempotent: the same key never adds stock twice (R1). Quantity must be > 0 (R2). */
  addReceived(input: {
    itemId: string;
    quantity: number;
    idempotencyKey: string;
    referenceId: string;
  }): Promise<void>;
}

export interface SalesHistory {
  unitsSold(itemId: string, from: string, to: string): Promise<number>;
}

export interface RecordStore {
  upsertDistributor(d: Distributor): Promise<void>;
  upsertOffer(o: SupplierOffer): Promise<void>;
  upsertLot(l: ReceivingLot): Promise<void>;
  getOffer(handle: string): Promise<SupplierOffer | null>;
  getLot(handle: string): Promise<ReceivingLot | null>;
}
