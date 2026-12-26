/**
 * Applying ledger events through storage (build step 5a). The repository
 * keeps each product's ledger, its moves and the log of applied events, and
 * refuses an event key it has already applied, so an order line, refund line
 * or adjustment arriving twice (webhook, pull, retry) is applied once (L3).
 * Events are logged in the order they were applied, so the ledger can be
 * rebuilt from the log and come out the same (L5).
 */

import { applyEvent, costPerItem, emptyLedger, type LedgerEvent, type LedgerMove, type ProductLedger } from "./ledger";
import type { AdjustReason, LedgerEntry } from "./ports";

export interface LedgerCommit {
  event: LedgerEvent;
  ledger: ProductLedger;
  moves: LedgerMove[];
  recost?: { lotHandle: string; old: string | null; new: string };
}

/** Storage for the ledger. The app implements it on its database. */
export interface LedgerRepository {
  hasEvent(key: string): Promise<boolean>;
  load(itemId: string): Promise<ProductLedger | null>;
  /** Every product's ledger, in one read. */
  loadAll(): Promise<ProductLedger[]>;
  /** The moves an event made. */
  movesFor(eventKey: string): Promise<LedgerMove[]>;
  /**
   * The moves of every event whose key starts with this prefix, in the order
   * applied. A return needs its order line's sales, one per fulfillment.
   */
  movesForPrefix(prefix: string): Promise<LedgerMove[]>;
  /** The next lot sequence number. */
  nextSeq(): Promise<number>;
  /**
   * Saves the event in the log, the product's ledger and the new moves, and
   * re-costs the lot's moves for a recost, all at once. Returns false, and
   * saves nothing, when the event key is already in the log (L3). Throws
   * LedgerConflict, saving nothing, when the product's ledger changed since
   * it was loaded.
   */
  commit(c: LedgerCommit): Promise<boolean>;
  setCostWritten(itemId: string, cost: string): Promise<void>;
}

/** Writes Shopify's "Cost per item" (the adapter). The ledger's only write to Shopify. */
export interface CostWriter {
  setCost(itemId: string, cost: string): Promise<void>;
}

export type RecordResult = { applied: boolean; ledger: ProductLedger; moves: LedgerMove[] };

/**
 * Thrown by a repository's commit when the product's ledger changed since it
 * was loaded (another event for the same product got there first). The event
 * is then applied again to the new ledger.
 */
export class LedgerConflict extends Error {
  override name = "LedgerConflict";
}

/** Applies one event once (L3). */
export async function recordEvent(repo: LedgerRepository, event: LedgerEvent): Promise<RecordResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await recordOnce(repo, event);
    } catch (e) {
      if (!(e instanceof LedgerConflict) || attempt >= 5) throw e;
    }
  }
}

async function recordOnce(repo: LedgerRepository, event: LedgerEvent): Promise<RecordResult> {
  const before = (await repo.load(event.itemId)) ?? emptyLedger(event.itemId);
  if (await repo.hasEvent(event.key)) return { applied: false, ledger: before, moves: [] };
  const saleMoves = event.kind === "return" ? await repo.movesForPrefix(event.saleKey) : undefined;
  const needsLot = (event.kind === "receive" || event.kind === "opening") && !before.lots.some((l) => l.lotHandle === event.lotHandle);
  const result = applyEvent(before, event, { saleMoves, nextSeq: needsLot ? await repo.nextSeq() : undefined });
  const applied = await repo.commit({ event, ...result });
  if (!applied) return { applied: false, ledger: (await repo.load(event.itemId)) ?? before, moves: [] };
  return { applied: true, ledger: result.ledger, moves: result.moves };
}

/**
 * L6: writes Shopify's "Cost per item" when the oldest lot with units left
 * has a different cost from the one last written. Safe to repeat.
 */
export async function syncCostPerItem(repo: LedgerRepository, writer: CostWriter, itemId: string): Promise<string | null> {
  const ledger = await repo.load(itemId);
  if (!ledger) return null;
  const { cost, write } = costPerItem(ledger);
  if (!write || cost === null) return null;
  await writer.setCost(itemId, cost);
  await repo.setCostWritten(itemId, cost);
  return cost;
}

/**
 * The event a confirmed Receive stock or Adjust stock change stands for
 * (L2: written pending before Shopify, applied once Shopify took it). A
 * count or correction (key `rc-…`) goes into its lot; a shelf count
 * (`count-…`) or an Adjust stock change (`adj-…`) is an adjustment.
 */
export function eventForEntry(entry: LedgerEntry, at: string): LedgerEvent {
  if (entry.key.startsWith("rc-")) {
    if (!entry.unitCost || !entry.dateReceived) throw new Error(`Ledger entry ${entry.key} has no lot cost or date.`);
    return {
      kind: "receive",
      key: entry.key,
      itemId: entry.itemId,
      lotHandle: entry.lotHandle,
      quantity: entry.delta,
      unitCost: entry.unitCost,
      dateReceived: entry.dateReceived,
      at,
    };
  }
  const reasons: Record<AdjustReason, string> = { received: "received", correction: "recount", shrinkage: "lost or stolen", damaged: "damaged" };
  const reason = entry.key.startsWith("count-") ? `shelf count (${reasons[entry.reason]})` : reasons[entry.reason];
  return { kind: "adjust", key: entry.key, itemId: entry.itemId, quantity: entry.delta, reason, at };
}
