import { beforeEach, describe, expect, it } from "vitest";
import { lotHandle, notOnInvoiceLotHandle } from "./handles";
import { lotStatus, ReceivingError } from "./receiving";
import { confirmPrice, markPageDone, receiveNotOnInvoice, saveCount, type CountInput } from "./receivingSave";
import { memoryDeps, seeded, type FaultMode } from "./testing/memory";
import { acmeReceipt } from "./testing/receiptFixture";

const RECEIPT = "receipt-acme-wholesale-88213";
const LOT1 = lotHandle("acme-wholesale", "88213", 1);

function input(overrides: Partial<CountInput> = {}): CountInput {
  return {
    receiptHandle: RECEIPT,
    target: { lineNumber: 1 },
    countHandle: "rc-a1",
    kind: "count",
    quantity: 6,
    enteredBy: "Ana",
    enteredAt: "2026-12-15T14:05:00Z",
    today: "2026-12-15",
    ...overrides,
  };
}

async function setup(onHand: Record<string, number> = { "1001": 4 }) {
  const deps = memoryDeps();
  deps.records.receipts.set(RECEIPT, acmeReceipt());
  for (const [item, qty] of Object.entries(onHand)) deps.inventory.onHandByItem.set(item, qty);
  return deps;
}

/** Writes one clean save makes, so a failure can be injected at each of them. */
async function writesFor(run: (deps: Awaited<ReturnType<typeof setup>>) => Promise<unknown>) {
  const deps = await setup();
  const start = deps.faults.writeCount;
  await run(deps);
  return deps.faults.writeCount - start;
}

/** R3 checked on the whole store: posted ↔ exactly one adjustment, pending ↔ none or one, held ↔ none. */
function expectR3(deps: Awaited<ReturnType<typeof setup>>) {
  for (const c of deps.records.counts.values()) {
    const n = deps.inventory.applied.filter((a) => a.referenceId === c.handle).length;
    if (c.status === "posted") expect(n, c.handle).toBe(1);
    if (c.status === "pending") expect(n, c.handle).toBeLessThanOrEqual(1);
    if (c.status === "held") expect(n, c.handle).toBe(0);
  }
  // No adjustment without its count saved first.
  for (const a of deps.inventory.applied.filter((a) => a.idempotencyKey.startsWith("rc-"))) {
    expect(deps.records.counts.has(a.idempotencyKey)).toBe(true);
  }
}

/** R5 on the whole store. */
function expectR5(deps: Awaited<ReturnType<typeof setup>>) {
  for (const lot of deps.records.lots.values()) {
    const sum = [...deps.records.counts.values()]
      .filter((c) => c.lotHandle === lot.handle && c.status === "posted")
      .reduce((s, c) => s + c.quantity, 0);
    expect(lot.quantityReceived, lot.handle).toBe(sum);
    expect(lot.quantityReceived).toBeGreaterThanOrEqual(0);
    expect(lot.unitCostPaid, `${lot.handle} has a cost`).toBeDefined();
  }
}

/** L2: every stock change had its ledger entry written pending first, with the same key. */
function expectLedgerFirst(deps: Awaited<ReturnType<typeof setup>>) {
  const events = deps.faults.events;
  for (const a of deps.inventory.applied) {
    const adjusted = events.indexOf(`inventory:${a.idempotencyKey}`);
    const pending = events.indexOf(`ledger-pending:${a.idempotencyKey}`);
    expect(pending, a.idempotencyKey).toBeGreaterThanOrEqual(0);
    expect(pending).toBeLessThan(adjusted);
  }
}

const modes: FaultMode[] = ["before", "after"];

describe("R1 and R3: a count changes stock by its quantity once, however often it is retried", () => {
  it("a clean save posts the count and adds its quantity", async () => {
    const deps = await setup();
    const { count, lot } = await saveCount(deps, input());
    expect(count.status).toBe("posted");
    expect(lot.quantityReceived).toBe(6);
    expect(deps.inventory.onHandByItem.get("1001")).toBe(10);
    expect(deps.ledger.entries.get("rc-a1")?.status).toBe("confirmed");
    expectR3(deps);
    expectLedgerFirst(deps);
  });

  it("saving the same count 1, 2 and 5 times adds its quantity once", async () => {
    for (const times of [1, 2, 5]) {
      const deps = await setup();
      for (let i = 0; i < times; i++) await saveCount(deps, input());
      expect(deps.inventory.onHandByItem.get("1001")).toBe(10);
      expect(deps.records.lots.get(LOT1)?.quantityReceived).toBe(6);
    }
  });

  it("killed at every write, before or after it lands, then retried: stock right, count posted", async () => {
    const n = await writesFor((deps) => saveCount(deps, input()));
    expect(n).toBeGreaterThan(4);
    for (const mode of modes) {
      for (let k = 1; k <= n; k++) {
        const deps = await setup();
        deps.faults.failAt(k, mode);
        await expect(saveCount(deps, input())).rejects.toThrow(/Injected/);
        expectR3(deps);
        expect(deps.inventory.onHandByItem.get("1001")).toBeLessThanOrEqual(10);
        for (let retry = 0; retry < 2; retry++) await saveCount(deps, input());
        expect(deps.inventory.onHandByItem.get("1001"), `${mode} write ${k}`).toBe(10);
        expect(deps.records.counts.get("rc-a1")?.status).toBe("posted");
        expect(deps.ledger.entries.get("rc-a1")?.status).toBe("confirmed");
        expectR3(deps);
        expectR5(deps);
        expectLedgerFirst(deps);
      }
    }
  });

  it("two people counting the same line never overwrite each other", async () => {
    const deps = await setup();
    await saveCount(deps, input({ countHandle: "rc-a1", quantity: 6, enteredBy: "Ana" }));
    await saveCount(deps, input({ countHandle: "rc-b1", quantity: 4, enteredBy: "Ben" }));
    expect(deps.records.lots.get(LOT1)?.quantityReceived).toBe(10);
    expect(deps.inventory.onHandByItem.get("1001")).toBe(14);
  });

  it("refuses a count handle reused for a different count", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    await expect(saveCount(deps, input({ quantity: 7 }))).rejects.toThrow(ReceivingError);
  });

  it("refuses counts of 0 or below, and counts on a line with no price until one is typed", async () => {
    const deps = await setup();
    await expect(saveCount(deps, input({ quantity: 0 }))).rejects.toThrow(ReceivingError);
    await expect(saveCount(deps, input({ target: { lineNumber: 4 } }))).rejects.toThrow(/price/);
    await confirmPrice(deps, { receiptHandle: RECEIPT, lineNumber: 4, typedPrice: "1.25", by: "Ben", at: "t", today: "2026-12-15" });
    await expect(saveCount(deps, input({ target: { lineNumber: 4 } }))).resolves.toBeDefined();
  });
});

describe("R8: a shelf count changes on-hand by shelf − on-hand, once", () => {
  it("corrects on-hand first, then adds the count", async () => {
    const deps = await setup({ "1001": 4 });
    const { lot } = await saveCount(deps, input({ shelfCount: 1 }));
    expect(lot.shelfCount).toBe(1);
    expect(lot.onHandBefore).toBe(4);
    expect(deps.inventory.applied.map((a) => [a.reason, a.delta])).toEqual([
      ["shrinkage", -3],
      ["received", 6],
    ]);
    expect(deps.inventory.onHandByItem.get("1001")).toBe(7);
    expect(deps.ledger.entries.get(`count-${LOT1}`)?.status).toBe("confirmed");
  });

  it("a matching shelf count changes nothing", async () => {
    const deps = await setup({ "1001": 4 });
    await saveCount(deps, input({ shelfCount: 4 }));
    expect(deps.inventory.applied.map((a) => a.reason)).toEqual(["received"]);
  });

  it("saved 1, 2 and 5 times, and killed at every write then retried: the correction lands once", async () => {
    for (const times of [1, 2, 5]) {
      const deps = await setup({ "1001": 4 });
      for (let i = 0; i < times; i++) await saveCount(deps, input({ shelfCount: 9 }));
      expect(deps.inventory.onHandByItem.get("1001")).toBe(15);
    }
    const n = await writesFor((deps) => saveCount(deps, input({ shelfCount: 9 })));
    for (const mode of modes) {
      for (let k = 1; k <= n; k++) {
        const deps = await setup({ "1001": 4 });
        deps.faults.failAt(k, mode);
        await expect(saveCount(deps, input({ shelfCount: 9 }))).rejects.toThrow(/Injected/);
        await saveCount(deps, input({ shelfCount: 9 }));
        expect(deps.inventory.onHandByItem.get("1001"), `${mode} write ${k}`).toBe(15);
        expect(deps.inventory.applied.filter((a) => a.reason === "correction")).toHaveLength(1);
        expectLedgerFirst(deps);
      }
    }
  });

  it("a second person's count after a failed first one still applies the shelf count only once", async () => {
    const deps = await setup({ "1001": 4 });
    deps.faults.failAt(5, "after"); // lot, count, two ledger entries, then the shelf change lands and the answer is lost
    await expect(saveCount(deps, input({ shelfCount: 9 }))).rejects.toThrow(/Injected/);
    await saveCount(deps, input({ countHandle: "rc-b1", quantity: 2 }));
    await saveCount(deps, input({ shelfCount: 9 }));
    expect(deps.inventory.onHandByItem.get("1001")).toBe(4 + 5 + 2 + 6);
    expect(deps.inventory.applied.filter((a) => a.reason === "correction")).toHaveLength(1);
  });

  it("is only entered before the line's first count", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    await expect(saveCount(deps, input({ countHandle: "rc-b1", shelfCount: 3 }))).rejects.toThrow(/first count/);
  });
});

describe("mistyped counts are fixed with a correction count", () => {
  it("lowers stock by the correction, once, and the lot follows (R2, R5)", async () => {
    const deps = await setup({ "1001": 0 });
    await saveCount(deps, input({ quantity: 60 }));
    const fix = input({ countHandle: "rc-fix", kind: "correction", quantity: -54, corrects: "rc-a1", enteredBy: "Ben" });
    await saveCount(deps, fix);
    await saveCount(deps, fix);
    expect(deps.inventory.onHandByItem.get("1001")).toBe(6);
    expect(deps.records.lots.get(LOT1)?.quantityReceived).toBe(6);
    expect(deps.inventory.applied.at(-1)).toMatchObject({ reason: "correction", delta: -54, referenceId: "rc-fix" });
  });

  it("can't take a lot below zero", async () => {
    const deps = await setup();
    await saveCount(deps, input({ quantity: 6 }));
    await expect(
      saveCount(deps, input({ countHandle: "rc-fix", kind: "correction", quantity: -7, corrects: "rc-a1" })),
    ).rejects.toThrow(ReceivingError);
  });
});

describe("Price OK", () => {
  let deps: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    deps = await setup();
  });
  const price = (overrides = {}) => ({ receiptHandle: RECEIPT, lineNumber: 1, by: "Ben", at: "2026-12-15T15:00:00Z", today: "2026-12-15", ...overrides });

  it("creates the lot on first touch with nothing received, and writes the offer (R4)", async () => {
    const { lot, offer } = await confirmPrice(deps, price());
    expect(lot).toMatchObject({ quantityReceived: 0, status: "open", confirmedPrice: { amount: "2.50" } });
    expect(offer).toBe("written");
    const written = deps.records.offers.get(lot.offerHandle!)!;
    expect(written).toMatchObject({ itemId: lot.itemId, distributorHandle: lot.distributorHandle, priceDate: "2026-12-10" });
  });

  it("the price on the page wins and re-costs the lot, freight spread in", async () => {
    deps.records.receipts.set(RECEIPT, acmeReceipt({ costFactor: "1.100000" }));
    const { lot } = await confirmPrice(deps, price({ typedPrice: "2.40" }));
    expect(lot.confirmedPrice?.amount).toBe("2.40");
    expect(lot.invoicePrice?.amount).toBe("2.50");
    expect(lot.unitCostPaid?.amount).toBe("2.64");
  });

  it("never overwrites a newer offer price (O2)", async () => {
    deps.records.offers.set("acme-wholesale--d8123", {
      handle: "acme-wholesale--d8123", itemId: "1001", distributorHandle: "acme-wholesale", vendorItemId: "D8123",
      unitCost: { amount: "2.80", currencyCode: "USD" }, packSize: 1, priceSource: "invoice", priceDate: "2026-12-12", status: "active",
    });
    const { offer } = await confirmPrice(deps, price());
    expect(offer).toBe("older");
    expect(deps.records.offers.get("acme-wholesale--d8123")?.unitCost.amount).toBe("2.80");
  });

  it("never changes stock", async () => {
    await confirmPrice(deps, price());
    await saveCount(deps, input({ quantity: 12 }));
    const before = deps.inventory.applied.length;
    await confirmPrice(deps, price({ typedPrice: "2.45" }));
    expect(deps.inventory.applied.length).toBe(before);
  });
});

describe("C3: a product not on the invoice adds no stock until someone allowed decides", () => {
  const extra = { notOnInvoice: "2001" };
  const LOTX = notOnInvoiceLotHandle("acme-wholesale", "88213", "2001");
  const decide = (by: string) => ({ receiptHandle: RECEIPT, itemId: "2001", price: "1.10", decidedBy: by, allowed: ["Owner"], at: "t" });

  it("holds its counts, then posts them once when an allowed person receives it", async () => {
    const deps = await setup({ "2001": 0 });
    const first = await saveCount(deps, input({ target: extra, countHandle: "rc-x1", quantity: 3 }));
    await saveCount(deps, input({ target: extra, countHandle: "rc-x2", quantity: 2 }));
    await saveCount(deps, input({ target: extra, countHandle: "rc-x1", quantity: 3 }));
    expect(first.count.status).toBe("held");
    expect(first.lot.status).toBe("not_on_invoice");
    expect(deps.inventory.applied).toHaveLength(0);
    expectR3(deps);

    await expect(receiveNotOnInvoice(deps, decide("Ana"))).rejects.toThrow(ReceivingError);
    expect(deps.inventory.applied).toHaveLength(0);

    const { lot, posted } = await receiveNotOnInvoice(deps, decide("Owner"));
    await receiveNotOnInvoice(deps, decide("Owner"));
    expect(posted.sort()).toEqual(["rc-x1", "rc-x2"]);
    expect(lot.quantityReceived).toBe(5);
    expect(deps.inventory.onHandByItem.get("2001")).toBe(5);
    expect(deps.records.lots.get(LOTX)?.status).toBe("not_on_invoice");
    expectR3(deps);
    expectR5(deps);

    // Later counts of the decided product add stock straight away.
    await saveCount(deps, input({ target: extra, countHandle: "rc-x3", quantity: 1 }));
    expect(deps.inventory.onHandByItem.get("2001")).toBe(6);
  });

  it("a decision killed at every write, then retried, posts each held count once", async () => {
    const prepare = async () => {
      const deps = await setup({ "2001": 0 });
      await saveCount(deps, input({ target: extra, countHandle: "rc-x1", quantity: 3 }));
      await saveCount(deps, input({ target: extra, countHandle: "rc-x2", quantity: 2 }));
      return deps;
    };
    const clean = await prepare();
    const start = clean.faults.writeCount;
    await receiveNotOnInvoice(clean, decide("Owner"));
    const n = clean.faults.writeCount - start;
    for (const mode of modes) {
      for (let k = 1; k <= n; k++) {
        const deps = await prepare();
        deps.faults.failAt(k, mode);
        await expect(receiveNotOnInvoice(deps, decide("Owner"))).rejects.toThrow(/Injected/);
        expectR3(deps);
        await receiveNotOnInvoice(deps, decide("Owner"));
        expect(deps.inventory.onHandByItem.get("2001"), `${mode} write ${k}`).toBe(5);
        expectR3(deps);
        expectR5(deps);
      }
    }
  });
});

describe("R2: receiving's call log holds only allowed stock changes", () => {
  it("every change is a count, a correction count or a shelf count, tied to its record", async () => {
    const deps = await setup({ "1001": 4, "1002": 10 });
    await saveCount(deps, input({ shelfCount: 2 }));
    await saveCount(deps, input({ countHandle: "rc-a2", quantity: 50 }));
    await saveCount(deps, input({ countHandle: "rc-a3", kind: "correction", quantity: -44, corrects: "rc-a2" }));
    await saveCount(deps, input({ target: { lineNumber: 2 }, countHandle: "rc-b1", shelfCount: 12 }));
    await saveCount(deps, input({ target: { notOnInvoice: "2001" }, countHandle: "rc-x1" }));
    for (const a of deps.inventory.applied) {
      const isCount = a.idempotencyKey.startsWith("rc-") && deps.records.counts.has(a.referenceId);
      const isShelf = a.idempotencyKey === `count-${a.referenceId}` && deps.records.lots.has(a.referenceId);
      expect(isCount || isShelf, a.idempotencyKey).toBe(true);
      if (isCount) expect(a.reason).toBe(a.delta > 0 ? "received" : "correction");
      if (isShelf) expect(a.reason).toBe(a.delta > 0 ? "correction" : "shrinkage");
    }
    // Two shelf counts, three counts and one correction; the held count adds nothing.
    expect(deps.inventory.applied).toHaveLength(6);
  });
});

describe("C1 and R5 over random sequences of counts, corrections, price checks and failures (property)", () => {
  it("after every step, checked ⇔ price confirmed and received = invoiced, and received = sum of posted counts", async () => {
    let checkedSeen = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const rand = seeded(seed);
      const deps = await setup({ "1001": 0, "1002": 0 });
      const posted: { handle: string; line: number; left: number }[] = [];
      let next = 0;
      // A save killed part way can leave its lot behind its counts until the next save of that line or a retry.
      const behind = new Set<string>();
      for (let step = 0; step < 30; step++) {
        let line = rand() < 0.5 ? 1 : 2;
        const r = rand();
        if (rand() < 0.15) deps.faults.failAt(1 + Math.floor(rand() * 6), rand() < 0.5 ? "before" : "after");
        try {
          if (r < 0.2) {
            await confirmPrice(deps, { receiptHandle: RECEIPT, lineNumber: line, typedPrice: rand() < 0.5 ? undefined : "3.10", by: "Ben", at: "t", today: "2026-12-15" });
          } else if (r < 0.35 && posted.some((p) => p.left > 0)) {
            const target = posted.filter((p) => p.left > 0)[Math.floor(rand() * posted.filter((p) => p.left > 0).length)]!;
            const take = 1 + Math.floor(rand() * target.left);
            line = target.line;
            target.left -= take; // a correction left pending still counts against its count
            await saveCount(deps, input({ target: { lineNumber: target.line }, countHandle: `rc-${next++}`, kind: "correction", quantity: -take, corrects: target.handle }));
          } else {
            const handle = `rc-${next++}`;
            // Often the rest of the line turns up in the next box, so lines do reach their invoiced quantity.
            const lot = deps.records.lots.get(lotHandle("acme-wholesale", "88213", line));
            const rest = (line === 1 ? 12 : 6) - (lot?.quantityReceived ?? 0);
            const quantity = rand() < 0.4 && rest > 0 ? rest : 1 + Math.floor(rand() * 5);
            await saveCount(deps, input({ target: { lineNumber: line }, countHandle: handle, quantity }));
            posted.push({ handle, line, left: quantity });
          }
          behind.delete(lotHandle("acme-wholesale", "88213", line));
        } catch (e) {
          if (!(e instanceof Error) || !/Injected/.test(e.message)) throw e;
          // The screen keeps showing "Not saved"; this run moves on and leaves it pending or unsaved.
          behind.add(lotHandle("acme-wholesale", "88213", line));
        }
        deps.faults.clear();
        expectR3(deps);
        for (const lot of deps.records.lots.values()) {
          const sum = [...deps.records.counts.values()].filter((c) => c.lotHandle === lot.handle && c.status === "posted").reduce((s, c) => s + c.quantity, 0);
          if (!behind.has(lot.handle)) expect(lot.quantityReceived, `seed ${seed} step ${step}`).toBe(sum);
          expect(lot.quantityReceived).toBeGreaterThanOrEqual(0);
          if (lot.status === "checked") {
            checkedSeen++;
            expect(lot.confirmedPrice, `seed ${seed}`).toBeDefined();
            expect(lot.quantityReceived).toBe(lot.quantityInvoiced);
          }
          expect(["short", "over"]).not.toContain(lot.status);
        }
      }
      // Settle: retry anything left pending, then every lot is exactly on the rule.
      for (const c of [...deps.records.counts.values()].filter((c) => c.status === "pending")) {
        await saveCount(deps, input({ target: { lineNumber: Number(c.lotHandle.split("-").at(-1)) }, countHandle: c.handle, kind: c.kind, quantity: c.quantity, corrects: c.corrects }));
      }
      for (const lot of deps.records.lots.values()) {
        expect(lot.status).toBe(lotStatus(lot, "open"));
      }
      expectR5(deps);
      expectLedgerFirst(deps);
    }
    expect(checkedSeen, "the sequences reach checked lines").toBeGreaterThan(10);
  });
});

describe("Mark page done", () => {
  it("needs a count on every product on the page, records who and when, and closes nothing", async () => {
    const deps = await setup();
    const mark = { receiptHandle: RECEIPT, page: 1, by: "Ana", at: "2026-12-15T16:00:00Z" };
    await saveCount(deps, input());
    await expect(markPageDone(deps, mark)).rejects.toThrow(/page 1/);
    await saveCount(deps, input({ target: { lineNumber: 2 }, countHandle: "rc-b1", quantity: 2 }));
    const receipt = await markPageDone(deps, mark);
    await markPageDone(deps, { ...mark, by: "Ben" });
    expect(receipt.pagesDone).toEqual([{ page: 1, by: "Ana", at: mark.at }]);
    expect(deps.records.receipts.get(RECEIPT)?.pagesDone).toHaveLength(1);
    expect([...deps.records.lots.values()].map((l) => l.status)).toEqual(["open", "open"]);
  });
});
