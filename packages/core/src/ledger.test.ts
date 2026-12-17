import { describe, expect, it } from "vitest";
import { applyEvent, checkEvent, costPerItem, emptyLedger, ledgerUnits, margins, type LedgerEvent, type ProductLedger } from "./ledger";
import { eventForEntry, recordEvent, syncCostPerItem } from "./ledgerBook";
import { toMicros } from "./money";
import { MemoryCostWriter, MemoryLedgerRepo } from "./testing/ledgerMemory";
import { seeded } from "./testing/memory";

const ITEM = "1001";
const at = "2026-12-17T10:00:00Z";
const receive = (key: string, lot: string, quantity: number, unitCost: string, date = "2026-12-01"): LedgerEvent => ({
  kind: "receive",
  key,
  itemId: ITEM,
  lotHandle: lot,
  quantity,
  unitCost,
  dateReceived: date,
  at,
});
const sale = (key: string, quantity: number, revenue: string): LedgerEvent => ({ kind: "sale", key, itemId: ITEM, quantity, revenue, at });

async function run(events: LedgerEvent[], repo = new MemoryLedgerRepo()) {
  for (const e of events) await recordEvent(repo, e);
  return repo;
}

/** L4 on one ledger. */
function expectL4(l: ProductLedger) {
  for (const lot of l.lots) {
    expect(lot.left, lot.lotHandle).toBeGreaterThanOrEqual(0);
    expect(lot.left, lot.lotHandle).toBeLessThanOrEqual(lot.received);
  }
}

describe("L4: sales take from the oldest lot with units left, one move per lot", () => {
  it("a sale spanning two lots gets one move per lot, oldest first, with revenue split by units", async () => {
    const repo = await run([receive("rc-a", "lot-a", 3, "2.00", "2026-12-01"), receive("rc-b", "lot-b", 5, "3.00", "2026-12-05"), sale("sale-1", 4, "20.00")]);
    const moves = await repo.movesFor("sale-1");
    expect(moves.map((m) => [m.lotHandle, m.quantity, m.unitCost, m.revenue])).toEqual([
      ["lot-a", -3, "2.00", "15.00"],
      ["lot-b", -1, "3.00", "5.00"],
    ]);
    const l = (await repo.load(ITEM))!;
    expect(l.lots.map((x) => [x.lotHandle, x.left])).toEqual([
      ["lot-a", 0],
      ["lot-b", 4],
    ]);
  });

  it("opening lots go first, then by date received, then by the order first seen", async () => {
    const repo = await run([
      receive("rc-late", "lot-late", 2, "5.00", "2026-12-10"),
      receive("rc-early", "lot-early", 2, "4.00", "2026-12-02"),
      { kind: "opening", key: "open-1001", itemId: ITEM, lotHandle: "opening-1001", quantity: 1, unitCost: "1.00", costBasis: "shopify_cost", dateReceived: "2026-12-15", at },
      sale("sale-1", 4, "40.00"),
    ]);
    expect((await repo.movesFor("sale-1")).map((m) => m.lotHandle)).toEqual(["opening-1001", "lot-early", "lot-late"]);
  });

  it("over random sequences every lot keeps 0 ≤ left ≤ received, and the units add up (property)", async () => {
    for (let seed = 1; seed <= 80; seed++) {
      const rand = seeded(seed);
      const repo = new MemoryLedgerRepo();
      let units = 0;
      const sales: string[] = [];
      const counts: { key: string; lot: string; q: number }[] = [];
      for (let step = 0; step < 40; step++) {
        const r = rand();
        const key = `e${seed}-${step}`;
        let e: LedgerEvent;
        if (r < 0.3) {
          const lot = `lot-${Math.floor(rand() * 4)}`;
          const q = 1 + Math.floor(rand() * 10);
          e = receive(`rc-${key}`, lot, q, (1 + rand() * 9).toFixed(2), `2026-12-0${1 + Math.floor(rand() * 9)}`);
          counts.push({ key: `rc-${key}`, lot, q });
          units += q;
        } else if (r < 0.35 && counts.length) {
          const c = counts[Math.floor(rand() * counts.length)]!;
          const l = (await repo.load(ITEM))!.lots.find((x) => x.lotHandle === c.lot)!;
          const q = -Math.min(l.received, 1 + Math.floor(rand() * c.q));
          if (q === 0) continue;
          e = receive(`rc-fix-${key}`, c.lot, q, l.unitCost!, l.dateReceived);
          units += q;
        } else if (r < 0.7) {
          const q = 1 + Math.floor(rand() * 6);
          e = sale(`sale-${key}`, q, (q * 4).toFixed(2));
          sales.push(`sale-${key}`);
          units -= q;
        } else if (r < 0.82 && sales.length) {
          const s = sales[Math.floor(rand() * sales.length)]!;
          const sold = -(await repo.movesFor(s)).reduce((a, m) => a + m.quantity, 0);
          const q = 1 + Math.floor(rand() * Math.max(1, sold));
          e = { kind: "return", key: `ret-${key}`, itemId: ITEM, quantity: q, revenue: "1.00", saleKey: s, restock: true, at };
          units += q;
        } else {
          const q = Math.floor(rand() * 7) - 3;
          e = { kind: "adjust", key: `adj-${key}`, itemId: ITEM, quantity: q, reason: "damaged", at };
          units += q;
        }
        await recordEvent(repo, e);
        const l = (await repo.load(ITEM))!;
        expectL4(l);
        expect(ledgerUnits(l), `seed ${seed} step ${step}`).toBe(units);
      }
    }
  });
});

describe("L3: each order line, refund line and adjustment is applied once", () => {
  it("the same events fed 1, 2 and 5 times give the same ledger and moves", async () => {
    const events: LedgerEvent[] = [
      receive("rc-a", "lot-a", 5, "2.00"),
      sale("sale-9-1", 3, "12.00"),
      { kind: "return", key: "ret-4-1", itemId: ITEM, quantity: 1, revenue: "4.00", saleKey: "sale-9-1", restock: true, at },
      { kind: "adjust", key: "adj-x", itemId: ITEM, quantity: -1, reason: "damaged", at },
    ];
    const once = await run(events);
    for (const times of [2, 5]) {
      const repo = new MemoryLedgerRepo();
      for (let t = 0; t < times; t++) for (const e of events) await recordEvent(repo, e);
      expect(repo.ledgers).toEqual(once.ledgers);
      expect(repo.moves).toEqual(once.moves);
    }
  });

  it("a commit that fails saves nothing, and the retry applies the event once", async () => {
    const repo = await run([receive("rc-a", "lot-a", 5, "2.00")]);
    repo.failNextCommit = true;
    await expect(recordEvent(repo, sale("sale-1", 2, "8.00"))).rejects.toThrow(/Injected/);
    await recordEvent(repo, sale("sale-1", 2, "8.00"));
    await recordEvent(repo, sale("sale-1", 2, "8.00"));
    expect((await repo.load(ITEM))!.lots[0]!.left).toBe(3);
  });
});

describe("returns and refunds", () => {
  it("restocked units go back to the lots the sale took them from, newest taken first", async () => {
    const repo = await run([
      receive("rc-a", "lot-a", 2, "2.00", "2026-12-01"),
      receive("rc-b", "lot-b", 5, "3.00", "2026-12-05"),
      sale("sale-1", 4, "16.00"),
      { kind: "return", key: "ret-1", itemId: ITEM, quantity: 3, revenue: "12.00", saleKey: "sale-1", restock: true, at },
    ]);
    const moves = await repo.movesFor("ret-1");
    expect(moves.map((m) => [m.lotHandle, m.quantity, m.revenue])).toEqual([
      ["lot-b", 2, "-8.00"],
      ["lot-a", 1, "-4.00"],
    ]);
  });

  it("a refund without restock takes back revenue only", async () => {
    const repo = await run([receive("rc-a", "lot-a", 2, "2.00"), sale("sale-1", 1, "5.00"), { kind: "return", key: "ret-1", itemId: ITEM, quantity: 1, revenue: "5.00", saleKey: "sale-1", restock: false, at }]);
    expect((await repo.movesFor("ret-1"))[0]).toMatchObject({ kind: "refund", quantity: 0, revenue: "-5.00" });
    expect((await repo.load(ITEM))!.lots[0]!.left).toBe(1);
    expect(margins(repo.moves).total).toMatchObject({ unitsSold: 1, revenue: "0.00", cost: "2.00", margin: "-2.00" });
  });

  it("a return of a sale the ledger never saw goes back in as found units", async () => {
    const repo = await run([receive("rc-a", "lot-a", 2, "2.00"), sale("sale-1", 2, "8.00"), { kind: "return", key: "ret-old", itemId: ITEM, quantity: 1, revenue: "4.00", saleKey: "sale-before-start", restock: true, at }]);
    expect((await repo.load(ITEM))!.lots[0]!.left).toBe(1);
  });
});

describe("adjustments, corrections and the unlotted pool", () => {
  it("a decrease comes from the oldest lot; an increase refills the newest lot up to what it received, the rest held unlotted", async () => {
    const repo = await run([receive("rc-a", "lot-a", 3, "2.00", "2026-12-01"), receive("rc-b", "lot-b", 3, "3.00", "2026-12-05"), sale("sale-1", 5, "25.00")]);
    await recordEvent(repo, { kind: "adjust", key: "adj-1", itemId: ITEM, quantity: 4, reason: "recount", at });
    const l = (await repo.load(ITEM))!;
    expect(l.lots.map((x) => x.left)).toEqual([2, 3]);
    expect(l.unlotted).toBe(0);
    await recordEvent(repo, { kind: "adjust", key: "adj-2", itemId: ITEM, quantity: 2, reason: "recount", at });
    expect((await repo.load(ITEM))!.unlotted).toBe(1);
    await recordEvent(repo, { kind: "adjust", key: "adj-3", itemId: ITEM, quantity: -2, reason: "damaged", at });
    const after = (await repo.load(ITEM))!;
    // The decrease takes the unlotted unit first (oldest stock), then the oldest lot.
    expect([after.unlotted, ...after.lots.map((x) => x.left)]).toEqual([0, 2, 3]);
  });

  it("a mistyped count fixed after some units sold takes the rest FIFO, never leaving a lot above what it received", async () => {
    const repo = await run([receive("rc-a", "lot-a", 4, "2.00", "2026-12-01"), receive("rc-b", "lot-b", 60, "3.00", "2026-12-05"), sale("sale-1", 60, "300.00")]);
    await recordEvent(repo, receive("rc-fix", "lot-b", -54, "3.00", "2026-12-05"));
    const l = (await repo.load(ITEM))!;
    expectL4(l);
    expect(l.lots.find((x) => x.lotHandle === "lot-b")).toMatchObject({ received: 6, left: 0 });
    expect(ledgerUnits(l)).toBe(4 + 60 - 60 - 54);
  });

  it("selling more than the ledger holds takes the unlotted pool below 0, with the oldest cost as an estimate", async () => {
    const repo = await run([receive("rc-a", "lot-a", 1, "2.00"), sale("sale-1", 3, "9.00")]);
    const moves = await repo.movesFor("sale-1");
    expect(moves.map((m) => [m.lotHandle, m.quantity, m.estimated])).toEqual([
      ["lot-a", -1, false],
      [null, -2, true],
    ]);
    expect((await repo.load(ITEM))!.unlotted).toBe(-2);
  });
});

describe("L1: the nightly check books every difference as unexplained", () => {
  it("after the check, the ledger holds what Shopify has", async () => {
    const repo = await run([receive("rc-a", "lot-a", 5, "2.00"), sale("sale-1", 1, "4.00")]);
    for (const shopify of [7, 2, 2]) {
      const l = (await repo.load(ITEM))!;
      const e = checkEvent(l, shopify, `check-${shopify}-${ITEM}`, at);
      if (e) await recordEvent(repo, e);
      expect(ledgerUnits((await repo.load(ITEM))!)).toBe(shopify);
    }
    expect([...new Set(repo.moves.filter((m) => m.kind === "unexplained").map((m) => m.reason))]).toEqual(["unexplained increase", "unexplained decrease"]);
  });
});

describe("L5: rebuilding from the event log gives the same ledger", () => {
  it("replaying every applied event in order from scratch gives the same balances and moves (property)", async () => {
    for (let seed = 1; seed <= 20; seed++) {
      const rand = seeded(seed);
      const repo = new MemoryLedgerRepo();
      for (let i = 0; i < 30; i++) {
        const r = rand();
        const e: LedgerEvent =
          r < 0.35
            ? receive(`rc-${i}`, `lot-${i % 3}`, 1 + Math.floor(rand() * 8), (1 + rand() * 5).toFixed(2), `2026-12-0${1 + (i % 9)}`)
            : r < 0.75
              ? sale(`sale-${i}`, 1 + Math.floor(rand() * 4), "10.00")
              : r < 0.85 && repo.log.some((x) => x.kind === "receive")
                ? { kind: "recost", key: `recost-${i}`, itemId: ITEM, lotHandle: (repo.log.find((x) => x.kind === "receive") as { lotHandle: string }).lotHandle, unitCost: (1 + rand() * 5).toFixed(2), at }
                : { kind: "unexplained", key: `check-${i}`, itemId: ITEM, quantity: Math.floor(rand() * 5) - 2, at };
        // Some events arrive twice (webhook then pull).
        await recordEvent(repo, e);
        if (rand() < 0.3) await recordEvent(repo, e);
      }
      const rebuilt = await run(repo.log);
      expect(rebuilt.ledgers).toEqual(repo.ledgers);
      expect(rebuilt.moves).toEqual(repo.moves);
    }
  });
});

describe("re-costing a lot", () => {
  it("updates the lot and every move that used it, and records the old and new cost", async () => {
    const repo = await run([receive("rc-a", "lot-a", 5, "2.00"), sale("sale-1", 2, "10.00")]);
    const r = await recordEvent(repo, { kind: "recost", key: "recost-close-1", itemId: ITEM, lotHandle: "lot-a", unitCost: "2.20", at });
    expect(r.applied).toBe(true);
    expect(repo.moves.every((m) => m.unitCost === "2.20")).toBe(true);
    expect(repo.recosts).toEqual([{ lotHandle: "lot-a", old: "2.00", new: "2.20", eventKey: "recost-close-1" }]);
    expect(margins(repo.moves).total).toMatchObject({ cost: "4.40", margin: "5.60" });
    // The same cost again changes nothing.
    await recordEvent(repo, { kind: "recost", key: "recost-close-2", itemId: ITEM, lotHandle: "lot-a", unitCost: "2.20", at });
    expect(repo.recosts).toHaveLength(1);
  });
});

describe("L6: Cost per item follows the oldest lot with units left, written only when it changes", () => {
  it("writes on the first delivery, not on later ones, and again when the oldest lot runs out", async () => {
    const repo = new MemoryLedgerRepo();
    const writer = new MemoryCostWriter();
    const step = async (e: LedgerEvent) => {
      await recordEvent(repo, e);
      await syncCostPerItem(repo, writer, ITEM);
    };
    await step(receive("rc-a", "lot-a", 2, "2.00", "2026-12-01"));
    await step(receive("rc-b", "lot-b", 2, "3.00", "2026-12-05"));
    await step(sale("sale-1", 1, "5.00"));
    expect(writer.writes).toEqual([{ itemId: ITEM, cost: "2.00" }]);
    await step(sale("sale-2", 1, "5.00"));
    expect(writer.writes.at(-1)).toEqual({ itemId: ITEM, cost: "3.00" });
    await step(sale("sale-3", 2, "10.00"));
    // Nothing left: nothing to write.
    expect(writer.writes).toHaveLength(2);
    await step(receive("rc-c", "lot-c", 1, "3.00", "2026-12-09"));
    expect(writer.writes).toHaveLength(2); // same cost as last written
    expect(costPerItem((await repo.load(ITEM))!)).toEqual({ cost: "3.00", write: false });
  });
});

describe("confirmed receiving and adjust entries become events (L2)", () => {
  it("a count goes into its lot, a shelf count and an Adjust stock change are adjustments", () => {
    expect(eventForEntry({ key: "rc-1", itemId: ITEM, lotHandle: "lot-a", delta: 6, reason: "received", unitCost: "2.50", dateReceived: "2026-12-15" }, at)).toMatchObject({
      kind: "receive",
      lotHandle: "lot-a",
      quantity: 6,
      unitCost: "2.50",
    });
    expect(eventForEntry({ key: "count-lot-a", itemId: ITEM, lotHandle: "lot-a", delta: -2, reason: "shrinkage" }, at)).toMatchObject({ kind: "adjust", quantity: -2, reason: "shelf count (lost or stolen)" });
    expect(eventForEntry({ key: "adj-9", itemId: ITEM, lotHandle: "", delta: -1, reason: "damaged" }, at)).toMatchObject({ kind: "adjust", reason: "damaged" });
    expect(() => eventForEntry({ key: "rc-2", itemId: ITEM, lotHandle: "lot-a", delta: 1, reason: "received" }, at)).toThrow();
  });
});

describe("margins", () => {
  it("revenue, FIFO cost and margin per product and in total, flagging estimates", () => {
    const l = emptyLedger(ITEM);
    const a = applyEvent(l, receive("rc-a", "lot-a", 2, "2.00"), { nextSeq: 1 });
    const s = applyEvent(a.ledger, sale("sale-1", 3, "15.00"));
    const m = margins([...a.moves, ...s.moves]);
    expect(m.lines[0]).toMatchObject({ itemId: ITEM, unitsSold: 3, revenue: "15.00", cost: "6.00", estimated: true, uncostedUnits: 0 });
    expect(toMicros(m.total.margin)).toBe(toMicros("9.00"));
  });
});
