/**
 * The FIFO cost ledger (docs/architecture.md, "Cost ledger and margins";
 * build step 5a). Pure rules: what one event does to one product's lot
 * balances, and the moves it records. Storage is the app's database (a
 * LedgerRepository); Shopify stays the authority on quantities, and nothing
 * here changes Shopify inventory (L2).
 *
 * One product's ledger is its lots, oldest first (opening lots first, then by
 * date received, then by the order they were first seen), plus `unlotted`:
 * units Shopify has that no lot holds yet (stock from before the ledger
 * started, or units found with no lot to put them in). Unlotted units are
 * held with no cost of their own and are sold first, since they are the
 * oldest stock. It can go below 0 when more is sold than the ledger holds;
 * the nightly check settles that against Shopify.
 *
 * Every event has a key and is applied once (L3); the repository refuses a
 * key it has already applied. Every move records the event it came from.
 */

import { fromMicros, toMicros } from "./money";
import type { CostBasis } from "./types";

export interface LotBalance {
  lotHandle: string;
  itemId: string;
  /** Units the lot has taken in: its receive entries (L4: 0 ≤ left ≤ received). */
  received: number;
  left: number;
  /** Null only on an opening lot whose cost is pending. */
  unitCost: string | null;
  costBasis: CostBasis;
  dateReceived: string; // YYYY-MM-DD
  /** Opening lots sort before every delivery lot. */
  opening: boolean;
  /** Order the ledger first saw the lot, for lots received the same day. */
  seq: number;
}

export interface ProductLedger {
  itemId: string;
  lots: LotBalance[];
  /** Units held with no lot (see above). */
  unlotted: number;
  /** The "Cost per item" the app last wrote to Shopify, so it writes only on a change (L6). */
  costWritten: string | null;
}

export type MoveKind = "opening" | "receive" | "sale" | "return" | "refund" | "adjust" | "unexplained";

/** Units moving out of or into one lot (or the unlotted pool, lotHandle null). */
export interface LedgerMove {
  /** `${eventKey}#${n}`: unique, so the same event never moves units twice. */
  key: string;
  eventKey: string;
  kind: MoveKind;
  itemId: string;
  lotHandle: string | null;
  /** + into the ledger, − out of it. */
  quantity: number;
  /** Per unit, at the time of the move; re-costed when the lot's cost changes. Null when there is none. */
  unitCost: string | null;
  /** Sales and refunds only: the revenue this move adds (+) or takes back (−), in dollars. */
  revenue: string | null;
  /** The cost is an estimate: an estimated lot, or units with no lot of their own. */
  estimated: boolean;
  /** Adjust and unexplained moves: why. */
  reason?: string;
  at: string; // ISO date-time
}

export type LedgerEvent =
  /** A lot is opened at go-live with what is on hand (R7). */
  | { kind: "opening"; key: string; itemId: string; lotHandle: string; quantity: number; unitCost: string | null; costBasis: CostBasis; dateReceived: string; at: string }
  /** A receiving count (positive) or correction (negative), once Shopify has taken it. */
  | { kind: "receive"; key: string; itemId: string; lotHandle: string; quantity: number; unitCost: string; costBasis?: CostBasis; dateReceived: string; at: string }
  /** A shelf count at receiving or an Adjust stock change: a decrease from the oldest lot, an increase into the newest. */
  | { kind: "adjust"; key: string; itemId: string; quantity: number; reason: string; at: string }
  /**
   * Units of an order line leaving the store: units taken from the oldest
   * lot with units left (L4). Counted when fulfilled, which is when Shopify's
   * on-hand count goes down (a POS sale is fulfilled at once), so the ledger
   * and on-hand agree (L1).
   */
  | { kind: "sale"; key: string; itemId: string; quantity: number; revenue: string; at: string }
  /**
   * A refund line. Restocked units go back to the lots the sale took them
   * from (`saleKey`: the key, or key prefix, of the order line's sales); a
   * refund with no restock only takes back revenue.
   */
  | { kind: "return"; key: string; itemId: string; quantity: number; revenue: string; saleKey: string; restock: boolean; at: string }
  /** The nightly check: on-hand differs from the ledger by this many units. */
  | { kind: "unexplained"; key: string; itemId: string; quantity: number; at: string }
  /** A lot's unit cost changed (Close, a cost fix, a first-delivery cost): the lot and every move that used it. */
  | { kind: "recost"; key: string; itemId: string; lotHandle: string; unitCost: string; costBasis?: CostBasis; at: string };

export interface ApplyContext {
  /** For a return: the moves its sale made (the repository looks them up by `saleKey`). */
  saleMoves?: LedgerMove[];
  /** For a new lot: the sequence number to give it. */
  nextSeq?: number;
}

export interface ApplyResult {
  ledger: ProductLedger;
  moves: LedgerMove[];
  /** A recost: the lot whose moves the repository re-costs, and the old and new cost. */
  recost?: { lotHandle: string; old: string | null; new: string };
}

export class LedgerError extends Error {
  override name = "LedgerError";
}

export function emptyLedger(itemId: string): ProductLedger {
  return { itemId, lots: [], unlotted: 0, costWritten: null };
}

/** Oldest first: opening lots, then by date received, then by the order first seen. */
export function fifoOrder(lots: LotBalance[]): LotBalance[] {
  return [...lots].sort((a, b) => Number(b.opening) - Number(a.opening) || a.dateReceived.localeCompare(b.dateReceived) || a.seq - b.seq);
}

const estimatedBasis = (b: CostBasis) => b === "offer" || b === "first_delivery" || b === "pending";

/** Revenue split over moves by units, in cents, with the remainder on the last one so they add up exactly. */
function splitRevenue(total: string, parts: number[]): string[] {
  const units = parts.reduce((s, p) => s + Math.abs(p), 0);
  if (!units) return parts.map(() => "0.00");
  const cents = toMicros(total) / 10_000n;
  let used = 0n;
  return parts.map((p, i) => {
    const share = i === parts.length - 1 ? cents - used : (cents * BigInt(Math.abs(p))) / BigInt(units);
    used += share;
    return fromMicros(share * 10_000n, 2);
  });
}

interface Taken {
  lotHandle: string | null;
  quantity: number; // positive: units taken
  unitCost: string | null;
  estimated: boolean;
}

/**
 * Takes units out FIFO: unlotted units first (the oldest stock, costed at
 * the oldest lot's cost as an estimate), then lots oldest first, then the
 * unlotted pool goes below 0. Mutates the ledger passed in.
 */
function take(ledger: ProductLedger, quantity: number): Taken[] {
  const out: Taken[] = [];
  let rest = quantity;
  const ordered = fifoOrder(ledger.lots);
  const oldestCost = ordered.find((l) => l.unitCost !== null)?.unitCost ?? null;
  if (ledger.unlotted > 0 && rest > 0) {
    const n = Math.min(ledger.unlotted, rest);
    ledger.unlotted -= n;
    rest -= n;
    out.push({ lotHandle: null, quantity: n, unitCost: oldestCost, estimated: true });
  }
  for (const lot of ordered) {
    if (rest <= 0) break;
    if (lot.left <= 0) continue;
    const n = Math.min(lot.left, rest);
    lot.left -= n;
    rest -= n;
    out.push({ lotHandle: lot.lotHandle, quantity: n, unitCost: lot.unitCost, estimated: lot.unitCost === null || estimatedBasis(lot.costBasis) });
  }
  if (rest > 0) {
    ledger.unlotted -= rest;
    out.push({ lotHandle: null, quantity: rest, unitCost: oldestCost, estimated: true });
  }
  return out;
}

/**
 * Puts units back in: first settles a negative unlotted pool, then refills
 * lots newest first up to what each received (L4), then the rest is held
 * unlotted. Mutates the ledger passed in.
 */
function put(ledger: ProductLedger, quantity: number): Taken[] {
  const out: Taken[] = [];
  let rest = quantity;
  const newestCost = [...fifoOrder(ledger.lots)].reverse().find((l) => l.unitCost !== null)?.unitCost ?? null;
  if (ledger.unlotted < 0 && rest > 0) {
    const n = Math.min(-ledger.unlotted, rest);
    ledger.unlotted += n;
    rest -= n;
    out.push({ lotHandle: null, quantity: n, unitCost: newestCost, estimated: true });
  }
  for (const lot of [...fifoOrder(ledger.lots)].reverse()) {
    if (rest <= 0) break;
    const room = lot.received - lot.left;
    if (room <= 0) continue;
    const n = Math.min(room, rest);
    lot.left += n;
    rest -= n;
    out.push({ lotHandle: lot.lotHandle, quantity: n, unitCost: lot.unitCost, estimated: lot.unitCost === null || estimatedBasis(lot.costBasis) });
  }
  if (rest > 0) {
    ledger.unlotted += rest;
    out.push({ lotHandle: null, quantity: rest, unitCost: newestCost, estimated: true });
  }
  return out;
}

const cloneLedger = (l: ProductLedger): ProductLedger => ({ ...l, lots: l.lots.map((x) => ({ ...x })) });

function checkMoney(value: string, what: string): string {
  if (!/^-?\d+\.\d{2}$/.test(value)) throw new LedgerError(`${what} must look like 12.50: ${value}`);
  return value;
}

/**
 * What one event does to one product's ledger. Pure: returns the new ledger
 * and the moves to save; the repository applies each key once (L3).
 */
export function applyEvent(before: ProductLedger, event: LedgerEvent, ctx: ApplyContext = {}): ApplyResult {
  if (event.itemId !== before.itemId) throw new LedgerError(`Event ${event.key} is for item ${event.itemId}, not ${before.itemId}`);
  if (!Number.isInteger((event as { quantity?: number }).quantity ?? 0)) throw new LedgerError(`Event ${event.key} has a fractional quantity.`);
  const ledger = cloneLedger(before);
  const base = { eventKey: event.key, itemId: event.itemId, at: event.at };
  const toMoves = (kind: MoveKind, taken: Taken[], sign: 1 | -1, extra: Partial<LedgerMove> = {}, revenue?: string[]): LedgerMove[] =>
    taken.map((t, i) => ({
      ...base,
      key: `${event.key}#${i}`,
      kind,
      lotHandle: t.lotHandle,
      quantity: sign * t.quantity,
      unitCost: t.unitCost,
      revenue: revenue ? revenue[i]! : null,
      estimated: t.estimated,
      ...extra,
    }));

  switch (event.kind) {
    case "opening":
    case "receive": {
      if (event.unitCost !== null) checkMoney(event.unitCost, "Unit cost");
      let lot = ledger.lots.find((l) => l.lotHandle === event.lotHandle);
      if (!lot) {
        if (event.quantity < 0) throw new LedgerError(`A correction for lot ${event.lotHandle}, which the ledger hasn't seen.`);
        lot = {
          lotHandle: event.lotHandle,
          itemId: event.itemId,
          received: 0,
          left: 0,
          unitCost: event.unitCost,
          costBasis: event.kind === "opening" ? event.costBasis : (event.costBasis ?? "invoice"),
          dateReceived: event.dateReceived,
          opening: event.kind === "opening",
          seq: ctx.nextSeq ?? ledger.lots.length + 1,
        };
        ledger.lots.push(lot);
      }
      const kind: MoveKind = event.kind;
      const estimated = lot.unitCost === null || estimatedBasis(lot.costBasis);
      if (event.quantity >= 0) {
        lot.received += event.quantity;
        lot.left += event.quantity;
        return { ledger, moves: [{ ...base, key: `${event.key}#0`, kind, lotHandle: lot.lotHandle, quantity: event.quantity, unitCost: lot.unitCost, revenue: null, estimated }] };
      }
      // A correction takes back units that were never there. Those still in the lot come out of it;
      // any already sold were really other units, so the rest comes out FIFO (L4 keeps 0 ≤ left ≤ received).
      const back = -event.quantity;
      if (back > lot.received) throw new LedgerError(`Correction ${event.key} takes back more than lot ${lot.lotHandle} received.`);
      lot.received -= back;
      const fromLot = Math.min(lot.left, back);
      lot.left -= fromLot;
      const moves: LedgerMove[] = [];
      if (fromLot) moves.push({ ...base, key: `${event.key}#0`, kind, lotHandle: lot.lotHandle, quantity: -fromLot, unitCost: lot.unitCost, revenue: null, estimated, reason: "correction" });
      if (lot.left > lot.received) {
        // Can't happen given the above, but L4 is checked here rather than trusted.
        throw new LedgerError(`Lot ${lot.lotHandle} would hold more than it received.`);
      }
      const rest = back - fromLot;
      if (rest) {
        const taken = take(ledger, rest);
        moves.push(...taken.map((t, i) => ({ ...base, key: `${event.key}#${i + 1}`, kind, lotHandle: t.lotHandle, quantity: -t.quantity, unitCost: t.unitCost, revenue: null, estimated: t.estimated, reason: "correction" })));
      }
      return { ledger, moves };
    }
    case "adjust":
    case "unexplained": {
      if (event.quantity === 0) return { ledger, moves: [] };
      const reason = event.kind === "adjust" ? event.reason : event.quantity < 0 ? "unexplained decrease" : "unexplained increase";
      const taken = event.quantity < 0 ? take(ledger, -event.quantity) : put(ledger, event.quantity);
      return { ledger, moves: toMoves(event.kind, taken, event.quantity < 0 ? -1 : 1, { reason }) };
    }
    case "sale": {
      checkMoney(event.revenue, "Revenue");
      if (event.quantity <= 0) throw new LedgerError(`Sale ${event.key} has no units.`);
      const taken = take(ledger, event.quantity);
      return { ledger, moves: toMoves("sale", taken, -1, {}, splitRevenue(event.revenue, taken.map((t) => t.quantity))) };
    }
    case "return": {
      checkMoney(event.revenue, "Refund");
      const back = event.revenue.startsWith("-") ? event.revenue.slice(1) : event.revenue;
      if (!event.restock || event.quantity <= 0) {
        return {
          ledger,
          moves: [{ ...base, key: `${event.key}#0`, kind: "refund", lotHandle: null, quantity: 0, unitCost: null, revenue: fromMicros(-toMicros(back), 2), estimated: false }],
        };
      }
      // Back to the lots the sale took them from, the last taken first; anything beyond that goes back in as found units.
      const taken: Taken[] = [];
      let rest = event.quantity;
      for (const m of [...(ctx.saleMoves ?? [])].reverse()) {
        if (rest <= 0) break;
        if (m.kind !== "sale" || m.quantity >= 0) continue;
        const n = Math.min(-m.quantity, rest);
        const lot = m.lotHandle ? ledger.lots.find((l) => l.lotHandle === m.lotHandle) : undefined;
        if (m.lotHandle && !lot) continue;
        if (lot) {
          const room = lot.received - lot.left;
          const k = Math.min(room, n);
          if (k <= 0) continue;
          lot.left += k;
          rest -= k;
          taken.push({ lotHandle: lot.lotHandle, quantity: k, unitCost: lot.unitCost, estimated: m.estimated });
        } else {
          ledger.unlotted += n;
          rest -= n;
          taken.push({ lotHandle: null, quantity: n, unitCost: m.unitCost, estimated: true });
        }
      }
      if (rest > 0) taken.push(...put(ledger, rest));
      const revenue = splitRevenue(fromMicros(-toMicros(back), 2), taken.map((t) => t.quantity));
      return { ledger, moves: toMoves("return", taken, 1, {}, revenue) };
    }
    case "recost": {
      checkMoney(event.unitCost, "Unit cost");
      const lot = ledger.lots.find((l) => l.lotHandle === event.lotHandle);
      if (!lot) throw new LedgerError(`No lot ${event.lotHandle} in the ledger to re-cost.`);
      const old = lot.unitCost;
      if (old !== null && toMicros(old) === toMicros(event.unitCost) && (!event.costBasis || event.costBasis === lot.costBasis)) return { ledger, moves: [] };
      lot.unitCost = event.unitCost;
      if (event.costBasis) lot.costBasis = event.costBasis;
      return { ledger, moves: [], recost: { lotHandle: lot.lotHandle, old, new: event.unitCost } };
    }
  }
}

/** Units the ledger holds for the product: every lot's left plus the unlotted pool (L1 compares this with Shopify). */
export function ledgerUnits(ledger: ProductLedger): number {
  return ledger.lots.reduce((s, l) => s + l.left, 0) + ledger.unlotted;
}

/**
 * L6: the "Cost per item" Shopify should have, the unit cost of the oldest
 * lot with units left, and whether the app must write it (only when it
 * differs from what it last wrote). Null when no lot has units and a cost.
 */
export function costPerItem(ledger: ProductLedger): { cost: string | null; write: boolean } {
  const lot = fifoOrder(ledger.lots).find((l) => l.left > 0 && l.unitCost !== null);
  const cost = lot?.unitCost ?? null;
  if (cost === null) return { cost, write: false };
  const write = ledger.costWritten === null || toMicros(ledger.costWritten) !== toMicros(cost);
  return { cost, write };
}

/**
 * The nightly check for one product (L1): Shopify's on-hand count (less what
 * open orders have committed, which the ledger has already taken as sold)
 * against the ledger. Returns the unexplained event that settles it, or null.
 */
export function checkEvent(ledger: ProductLedger, shopifyUnits: number, key: string, at: string): Extract<LedgerEvent, { kind: "unexplained" }> | null {
  const diff = shopifyUnits - ledgerUnits(ledger);
  return diff === 0 ? null : { kind: "unexplained", key, itemId: ledger.itemId, quantity: diff, at };
}

/** A move with its cost re-set, for a recost (the repository does the same in one database update). */
export function recostMoves(moves: LedgerMove[], lotHandle: string, unitCost: string): LedgerMove[] {
  return moves.map((m) => (m.lotHandle === lotHandle ? { ...m, unitCost } : m));
}

// ---------------------------------------------------------------- margins

export interface MarginLine {
  itemId: string;
  unitsSold: number;
  revenue: string;
  /** FIFO cost of the units sold, less units returned. */
  cost: string;
  margin: string;
  /** Some of the cost is an estimate or missing. */
  estimated: boolean;
  /** Units sold with no cost at all. */
  uncostedUnits: number;
}

/** Margins from sale, return and refund moves (the Margins page). */
export function margins(moves: LedgerMove[]): { lines: MarginLine[]; total: Omit<MarginLine, "itemId"> } {
  const by = new Map<string, { units: number; revenue: bigint; cost: bigint; estimated: boolean; uncosted: number }>();
  for (const m of moves) {
    if (m.kind !== "sale" && m.kind !== "return" && m.kind !== "refund") continue;
    const row = by.get(m.itemId) ?? { units: 0, revenue: 0n, cost: 0n, estimated: false, uncosted: 0 };
    row.revenue += m.revenue ? toMicros(m.revenue) : 0n;
    if (m.kind !== "refund") {
      row.units += -m.quantity;
      if (m.unitCost === null) row.uncosted += -m.quantity;
      else row.cost += BigInt(-m.quantity) * toMicros(m.unitCost);
      if (m.estimated || m.unitCost === null) row.estimated = true;
    }
    by.set(m.itemId, row);
  }
  const lines = [...by.entries()]
    .map(([itemId, r]) => ({
      itemId,
      unitsSold: r.units,
      revenue: fromMicros(r.revenue, 2),
      cost: fromMicros(r.cost, 2),
      margin: fromMicros(r.revenue - r.cost, 2),
      estimated: r.estimated,
      uncostedUnits: r.uncosted,
    }))
    .sort((a, b) => toMicros(b.revenue) > toMicros(a.revenue) ? 1 : toMicros(b.revenue) < toMicros(a.revenue) ? -1 : a.itemId.localeCompare(b.itemId));
  const sum = (f: (l: MarginLine) => string) => fromMicros(lines.reduce((s, l) => s + toMicros(f(l)), 0n), 2);
  return {
    lines,
    total: {
      unitsSold: lines.reduce((s, l) => s + l.unitsSold, 0),
      revenue: sum((l) => l.revenue),
      cost: sum((l) => l.cost),
      margin: sum((l) => l.margin),
      estimated: lines.some((l) => l.estimated),
      uncostedUnits: lines.reduce((s, l) => s + l.uncostedUnits, 0),
    },
  };
}
