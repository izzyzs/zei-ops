/**
 * In-memory adapter for core tests (docs/architecture.md: core's unit tests
 * run against an in-memory adapter). It behaves like Shopify where it matters
 * for the invariants: upserts by handle, and an idempotency key never changes
 * stock twice. Faults can be injected at any write, before or after its
 * effect, to stand in for a lost request or a lost response.
 */

import { StockChangeRefused } from "../ports";
import type { CatalogItem, InventoryChange, InventoryStore, LedgerEntry, LedgerStore, NewProduct, ProductStore, RecordStore } from "../ports";
import type { Distributor, Receipt, ReceivingCount, ReceivingLot, SupplierOffer } from "../types";

export type FaultMode = "before" | "after";

export class Faults {
  /** Every write, in order, as `kind:key`. */
  readonly events: string[] = [];
  private writes = 0;
  private at: number | null = null;
  private mode: FaultMode = "before";

  /** Make the nth write from now (1-based) fail, before or after it takes effect. */
  failAt(n: number, mode: FaultMode): void {
    this.at = this.writes + n;
    this.mode = mode;
  }

  clear(): void {
    this.at = null;
  }

  get writeCount(): number {
    return this.writes;
  }

  write(event: string, effect: () => void): void {
    const n = ++this.writes;
    const fail = this.at === n;
    if (fail) this.at = null;
    if (fail && this.mode === "before") throw new Error(`Injected failure before ${event}`);
    effect();
    this.events.push(event);
    if (fail) throw new Error(`Injected failure after ${event}`);
  }
}

const clone = <T>(v: T): T => structuredClone(v);

export class MemoryRecords implements RecordStore {
  readonly distributors = new Map<string, Distributor>();
  readonly offers = new Map<string, SupplierOffer>();
  readonly receipts = new Map<string, Receipt>();
  readonly lots = new Map<string, ReceivingLot>();
  readonly counts = new Map<string, ReceivingCount>();

  constructor(private readonly faults = new Faults()) {}

  async upsertDistributor(d: Distributor) {
    this.faults.write(`distributor:${d.handle}`, () => this.distributors.set(d.handle, clone(d)));
  }
  async upsertOffer(o: SupplierOffer) {
    this.faults.write(`offer:${o.handle}`, () => this.offers.set(o.handle, clone(o)));
  }
  async getOffer(handle: string) {
    return clone(this.offers.get(handle) ?? null);
  }
  async upsertReceipt(r: Receipt) {
    this.faults.write(`receipt:${r.handle}`, () => this.receipts.set(r.handle, clone(r)));
  }
  async getReceipt(handle: string) {
    return clone(this.receipts.get(handle) ?? null);
  }
  async upsertLot(l: ReceivingLot) {
    this.faults.write(`lot:${l.handle}`, () => this.lots.set(l.handle, clone(l)));
  }
  async getLot(handle: string) {
    return clone(this.lots.get(handle) ?? null);
  }
  async lotsForReceipt(receiptHandle: string) {
    return [...this.lots.values()].filter((l) => l.receiptHandle === receiptHandle).map(clone);
  }
  async upsertCount(c: ReceivingCount) {
    this.faults.write(`count:${c.handle}:${c.status}`, () => this.counts.set(c.handle, clone(c)));
  }
  async getCount(handle: string) {
    return clone(this.counts.get(handle) ?? null);
  }
  async countsForLot(lotHandle: string) {
    return [...this.counts.values()].filter((c) => c.lotHandle === lotHandle).map(clone);
  }
}

export class MemoryInventory implements InventoryStore {
  readonly onHandByItem = new Map<string, number>();
  /** Stock changes that took effect, once per key. */
  readonly applied: InventoryChange[] = [];
  private readonly byKey = new Map<string, InventoryChange>();

  constructor(private readonly faults = new Faults()) {}

  async onHand(itemId: string) {
    return this.onHandByItem.get(itemId) ?? 0;
  }

  async adjust(change: InventoryChange) {
    this.faults.write(`inventory:${change.idempotencyKey}`, () => {
      const before = this.byKey.get(change.idempotencyKey);
      if (before) {
        // Shopify answers a repeated key with the first result, and refuses a different request under the same key.
        if (JSON.stringify(before) !== JSON.stringify(change)) throw new Error(`Key reused: ${change.idempotencyKey}`);
        return;
      }
      // Compare and swap, as Shopify does on the available count (here the same as on-hand).
      const now = this.onHandByItem.get(change.itemId) ?? 0;
      if (change.changeFromQuantity !== undefined && change.changeFromQuantity !== now) {
        throw new StockChangeRefused(`The count is now ${now}, not ${change.changeFromQuantity}.`, true);
      }
      this.byKey.set(change.idempotencyKey, clone(change));
      this.applied.push(clone(change));
      this.onHandByItem.set(change.itemId, (this.onHandByItem.get(change.itemId) ?? 0) + change.delta);
    });
  }
}

export class MemoryLedger implements LedgerStore {
  readonly entries = new Map<string, LedgerEntry & { status: "pending" | "confirmed" | "cancelled" }>();

  constructor(private readonly faults = new Faults()) {}

  async writePending(entries: LedgerEntry[]) {
    for (const e of entries) {
      this.faults.write(`ledger-pending:${e.key}`, () => {
        if (!this.entries.has(e.key)) this.entries.set(e.key, { ...clone(e), status: "pending" });
      });
    }
  }
  async confirm(keys: string[]) {
    for (const key of keys) {
      this.faults.write(`ledger-confirm:${key}`, () => {
        const e = this.entries.get(key);
        if (!e) throw new Error(`No ledger entry ${key}`);
        if (e.status === "pending") e.status = "confirmed";
      });
    }
  }
  async cancel(keys: string[]) {
    for (const key of keys) {
      this.faults.write(`ledger-cancel:${key}`, () => {
        const e = this.entries.get(key);
        if (e?.status === "pending") e.status = "cancelled";
      });
    }
  }
}

/** Products as Quick add sees them. A created product starts with no stock, like Shopify's productCreate with quantity 0. */
export class MemoryProducts implements ProductStore {
  readonly items: (CatalogItem & { product: NewProduct })[] = [];
  /** Every create sent, with its tags, in order. */
  readonly created: NewProduct[] = [];
  private nextId = 9000;

  constructor(private readonly faults = new Faults()) {}

  async findByCode(code: string) {
    return this.items.filter((i) => i.barcodes.includes(code) || i.sku === code).map(clone);
  }

  async createProduct(product: NewProduct) {
    let item!: CatalogItem & { product: NewProduct };
    this.faults.write(`product:${product.barcode}`, () => {
      item = { itemId: String(this.nextId++), title: product.title, sku: product.sku, barcodes: [product.barcode], unitCost: product.cost, product: clone(product) };
      this.items.push(item);
      this.created.push(clone(product));
    });
    return clone(item);
  }

  async finishProduct() {}
}

export function memoryDeps() {
  const faults = new Faults();
  return {
    faults,
    records: new MemoryRecords(faults),
    inventory: new MemoryInventory(faults),
    ledger: new MemoryLedger(faults),
    products: new MemoryProducts(faults),
  };
}

/** Small seeded random generator for property tests, so a failure can be replayed. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
