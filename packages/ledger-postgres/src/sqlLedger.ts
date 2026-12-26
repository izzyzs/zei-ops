/**
 * The cost ledger on a SQL database (Postgres in production, SQLite locally
 * and in tests): the LedgerRepository core applies events through, the sync
 * bookmark, nightly check runs, and the moves the Margins page reads. No
 * Shopify and no store config in here.
 */

import {
  fromMicros,
  LedgerConflict,
  toMicros,
  type LedgerCommit,
  type LedgerEvent,
  type LedgerMove,
  type LedgerRepository,
  type LotBalance,
  type ProductLedger,
} from "@zei-ops/core";

/** A SQL connection. Statements use `?` placeholders; the app's adapter turns them into `$1…` for Postgres. */
export interface Sql {
  all<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  /** Returns the number of rows changed. */
  run(text: string, params?: unknown[]): Promise<number>;
  /** Runs fn in one transaction: everything or nothing. */
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

type Row = Record<string, unknown>;
const num = (v: unknown) => Number(v);
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

function lotOf(r: Row): LotBalance {
  return {
    lotHandle: String(r.lot_handle),
    itemId: String(r.item_id),
    received: num(r.received),
    left: num(r.left_qty),
    unitCost: str(r.unit_cost),
    costBasis: String(r.cost_basis) as LotBalance["costBasis"],
    dateReceived: String(r.date_received),
    opening: num(r.opening) === 1,
    seq: num(r.seq),
  };
}

function moveOf(r: Row): LedgerMove {
  return {
    key: String(r.move_key),
    eventKey: String(r.event_key),
    kind: String(r.kind) as LedgerMove["kind"],
    itemId: String(r.item_id),
    lotHandle: str(r.lot_handle),
    quantity: num(r.quantity),
    unitCost: str(r.unit_cost),
    revenue: str(r.revenue),
    estimated: num(r.estimated) === 1,
    ...(r.reason !== null && r.reason !== undefined ? { reason: String(r.reason) } : {}),
    at: String(r.at),
  };
}

const MOVE_COLUMNS = "move_key, event_key, kind, item_id, lot_handle, quantity, unit_cost, revenue, estimated, reason, at";

export interface SqlLedger extends LedgerRepository {
  /** Applied events in the order applied, for a rebuild (L5). */
  eventLog(): Promise<LedgerEvent[]>;
  /** Sale, return and refund moves in a date-time range [from, to), for the Margins page. */
  salesMoves(from: string, to: string): Promise<LedgerMove[]>;
  /** Every product the ledger knows. */
  knownItems(): Promise<string[]>;
  /** Units moved to the damaged/stolen catch-all (adjust and unexplained decreases), by product, in a range. */
  losses(from: string, to: string): Promise<{ itemId: string; units: number; value: string | null; reason: string }[]>;
  /** Products holding units with no cost, for the Margins page. */
  uncosted(): Promise<{ itemId: string; units: number }[]>;
}

/** The ledger for one shop. */
export function sqlLedger(sql: Sql, shop: string): SqlLedger {
  // The version each product's ledger had when loaded, for the commit's conflict check.
  const versions = new Map<string, number>();

  return {
    async hasEvent(key) {
      return (await sql.all("SELECT 1 FROM ledger_event WHERE shop = ? AND event_key = ?", [shop, key])).length > 0;
    },

    async load(itemId) {
      const [p] = await sql.all("SELECT unlotted, cost_written, version FROM ledger_product WHERE shop = ? AND item_id = ?", [shop, itemId]);
      if (!p) {
        versions.set(itemId, 0);
        return null;
      }
      versions.set(itemId, num(p.version));
      const lots = (await sql.all("SELECT * FROM lot_balance WHERE shop = ? AND item_id = ? ORDER BY seq", [shop, itemId])).map(lotOf);
      return { itemId, lots, unlotted: num(p.unlotted), costWritten: str(p.cost_written) } satisfies ProductLedger;
    },

    // For reading only: it doesn't note versions, so a commit still loads the product first.
    async loadAll() {
      const books = new Map<string, ProductLedger>();
      for (const p of await sql.all("SELECT item_id, unlotted, cost_written FROM ledger_product WHERE shop = ? ORDER BY item_id", [shop]))
        books.set(String(p.item_id), { itemId: String(p.item_id), lots: [], unlotted: num(p.unlotted), costWritten: str(p.cost_written) });
      for (const l of await sql.all("SELECT * FROM lot_balance WHERE shop = ? ORDER BY seq", [shop])) books.get(String(l.item_id))?.lots.push(lotOf(l));
      return [...books.values()];
    },

    async movesFor(eventKey) {
      return (await sql.all(`SELECT ${MOVE_COLUMNS} FROM ledger_move WHERE shop = ? AND event_key = ? ORDER BY move_key`, [shop, eventKey])).map(moveOf);
    },

    async movesForPrefix(prefix) {
      const pattern = `${prefix.replace(/[\\%_]/g, "\\$&")}%`;
      const rows = await sql.all(
        `SELECT m.move_key, m.event_key, m.kind, m.item_id, m.lot_handle, m.quantity, m.unit_cost, m.revenue, m.estimated, m.reason, m.at
         FROM ledger_move m JOIN ledger_event e ON e.shop = m.shop AND e.event_key = m.event_key
         WHERE m.shop = ? AND m.event_key LIKE ? ESCAPE '\\' ORDER BY e.seq, m.move_key`,
        [shop, pattern],
      );
      return rows.map(moveOf);
    },

    async nextSeq() {
      const [r] = await sql.all("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM lot_balance WHERE shop = ?", [shop]);
      return num(r!.n);
    },

    async commit(c: LedgerCommit) {
      const itemId = c.ledger.itemId;
      const expected = versions.get(itemId) ?? 0;
      return sql.transaction(async (tx) => {
        const [seq] = await tx.all("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM ledger_event WHERE shop = ?", [shop]);
        const inserted = await tx.run(
          "INSERT INTO ledger_event (shop, event_key, seq, item_id, kind, payload, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (shop, event_key) DO NOTHING",
          [shop, c.event.key, num(seq!.n), itemId, c.event.kind, JSON.stringify(c.event), new Date().toISOString()],
        );
        if (inserted === 0) return false; // L3: already applied
        // The product's ledger, only if nobody changed it since it was loaded.
        if (expected === 0) {
          const created = await tx.run(
            "INSERT INTO ledger_product (shop, item_id, unlotted, cost_written, version) VALUES (?, ?, ?, ?, 1) ON CONFLICT (shop, item_id) DO NOTHING",
            [shop, itemId, c.ledger.unlotted, c.ledger.costWritten],
          );
          if (created === 0) throw new LedgerConflict(`Ledger for ${itemId} changed`);
          versions.set(itemId, 1);
        } else {
          const updated = await tx.run("UPDATE ledger_product SET unlotted = ?, version = version + 1 WHERE shop = ? AND item_id = ? AND version = ?", [
            c.ledger.unlotted,
            shop,
            itemId,
            expected,
          ]);
          if (updated === 0) throw new LedgerConflict(`Ledger for ${itemId} changed`);
          versions.set(itemId, expected + 1);
        }
        for (const l of c.ledger.lots) {
          await tx.run(
            `INSERT INTO lot_balance (shop, lot_handle, item_id, received, left_qty, unit_cost, cost_basis, date_received, opening, seq)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (shop, lot_handle) DO UPDATE SET received = excluded.received, left_qty = excluded.left_qty,
               unit_cost = excluded.unit_cost, cost_basis = excluded.cost_basis`,
            [shop, l.lotHandle, l.itemId, l.received, l.left, l.unitCost, l.costBasis, l.dateReceived, l.opening ? 1 : 0, l.seq],
          );
        }
        for (const m of c.moves) {
          await tx.run(`INSERT INTO ledger_move (shop, ${MOVE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            shop,
            m.key,
            m.eventKey,
            m.kind,
            m.itemId,
            m.lotHandle,
            m.quantity,
            m.unitCost,
            m.revenue,
            m.estimated ? 1 : 0,
            m.reason ?? null,
            m.at,
          ]);
        }
        if (c.recost) {
          // Every move that used the lot takes its new cost in one update, with a cost-change entry.
          await tx.run("UPDATE ledger_move SET unit_cost = ? WHERE shop = ? AND lot_handle = ?", [c.recost.new, shop, c.recost.lotHandle]);
          await tx.run("INSERT INTO ledger_recost (shop, event_key, lot_handle, old_cost, new_cost, at) VALUES (?, ?, ?, ?, ?, ?)", [
            shop,
            c.event.key,
            c.recost.lotHandle,
            c.recost.old,
            c.recost.new,
            c.event.at,
          ]);
        }
        return true;
      }).catch((e) => {
        // The transaction rolled back: forget the version so the retry reloads.
        versions.delete(itemId);
        throw e;
      });
    },

    async setCostWritten(itemId, cost) {
      await sql.run("UPDATE ledger_product SET cost_written = ? WHERE shop = ? AND item_id = ?", [cost, shop, itemId]);
    },

    async eventLog() {
      return (await sql.all<{ payload: string }>("SELECT payload FROM ledger_event WHERE shop = ? ORDER BY seq", [shop])).map((r) => JSON.parse(r.payload) as LedgerEvent);
    },

    async salesMoves(from, to) {
      const rows = await sql.all(
        `SELECT ${MOVE_COLUMNS} FROM ledger_move WHERE shop = ? AND kind IN ('sale', 'return', 'refund') AND at >= ? AND at < ? ORDER BY at, move_key`,
        [shop, from, to],
      );
      return rows.map(moveOf);
    },

    async knownItems() {
      return (await sql.all<{ item_id: string }>("SELECT item_id FROM ledger_product WHERE shop = ? ORDER BY item_id", [shop])).map((r) => String(r.item_id));
    },

    async losses(from, to) {
      const rows = await sql.all(
        `SELECT item_id, reason, SUM(-quantity) AS units, unit_cost FROM ledger_move
         WHERE shop = ? AND kind IN ('adjust', 'unexplained') AND quantity < 0 AND at >= ? AND at < ?
         GROUP BY item_id, reason, unit_cost ORDER BY item_id`,
        [shop, from, to],
      );
      const out = new Map<string, { itemId: string; units: number; micros: bigint | null; reason: string }>();
      for (const r of rows) {
        const key = `${r.item_id}|${r.reason}`;
        const row = out.get(key) ?? { itemId: String(r.item_id), units: 0, micros: 0n, reason: String(r.reason ?? "") };
        row.units += num(r.units);
        if (r.unit_cost === null || r.unit_cost === undefined) row.micros = null;
        else if (row.micros !== null) row.micros += BigInt(num(r.units)) * toMicros(String(r.unit_cost));
        out.set(key, row);
      }
      return [...out.values()].map((r) => ({ itemId: r.itemId, units: r.units, reason: r.reason, value: r.micros === null ? null : fromMicros(r.micros, 2) }));
    },

    async uncosted() {
      const rows = await sql.all(
        `SELECT item_id, SUM(left_qty) AS units FROM lot_balance WHERE shop = ? AND unit_cost IS NULL AND left_qty > 0 GROUP BY item_id
         UNION ALL SELECT item_id, unlotted AS units FROM ledger_product WHERE shop = ? AND unlotted > 0`,
        [shop, shop],
      );
      const by = new Map<string, number>();
      for (const r of rows) by.set(String(r.item_id), (by.get(String(r.item_id)) ?? 0) + num(r.units));
      return [...by.entries()].map(([itemId, units]) => ({ itemId, units }));
    },
  };
}

// ---------------------------------------------------------------- sync state and check runs

export interface SyncState {
  /** Orders and refunds updated at or after this time have not all been read yet. */
  bookmark: string | null;
  /** When the ledger started reading sales: nothing from before is imported. */
  startedAt: string;
}

export function sqlSync(sql: Sql, shop: string) {
  return {
    async get(source: string): Promise<SyncState | null> {
      const [r] = await sql.all("SELECT bookmark, started_at FROM sync_state WHERE shop = ? AND source = ?", [shop, source]);
      return r ? { bookmark: str(r.bookmark), startedAt: String(r.started_at) } : null;
    },
    /** Creates the state on the first run; later calls change nothing. */
    async start(source: string, at: string): Promise<SyncState> {
      await sql.run("INSERT INTO sync_state (shop, source, bookmark, started_at) VALUES (?, ?, ?, ?) ON CONFLICT (shop, source) DO NOTHING", [shop, source, at, at]);
      return (await this.get(source))!;
    },
    async setBookmark(source: string, bookmark: string): Promise<void> {
      await sql.run("UPDATE sync_state SET bookmark = ? WHERE shop = ? AND source = ?", [bookmark, shop, source]);
    },
    async startCheck(runId: string, at: string): Promise<void> {
      await sql.run(
        "INSERT INTO check_run (shop, run_id, started_at, products, mismatches, units_booked) VALUES (?, ?, ?, 0, 0, 0) ON CONFLICT (shop, run_id) DO NOTHING",
        [shop, runId, at],
      );
    },
    async finishCheck(runId: string, r: { at: string; products: number; mismatches: number; unitsBooked: number; error?: string }): Promise<void> {
      await sql.run("UPDATE check_run SET finished_at = ?, products = ?, mismatches = ?, units_booked = ?, error = ? WHERE shop = ? AND run_id = ?", [
        r.at,
        r.products,
        r.mismatches,
        r.unitsBooked,
        r.error ?? null,
        shop,
        runId,
      ]);
    },
    async lastCheck(): Promise<{ runId: string; startedAt: string; finishedAt: string | null; products: number; mismatches: number; unitsBooked: number; error: string | null } | null> {
      const [r] = await sql.all("SELECT * FROM check_run WHERE shop = ? ORDER BY started_at DESC LIMIT 1", [shop]);
      return r
        ? {
            runId: String(r.run_id),
            startedAt: String(r.started_at),
            finishedAt: str(r.finished_at),
            products: num(r.products),
            mismatches: num(r.mismatches),
            unitsBooked: num(r.units_booked),
            error: str(r.error),
          }
        : null;
    },
  };
}
