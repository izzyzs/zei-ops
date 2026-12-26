/** In-memory ledger storage for core tests: the same contract the app's database implements. */

import type { LedgerEvent, LedgerMove, ProductLedger } from "../ledger";
import type { CostWriter, LedgerCommit, LedgerRepository } from "../ledgerBook";

const clone = <T>(v: T): T => structuredClone(v);

export class MemoryLedgerRepo implements LedgerRepository {
  readonly ledgers = new Map<string, ProductLedger>();
  readonly moves: LedgerMove[] = [];
  /** Applied events, in the order applied (L5). */
  readonly log: LedgerEvent[] = [];
  readonly recosts: { lotHandle: string; old: string | null; new: string; eventKey: string }[] = [];
  private seq = 0;
  /** Make the next commit fail before it saves anything (a lost database call). */
  failNextCommit = false;

  async hasEvent(key: string) {
    return this.log.some((e) => e.key === key);
  }
  async load(itemId: string) {
    const l = this.ledgers.get(itemId);
    return l ? clone(l) : null;
  }
  async loadAll() {
    return clone([...this.ledgers.values()]);
  }
  async movesFor(eventKey: string) {
    return clone(this.moves.filter((m) => m.eventKey === eventKey));
  }
  async movesForPrefix(prefix: string) {
    return clone(this.moves.filter((m) => m.eventKey.startsWith(prefix)));
  }
  async nextSeq() {
    return ++this.seq;
  }
  async commit(c: LedgerCommit) {
    if (this.failNextCommit) {
      this.failNextCommit = false;
      throw new Error("Injected database failure");
    }
    if (this.log.some((e) => e.key === c.event.key)) return false;
    this.log.push(clone(c.event));
    this.ledgers.set(c.ledger.itemId, clone(c.ledger));
    this.moves.push(...clone(c.moves));
    if (c.recost) {
      for (const m of this.moves) if (m.lotHandle === c.recost.lotHandle) m.unitCost = c.recost.new;
      this.recosts.push({ ...c.recost, eventKey: c.event.key });
    }
    return true;
  }
  async setCostWritten(itemId: string, cost: string) {
    const l = this.ledgers.get(itemId);
    if (l) l.costWritten = cost;
  }
}

export class MemoryCostWriter implements CostWriter {
  readonly writes: { itemId: string; cost: string }[] = [];
  async setCost(itemId: string, cost: string) {
    this.writes.push({ itemId, cost });
  }
}
