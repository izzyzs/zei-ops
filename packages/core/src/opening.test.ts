import { describe, expect, it } from "vitest";
import { ledgerUnits } from "./ledger";
import { recordEvent } from "./ledgerBook";
import { fillPendingOpening, firstDeliveryRecost, openingCost, openingItemId, openingLayerHandle, openingLotHandle, planOpening, type OpeningPlan, type OpeningSnapshotRow } from "./opening";
import { fifoOrder } from "./ledger";
import type { PastDelivery } from "./pastDeliveries";
import { OPENING_STOCK_DISTRIBUTOR } from "./distributors";
import { MemoryLedgerRepo } from "./testing/ledgerMemory";
import { seeded } from "./testing/memory";

const at = "2026-12-20T06:00:00Z";
const GO_LIVE = "2026-12-20";

function randomSnapshot(seed: number, n = 200): OpeningSnapshotRow[] {
  const rand = seeded(seed);
  return Array.from({ length: n }, (_, i) => {
    const r = rand();
    return {
      itemId: String(5000 + i),
      onHand: r < 0.1 ? null : Math.floor(rand() * 30) - 5,
      shopifyCost: rand() < 0.5 ? (rand() * 9 + 0.5).toFixed(2) : rand() < 0.5 ? "0.00" : null,
      newestOfferCost: rand() < 0.5 ? (rand() * 9 + 0.5).toFixed(2) : null,
    };
  });
}

describe("R7: the opening step", () => {
  it("plans at most one closed opening lot per product with stock, at its on-hand count, and no inventory change (property)", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const rows = randomSnapshot(seed);
      const plan = planOpening([...rows, ...rows.slice(0, 10)], GO_LIVE, at); // duplicates in the snapshot too
      const handles = plan.items.map((i) => i.lot.handle);
      expect(new Set(handles).size).toBe(handles.length);
      for (const { lot, event } of plan.items) {
        const row = rows.find((r) => r.itemId === lot.itemId)!;
        expect(row.onHand).toBeGreaterThan(0);
        expect(lot).toMatchObject({
          handle: openingLotHandle(row.itemId),
          quantityReceived: row.onHand,
          distributorHandle: OPENING_STOCK_DISTRIBUTOR,
          source: "opening",
          status: "closed",
          dateReceived: GO_LIVE,
        });
        expect(lot.receiptHandle).toBeUndefined();
        expect(lot.offerHandle).toBeUndefined();
        expect(event).toMatchObject({ kind: "opening", key: lot.handle, quantity: row.onHand });
      }
      // The plan is lots and ledger events only: nothing in it can change stock.
      expect(Object.keys(plan).sort()).toEqual(["items", "resumeEvents", "summary"]);
      expect(plan.items.every((i) => Object.keys(i).sort().join() === "estimated,event,lot")).toBe(true);
      const withStock = rows.filter((r) => r.onHand !== null && r.onHand > 0).length;
      expect(plan.summary.lotsPlanned).toBe(withStock);
    }
  });

  it("a re-run, or a run after one that stopped part way, plans nothing new for products already opened", () => {
    const rows = randomSnapshot(7);
    const first = planOpening(rows, GO_LIVE, at);
    const written = (items: typeof first.items) =>
      new Map(items.map((i) => [i.lot.handle, { quantityReceived: i.lot.quantityReceived, unitCost: i.lot.unitCostPaid?.amount ?? null, costBasis: i.lot.costBasis }]));
    const half = written(first.items.slice(0, Math.floor(first.items.length / 2)));
    const resumed = planOpening(rows, GO_LIVE, at, half);
    expect(resumed.items.map((i) => i.lot.handle)).toEqual(first.items.filter((i) => !half.has(i.lot.handle)).map((i) => i.lot.handle));
    // The written half still gets its ledger events, in case the run stopped before recording them.
    expect(resumed.resumeEvents).toEqual(first.items.slice(0, half.size).map((i) => i.event));
    const all = written(first.items);
    expect(planOpening(rows, GO_LIVE, at, all).items).toEqual([]);
    expect(planOpening(rows, GO_LIVE, at, all).summary.alreadyOpened).toBe(first.items.length);
  });

  it("the ledger starts each opening lot at its quantity, and feeding the events twice changes nothing (L3)", async () => {
    const plan = planOpening(randomSnapshot(3, 50), GO_LIVE, at);
    const repo = new MemoryLedgerRepo();
    for (const { event } of [...plan.items, ...plan.items]) await recordEvent(repo, event);
    for (const { lot } of plan.items) expect(ledgerUnits((await repo.load(lot.itemId))!)).toBe(lot.quantityReceived);
  });

  it("skips zero, negative and untracked stock, and counts them", () => {
    const plan = planOpening(
      [
        { itemId: "1", onHand: 0 },
        { itemId: "2", onHand: -3 },
        { itemId: "3", onHand: null },
        { itemId: "4", onHand: 2, shopifyCost: "1.50" },
      ],
      GO_LIVE,
      at,
    );
    expect(plan.items.map((i) => i.lot.itemId)).toEqual(["4"]);
    expect(plan.summary).toMatchObject({ products: 4, withStock: 1, skippedNoStock: 2, skippedUntracked: 1, units: 2 });
  });

  it("a run that stopped after writing lots but before the ledger still ends with the right balances", async () => {
    const rows = randomSnapshot(11, 40);
    const first = planOpening(rows, GO_LIVE, at);
    const repo = new MemoryLedgerRepo();
    for (const { event } of first.items.slice(0, 5)) await recordEvent(repo, event); // ledger got only 5 before the stop
    const writtenLots = new Map(first.items.map((i) => [i.lot.handle, { quantityReceived: i.lot.quantityReceived, unitCost: i.lot.unitCostPaid?.amount ?? null, costBasis: i.lot.costBasis }]));
    const resumed = planOpening(rows, GO_LIVE, at, writtenLots);
    for (const e of resumed.resumeEvents) await recordEvent(repo, e);
    for (const { lot } of first.items) expect(ledgerUnits((await repo.load(lot.itemId))!)).toBe(lot.quantityReceived);
  });

  it("refuses a product listed twice with different values", () => {
    expect(() => planOpening([{ itemId: "1", onHand: null }, { itemId: "1", onHand: 3 }], GO_LIVE, at)).toThrow(/twice/);
  });

  it("refuses a go-live date that isn't YYYY-MM-DD", () => {
    expect(() => planOpening([], "12/20/2026", at)).toThrow(/YYYY-MM-DD/);
  });
});

describe("R7: opening stock in layers (decided Dec 26)", () => {
  const delivery = (itemId: string, invoiceDate: string, units: number, unitCost: string, over: Partial<PastDelivery> = {}): PastDelivery => ({
    distributorHandle: "acme-wholesale",
    invoiceNumber: `A-${invoiceDate}`,
    invoiceDate,
    itemId,
    units,
    unitCost,
    ...over,
  });
  const withDeliveries = (seed: number, n?: number): OpeningSnapshotRow[] => {
    const rand = seeded(seed * 31);
    return randomSnapshot(seed, n).map((row) => ({
      ...row,
      deliveries: Array.from({ length: Math.floor(rand() * 5) }, (_, i) =>
        delivery(row.itemId, `2026-${String(1 + Math.floor(rand() * 12)).padStart(2, "0")}-15`, 1 + Math.floor(rand() * 12), (rand() * 9).toFixed(2), {
          invoiceNumber: `N${i}`,
          distributorHandle: rand() < 0.5 ? "acme-wholesale" : "northside-distributors",
        }),
      ),
    }));
  };
  const written = (items: OpeningPlan["items"]) =>
    new Map(items.map(({ lot }) => [lot.handle, { quantityReceived: lot.quantityReceived, unitCost: lot.unitCostPaid?.amount ?? null, costBasis: lot.costBasis, dateReceived: lot.dateReceived }]));

  it("covers what is on hand from the newest delivery back, and puts the rest in one older lot at an estimated cost", () => {
    const plan = planOpening(
      [{ itemId: "7", onHand: 20, shopifyCost: "9.99", deliveries: [delivery("7", "2026-03-01", 6, "2.00"), delivery("7", "2026-11-01", 12, "2.40"), delivery("7", "2026-08-01", 0, "5.00")] }],
      GO_LIVE,
      at,
    );
    expect(plan.items.map(({ lot, estimated }) => [lot.handle, lot.quantityReceived, lot.unitCostPaid?.amount, lot.costBasis, lot.dateReceived, lot.distributorHandle, estimated])).toEqual([
      ["opening-7-acme-wholesale--a-2026-11-01", 12, "2.40", "invoice", "2026-11-01", "acme-wholesale", false],
      ["opening-7-acme-wholesale--a-2026-03-01", 6, "2.00", "invoice", "2026-03-01", "acme-wholesale", false],
      ["opening-7", 2, "2.00", "offer", "2026-02-28", OPENING_STOCK_DISTRIBUTOR, true],
    ]);
    expect(plan.summary).toMatchObject({ lotsPlanned: 3, units: 20, layers: { lots: 2, units: 18, products: 1 }, byCostBasis: { shopify_cost: 0, offer: 1, pending: 0 } });
    expect(plan.items.map((i) => openingItemId(i.lot.handle))).toEqual(["7", "7", "7"]);
  });

  it("takes only part of a delivery when newer units cover the rest, and leaves out deliveries after go-live", () => {
    const plan = planOpening([{ itemId: "7", onHand: 5, deliveries: [delivery("7", "2026-12-25", 50, "3.00"), delivery("7", "2026-11-01", 12, "2.40")] }], GO_LIVE, at);
    expect(plan.items.map((i) => [i.lot.dateReceived, i.lot.quantityReceived])).toEqual([["2026-11-01", 5]]);
  });

  it("free goods keep their $0 but never price older units", () => {
    const plan = planOpening([{ itemId: "7", onHand: 9, shopifyCost: "1.80", deliveries: [delivery("7", "2026-11-01", 4, "0.00")] }], GO_LIVE, at);
    expect(plan.items.map((i) => [i.lot.unitCostPaid?.amount, i.lot.costBasis])).toEqual([
      ["0.00", "invoice"],
      ["1.80", "shopify_cost"],
    ]);
  });

  it("each product's opening lots add up to its on-hand count, each no bigger than its delivery, and the ledger sells the oldest first (property)", async () => {
    for (let seed = 1; seed <= 15; seed++) {
      const rows = withDeliveries(seed, 60);
      const plan = planOpening(rows, GO_LIVE, at);
      expect(new Set(plan.items.map((i) => i.lot.handle)).size).toBe(plan.items.length);
      const repo = new MemoryLedgerRepo();
      for (const { event } of [...plan.items, ...plan.items]) await recordEvent(repo, event);
      for (const row of rows) {
        const lots = plan.items.filter((i) => i.lot.itemId === row.itemId).map((i) => i.lot);
        expect(lots.reduce((n, l) => n + l.quantityReceived, 0)).toBe(Math.max(row.onHand ?? 0, 0));
        for (const l of lots.filter((x) => x.invoiceNumber)) expect(l.quantityReceived).toBeLessThanOrEqual(row.deliveries!.find((d) => d.invoiceNumber === l.invoiceNumber)!.units);
        if (!lots.length) continue;
        const book = (await repo.load(row.itemId))!;
        expect(ledgerUnits(book)).toBe(row.onHand);
        const dates = fifoOrder(book.lots).map((l) => l.dateReceived);
        expect(dates).toEqual([...dates].sort());
        const rest = lots.find((l) => l.handle === openingLotHandle(row.itemId));
        if (rest) expect(fifoOrder(book.lots)[0]!.lotHandle).toBe(rest.handle);
      }
    }
  });

  it("a re-run creates nothing new, even when stock or deliveries changed since", () => {
    const rows = withDeliveries(4);
    const first = planOpening(rows, GO_LIVE, at);
    const lots = written(first.items);
    const again = planOpening(rows, GO_LIVE, at, lots);
    expect(again.items).toEqual([]);
    expect(new Set(again.resumeEvents.map((e) => JSON.stringify(e)))).toEqual(new Set(first.items.map((i) => JSON.stringify(i.event))));
    const later = rows.map((r) => ({ ...r, onHand: r.onHand === null ? null : r.onHand + 40, deliveries: [...r.deliveries!, delivery(r.itemId, "2026-12-19", 40, "1.00")] }));
    const opened = new Set(first.items.map((i) => i.lot.itemId));
    expect(planOpening(later, GO_LIVE, at, lots, opened).items.filter((i) => opened.has(i.lot.itemId))).toEqual([]);
  });

  it("a product a run left half written gets only its missing lots, so it still adds up (property)", () => {
    for (let seed = 1; seed <= 10; seed++) {
      const rows = withDeliveries(seed);
      const first = planOpening(rows, GO_LIVE, at);
      const rand = seeded(seed);
      const some = first.items.filter(() => rand() < 0.5);
      const resumed = planOpening(rows, GO_LIVE, at, written(some));
      const handles = [...some, ...resumed.items].map((i) => i.lot.handle);
      expect([...handles].sort()).toEqual(first.items.map((i) => i.lot.handle).sort());
      for (const row of rows) {
        const units = [...some, ...resumed.items].filter((i) => i.lot.itemId === row.itemId).reduce((n, i) => n + i.lot.quantityReceived, 0);
        expect(units).toBe(Math.max(row.onHand ?? 0, 0));
      }
    }
  });
});

describe("R7: finishing a product a run left half written", () => {
  const d = (invoiceDate: string, units: number, unitCost: string): PastDelivery => ({ distributorHandle: "acme-wholesale", invoiceNumber: invoiceDate, invoiceDate, itemId: "7", units, unitCost });
  const deliveries = [d("2026-11-01", 2, "2.40"), d("2026-08-01", 2, "2.10")];
  const first = planOpening([{ itemId: "7", onHand: 5, deliveries }], GO_LIVE, at).items;
  const lotsOf = (items: OpeningPlan["items"]) => new Map(items.map(({ lot }) => [lot.handle, { quantityReceived: lot.quantityReceived, unitCost: lot.unitCostPaid?.amount ?? null, costBasis: lot.costBasis, dateReceived: lot.dateReceived }]));
  const without = (n: number) => lotsOf(first.filter((_, i) => i !== n));
  const lots = (plan: OpeningPlan) => plan.items.map((i) => [i.lot.handle, i.lot.quantityReceived, i.lot.unitCostPaid?.amount, i.lot.dateReceived]);

  it("stock grew since: the extra units go in a second older lot, and written lots stay as they are", () => {
    const plan = planOpening([{ itemId: "7", onHand: 8, deliveries }], GO_LIVE, at, without(1));
    expect(lots(plan)).toEqual([
      ["opening-7-acme-wholesale--2026-08-01", 2, "2.10", "2026-08-01"],
      ["opening-7--2", 3, "2.10", "2026-07-31"],
    ]);
    expect(plan.resumeEvents).toHaveLength(2);
  });

  it("units sold since, which the ledger already took out, are still covered", () => {
    const one = planOpening([{ itemId: "7", onHand: 4, deliveries }], GO_LIVE, at, without(2), new Set(), new Map([["7", -1]]));
    expect(lots(one)).toEqual([["opening-7", 1, "2.10", "2026-07-31"]]);
    const soldOut = planOpening([{ itemId: "7", onHand: 0, deliveries }], GO_LIVE, at, without(2), new Set(), new Map([["7", -5]]));
    expect(lots(soldOut)).toEqual([["opening-7", 1, "2.10", "2026-07-31"]]);
    expect(soldOut.resumeEvents).toHaveLength(2);
  });

  it("units in received lots don't get an opening lot too", () => {
    const row = { itemId: "7", onHand: 5, shopifyCost: "2.00" };
    expect(planOpening([row], GO_LIVE, at, new Map(), new Set(), new Map([["7", 5]])).items).toEqual([]);
    expect(planOpening([row], GO_LIVE, at, new Map(), new Set(), new Map([["7", 3]])).items.map((i) => i.lot.quantityReceived)).toEqual([2]);
  });

  it("lots add up when stock and sales changed between the two runs (property)", () => {
    const rand = seeded(77);
    for (let n = 0; n < 300; n++) {
      const int = (max: number) => Math.floor(rand() * max);
      const own = Array.from({ length: int(5) }, (_, i) => d(`2026-0${i + 1}-10`, 1 + int(8), "1.50"));
      const before = planOpening([{ itemId: "7", onHand: 1 + int(30), deliveries: own }], GO_LIVE, at).items;
      const some = before.filter(() => rand() < 0.6);
      const units = some.reduce((s, i) => s + i.lot.quantityReceived, 0);
      const sold = int(6);
      const onHand = Math.max(units - sold, 1) + int(20);
      const plan = planOpening([{ itemId: "7", onHand, deliveries: own }], GO_LIVE, at, lotsOf(some), new Set(), new Map([["7", -sold]]));
      const all = [...some, ...plan.items];
      expect(new Set(all.map((i) => i.lot.handle)).size).toBe(all.length);
      expect(all.reduce((s, i) => s + i.lot.quantityReceived, 0) - sold).toBe(onHand);
    }
  });

  it("two deliveries never share a lot handle", () => {
    const a = openingLayerHandle({ itemId: "7", distributorHandle: "acme", invoiceNumber: "2-100" });
    expect(a).not.toBe(openingLayerHandle({ itemId: "7", distributorHandle: "acme-2", invoiceNumber: "100" }));
  });
});

describe("opening lot cost (decided Dec 8)", () => {
  it("is Shopify's cost, else the newest offer as an estimate, else pending", () => {
    expect(openingCost({ shopifyCost: "2.5", newestOfferCost: "3.00" })).toEqual({ cost: "2.50", basis: "shopify_cost" });
    expect(openingCost({ shopifyCost: "0.00", newestOfferCost: "3.00" })).toEqual({ cost: "3.00", basis: "offer" });
    expect(openingCost({ shopifyCost: null, newestOfferCost: null })).toEqual({ cost: null, basis: "pending" });
    expect(openingCost({ shopifyCost: "abc", newestOfferCost: "0" })).toEqual({ cost: null, basis: "pending" });
    // Below half a cent rounds to $0, which is no cost: fall through to the offer.
    expect(openingCost({ shopifyCost: "0.004", newestOfferCost: "1.239" })).toEqual({ cost: "1.24", basis: "offer" });
  });

  it("marks offer and pending costs as estimated, and leaves unit cost empty only when pending (R5)", () => {
    const plan = planOpening(
      [
        { itemId: "1", onHand: 1, shopifyCost: "1.00" },
        { itemId: "2", onHand: 1, newestOfferCost: "2.00" },
        { itemId: "3", onHand: 1 },
      ],
      GO_LIVE,
      at,
    );
    expect(plan.items.map((i) => [i.lot.costBasis, i.estimated, i.lot.unitCostPaid?.amount ?? null])).toEqual([
      ["shopify_cost", false, "1.00"],
      ["offer", true, "2.00"],
      ["pending", true, null],
    ]);
    expect(plan.summary.byCostBasis).toEqual({ shopify_cost: 1, offer: 1, pending: 1 });
  });
});

describe("a pending opening lot takes the first delivery's cost", () => {
  it("once, flagged first_delivery, and later deliveries leave it alone", async () => {
    const repo = new MemoryLedgerRepo();
    const [opening] = planOpening([{ itemId: "7", onHand: 4 }], GO_LIVE, at).items;
    await recordEvent(repo, opening!.event);
    const receive = { kind: "receive" as const, key: "rc-1", itemId: "7", lotHandle: "lot-a", quantity: 6, unitCost: "2.20", dateReceived: "2026-12-22", at };
    await recordEvent(repo, receive);
    const recost = firstDeliveryRecost(await repo.load("7"), receive)!;
    expect(recost).toMatchObject({ kind: "recost", key: "first-delivery-opening-7", lotHandle: "opening-7", unitCost: "2.20", costBasis: "first_delivery" });
    await recordEvent(repo, recost);
    await recordEvent(repo, recost);
    const lot = (await repo.load("7"))!.lots.find((l) => l.lotHandle === "opening-7")!;
    expect(lot).toMatchObject({ unitCost: "2.20", costBasis: "first_delivery" });
    const later = { ...receive, key: "rc-2", lotHandle: "lot-b", unitCost: "3.00" };
    await recordEvent(repo, later);
    expect(firstDeliveryRecost(await repo.load("7"), later)).toBeNull();
  });

  it("writes the lot in the store before the ledger, and tries again on the next delivery if that write failed", async () => {
    const repo = new MemoryLedgerRepo();
    const [opening] = planOpening([{ itemId: "7", onHand: 4 }], GO_LIVE, at).items;
    await recordEvent(repo, opening!.event);
    const first = { kind: "receive" as const, key: "rc-1", itemId: "7", lotHandle: "lot-a", quantity: 6, unitCost: "2.20", dateReceived: "2026-12-22", at };
    await recordEvent(repo, first);
    const writes: string[] = [];
    await expect(
      fillPendingOpening(repo, first, async () => {
        throw new Error("Shopify down");
      }),
    ).rejects.toThrow("Shopify down");
    expect((await repo.load("7"))!.lots.find((l) => l.opening)!.unitCost).toBeNull(); // still pending
    const second = { ...first, key: "rc-2", lotHandle: "lot-b", unitCost: "2.40" };
    await recordEvent(repo, second);
    const fill = await fillPendingOpening(repo, second, async (h, c) => void writes.push(`${h}=${c}`));
    expect(fill).toMatchObject({ lotHandle: "opening-7", unitCost: "2.40" });
    expect(writes).toEqual(["opening-7=2.40"]);
    expect((await repo.load("7"))!.lots.find((l) => l.opening)).toMatchObject({ unitCost: "2.40", costBasis: "first_delivery" });
    expect(await fillPendingOpening(repo, second, async (h, c) => void writes.push(`${h}=${c}`))).toBeNull();
    expect(writes).toHaveLength(1);
  });

  it("not for a correction, a lot with a cost, or a product with no pending opening lot", () => {
    const pending = { lots: [{ lotHandle: "opening-7", opening: true, unitCost: null }] };
    const receive = { kind: "receive" as const, key: "rc-1", itemId: "7", lotHandle: "lot-a", quantity: 6, unitCost: "2.20", dateReceived: "2026-12-22", at };
    expect(firstDeliveryRecost(pending, { ...receive, quantity: -1 })).toBeNull();
    expect(firstDeliveryRecost({ lots: [{ lotHandle: "opening-7", opening: true, unitCost: "1.00" }] }, receive)).toBeNull();
    expect(firstDeliveryRecost(null, receive)).toBeNull();
  });
});
