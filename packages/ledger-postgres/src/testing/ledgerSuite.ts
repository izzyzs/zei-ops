import { describe, expect, it } from "vitest";
import { ledgerUnits, margins, recordEvent, syncCostPerItem, type LedgerEvent } from "@zei-ops/core";
import { MemoryCostWriter, MemoryLedgerRepo } from "../../../core/src/testing/ledgerMemory";
import { seeded } from "../../../core/src/testing/memory";
import { sqlLedger, sqlSync, type Sql } from "../sqlLedger";

/**
 * A copy of the SQL ledger tests in ../sqlLedger.test.ts (which run on
 * SQLite), for any database: CI runs it on Postgres through Prisma, so the
 * SQL the hosted app runs is tested on the database it runs on. Keep the two
 * in step; the invariant tests themselves stay in sqlLedger.test.ts.
 */

const SHOP = "acme-dev.myshopify.com";
const at = "2026-12-17T10:00:00Z";
const receive = (key: string, item: string, lot: string, quantity: number, unitCost: string, date = "2026-12-01"): LedgerEvent => ({
  kind: "receive",
  key,
  itemId: item,
  lotHandle: lot,
  quantity,
  unitCost,
  dateReceived: date,
  at,
});
const sale = (key: string, item: string, quantity: number, revenue: string, when = at): LedgerEvent => ({ kind: "sale", key, itemId: item, quantity, revenue, at: when });

function randomEvents(seed: number): LedgerEvent[] {
  const rand = seeded(seed);
  const out: LedgerEvent[] = [];
  for (let i = 0; i < 40; i++) {
    const item = String(1000 + Math.floor(rand() * 3));
    const r = rand();
    if (r < 0.35) out.push(receive(`rc-${i}`, item, `lot-${item}-${i % 4}`, 1 + Math.floor(rand() * 8), (1 + rand() * 5).toFixed(2), `2026-12-0${1 + (i % 9)}`));
    else if (r < 0.7) out.push(sale(`sale-${i}-1`, item, 1 + Math.floor(rand() * 4), "10.00"));
    else if (r < 0.8) {
      const s = out.filter((e) => e.kind === "sale" && e.itemId === item).at(-1);
      if (s) out.push({ kind: "return", key: `ret-${i}`, itemId: item, quantity: 1, revenue: "2.50", saleKey: s.key.replace(/1$/, ""), restock: rand() < 0.7, at });
    } else if (r < 0.88) {
      const lot = out.find((e) => e.kind === "receive" && e.itemId === item) as Extract<LedgerEvent, { kind: "receive" }> | undefined;
      if (lot) out.push({ kind: "recost", key: `recost-${i}`, itemId: item, lotHandle: lot.lotHandle, unitCost: (1 + rand() * 5).toFixed(2), at });
    } else out.push({ kind: "unexplained", key: `check-${i}-${item}`, itemId: item, quantity: Math.floor(rand() * 5) - 2, at });
  }
  return out;
}

export function ledgerSuite(label: string, fresh: () => Promise<Sql>): void {
  describe(`the ledger on ${label} gives the same results as core's in-memory ledger`, () => {
    it("over random events, fed twice, balances and moves match (L3), and a rebuild from the log matches (L5) (property)", async () => {
      for (let seed = 1; seed <= 15; seed++) {
        const events = randomEvents(seed);
        const sql = await fresh();
        const db = sqlLedger(sql, SHOP);
        const mem = new MemoryLedgerRepo();
        for (const e of events) {
          await recordEvent(db, e);
          await recordEvent(db, e); // a webhook then a pull
          await recordEvent(mem, e);
        }
        for (const item of await db.knownItems()) {
          expect(await db.load(item), `seed ${seed} item ${item}`).toEqual(await mem.load(item));
        }
        const all = (await db.salesMoves("0000", "9999")).map((m) => m.key).sort();
        expect(all).toEqual(mem.moves.filter((m) => ["sale", "return", "refund"].includes(m.kind)).map((m) => m.key).sort());

        // L5: replay the log into a fresh database.
        const rebuilt = sqlLedger(await fresh(), SHOP);
        for (const e of await db.eventLog()) await recordEvent(rebuilt, e);
        for (const item of await db.knownItems()) expect(await rebuilt.load(item)).toEqual(await db.load(item));
        expect(margins(await rebuilt.salesMoves("0000", "9999"))).toEqual(margins(await db.salesMoves("0000", "9999")));
      }
    }, 120_000);

    it("two writers on the same product: the second gets a conflict, reloads and applies its event once", async () => {
      const sql = await fresh();
      const a = sqlLedger(sql, SHOP);
      const b = sqlLedger(sql, SHOP);
      await recordEvent(a, receive("rc-1", "1001", "lot-1", 10, "2.00"));
      // b loads, then a changes the product before b commits.
      await b.load("1001");
      await recordEvent(a, sale("sale-1-1", "1001", 3, "12.00"));
      await recordEvent(b, sale("sale-2-1", "1001", 2, "8.00"));
      const l = (await a.load("1001"))!;
      expect(l.lots[0]!.left).toBe(5);
      expect(ledgerUnits(l)).toBe(5);
    });

    it("a recost updates every move of the lot in one statement and records the cost change", async () => {
      const sql = await fresh();
      const db = sqlLedger(sql, SHOP);
      await recordEvent(db, receive("rc-1", "1001", "lot-1", 10, "2.00"));
      await recordEvent(db, sale("sale-1-1", "1001", 3, "12.00"));
      await recordEvent(db, { kind: "recost", key: "recost-1", itemId: "1001", lotHandle: "lot-1", unitCost: "2.40", at });
      expect((await db.salesMoves("0000", "9999")).map((m) => m.unitCost)).toEqual(["2.40"]);
      expect(await sql.all("SELECT lot_handle, old_cost, new_cost FROM ledger_recost")).toEqual([{ lot_handle: "lot-1", old_cost: "2.00", new_cost: "2.40" }]);
    });

    it("shops never see each other's ledger", async () => {
      const sql = await fresh();
      await recordEvent(sqlLedger(sql, SHOP), receive("rc-1", "1001", "lot-1", 10, "2.00"));
      const other = sqlLedger(sql, "other-dev.myshopify.com");
      expect(await other.load("1001")).toBeNull();
      expect(await other.hasEvent("rc-1")).toBe(false);
    });

    it("Cost per item is written only when it changes (L6), and remembered in the database", async () => {
      const db = sqlLedger(await fresh(), SHOP);
      const writer = new MemoryCostWriter();
      await recordEvent(db, receive("rc-1", "1001", "lot-1", 1, "2.00"));
      await syncCostPerItem(db, writer, "1001");
      await syncCostPerItem(db, writer, "1001");
      expect(writer.writes).toEqual([{ itemId: "1001", cost: "2.00" }]);
    });

    it("losses and units with no cost for the Margins page", async () => {
      const db = sqlLedger(await fresh(), SHOP);
      await recordEvent(db, receive("rc-1", "1001", "lot-1", 5, "2.00"));
      await recordEvent(db, { kind: "adjust", key: "adj-1", itemId: "1001", quantity: -2, reason: "damaged", at });
      await recordEvent(db, { kind: "unexplained", key: "check-1-1002", itemId: "1002", quantity: 3, at });
      expect(await db.losses("0000", "9999")).toEqual([{ itemId: "1001", units: 2, reason: "damaged", value: "4.00" }]);
      expect(await db.uncosted()).toEqual([{ itemId: "1002", units: 3 }]);
    });
  });

  describe(`sync state and check runs on ${label}`, () => {
    it("the bookmark starts once, moves forward, and check runs are kept", async () => {
      const sync = sqlSync(await fresh(), SHOP);
      const s = await sync.start("orders", "2026-12-17T00:00:00Z");
      expect(s).toEqual({ bookmark: "2026-12-17T00:00:00Z", startedAt: "2026-12-17T00:00:00Z" });
      await sync.start("orders", "2026-12-18T00:00:00Z");
      await sync.setBookmark("orders", "2026-12-17T05:00:00Z");
      expect(await sync.get("orders")).toEqual({ bookmark: "2026-12-17T05:00:00Z", startedAt: "2026-12-17T00:00:00Z" });
      await sync.startCheck("r1", "2026-12-17T23:00:00Z");
      await sync.finishCheck("r1", { at: "2026-12-17T23:01:00Z", products: 10, mismatches: 1, unitsBooked: 2 });
      expect(await sync.lastCheck()).toMatchObject({ runId: "r1", products: 10, mismatches: 1, unitsBooked: 2, error: null });
    });
  });
}
