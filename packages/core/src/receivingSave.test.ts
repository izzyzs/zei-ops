import { describe, expect, it } from "vitest";
import { lotHandle } from "./handles";
import { toMicros } from "./money";
import { ReceivingError } from "./receiving";
import {
  changeCost,
  closeInvoice,
  openInvoice,
  refreshLot,
  reopenInvoice,
  retryInput,
  saveCount,
  type CountInput,
} from "./receivingSave";
import { memoryDeps, seeded, type FaultMode } from "./testing/memory";
import { acmeReceipt } from "./testing/receiptFixture";

const RECEIPT = "receipt-acme-wholesale-88213";
const LOT1 = lotHandle("acme-wholesale", "88213", "1001");
const LOT2 = lotHandle("acme-wholesale", "88213", "1002");

function input(overrides: Partial<CountInput> = {}): CountInput {
  return {
    receiptHandle: RECEIPT,
    itemId: "1001",
    vendorItemId: "D8123",
    countHandle: "rc-a1",
    kind: "count",
    quantity: 6,
    cost: "2.50",
    enteredBy: "Ana",
    enteredAt: "2026-12-15T14:05:00Z",
    today: "2026-12-15",
    ...overrides,
  };
}

type Deps = ReturnType<typeof memoryDeps>;

async function setup(onHand: Record<string, number> = { "1001": 4 }): Promise<Deps> {
  const deps = memoryDeps();
  deps.records.receipts.set(RECEIPT, acmeReceipt());
  for (const [item, qty] of Object.entries(onHand)) deps.inventory.onHandByItem.set(item, qty);
  return deps;
}

/** Writes one clean run makes, so a failure can be injected at each of them. */
async function writesFor(run: (deps: Deps) => Promise<unknown>, prepare: (deps: Deps) => Promise<unknown> = async () => {}) {
  const deps = await setup();
  await prepare(deps);
  const start = deps.faults.writeCount;
  await run(deps);
  return deps.faults.writeCount - start;
}

/** R3 checked on the whole store: posted ↔ exactly one adjustment, pending ↔ none or one. */
function expectR3(deps: Deps) {
  for (const c of deps.records.counts.values()) {
    const n = deps.inventory.applied.filter((a) => a.referenceId === c.handle).length;
    if (c.status === "posted") expect(n, c.handle).toBe(1);
    if (c.status === "pending") expect(n, c.handle).toBeLessThanOrEqual(1);
  }
  // No adjustment without its count saved first.
  for (const a of deps.inventory.applied.filter((a) => a.idempotencyKey.startsWith("rc-"))) {
    expect(deps.records.counts.has(a.idempotencyKey)).toBe(true);
  }
}

/** R5 on the whole store. */
function expectR5(deps: Deps) {
  for (const lot of deps.records.lots.values()) {
    const sum = [...deps.records.counts.values()]
      .filter((c) => c.lotHandle === lot.handle && c.status === "posted")
      .reduce((s, c) => s + c.quantity, 0);
    expect(lot.quantityReceived, lot.handle).toBe(sum);
    expect(lot.quantityReceived).toBeGreaterThanOrEqual(0);
    expect(lot.unitCostPaid, `${lot.handle} has a cost`).toBeDefined();
  }
}

/** C4 on the whole store: one lot per product per receipt, every lot and count on exactly one receipt. */
function expectC4(deps: Deps) {
  const seen = new Set<string>();
  for (const lot of deps.records.lots.values()) {
    const key = `${lot.receiptHandle}|${lot.itemId}`;
    expect(seen.has(key), key).toBe(false);
    seen.add(key);
    expect(deps.records.receipts.has(lot.receiptHandle!)).toBe(true);
  }
  for (const c of deps.records.counts.values()) {
    const lot = deps.records.lots.get(c.lotHandle);
    expect(lot, c.handle).toBeDefined();
    expect(c.receiptHandle).toBe(lot!.receiptHandle);
  }
}

/** L2: every stock change had its ledger entry written pending first, with the same key. */
function expectLedgerFirst(deps: Deps) {
  const events = deps.faults.events;
  for (const a of deps.inventory.applied) {
    const adjusted = events.indexOf(`inventory:${a.idempotencyKey}`);
    const pending = events.indexOf(`ledger-pending:${a.idempotencyKey}`);
    expect(pending, a.idempotencyKey).toBeGreaterThanOrEqual(0);
    expect(pending).toBeLessThan(adjusted);
  }
}

const modes: FaultMode[] = ["before", "after"];
const close = { receiptHandle: RECEIPT, freight: "5.40", confirmed: true, by: "Ben", at: "2026-12-16T10:00:00Z" };

describe("Open invoice", () => {
  const open = { distributorHandle: "acme-wholesale", invoiceNumber: "INV 7", invoiceDate: "2026-12-14", by: "Ana", at: "t1" };

  it("saves an open receipt with nothing else, and opens the same one again", async () => {
    const deps = memoryDeps();
    const first = await openInvoice(deps.records, open);
    expect(first).toMatchObject({ existed: false, receipt: { handle: "receipt-acme-wholesale-inv-7", status: "open", startedBy: "Ana", history: [] } });
    const again = await openInvoice(deps.records, { ...open, invoiceNumber: "inv-7", by: "Ben", at: "t2" });
    expect(again).toMatchObject({ existed: true, receipt: { startedBy: "Ana" } });
    expect(deps.faults.events).toEqual(["receipt:receipt-acme-wholesale-inv-7"]); // R6: no lot, count or stock
  });

  it("opens a closed one as it is, without reopening it (C5)", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    await closeInvoice(deps, close);
    const r = await openInvoice(deps.records, { ...open, invoiceNumber: "88213", by: "Cy" });
    expect(r).toMatchObject({ existed: true, receipt: { status: "closed" } });
    expect(deps.records.lots.get(LOT1)?.status).toBe("closed");
    expect(deps.records.receipts.get(RECEIPT)!.history.map((h) => h.what)).toEqual(["close"]);
  });

  it("needs the invoice number, a real date and a staff name", async () => {
    const deps = memoryDeps();
    await expect(openInvoice(deps.records, { ...open, invoiceNumber: " " })).rejects.toThrow(ReceivingError);
    await expect(openInvoice(deps.records, { ...open, invoiceDate: "12/14/2026" })).rejects.toThrow(/date/);
    await expect(openInvoice(deps.records, { ...open, invoiceDate: "" })).rejects.toThrow(/date/);
    await expect(openInvoice(deps.records, { ...open, by: "" })).rejects.toThrow(/staff/);
  });
});

describe("R1 and R3: a count changes stock by its quantity once, however often it is retried", () => {
  it("a clean save posts the count, adds its quantity and makes the lot with the cost", async () => {
    const deps = await setup();
    const { count, lot, offer } = await saveCount(deps, input());
    expect(count.status).toBe("posted");
    expect(lot).toMatchObject({ handle: LOT1, quantityReceived: 6, enteredCost: { amount: "2.50" }, unitCostPaid: { amount: "2.50" }, status: "open" });
    expect(deps.inventory.onHandByItem.get("1001")).toBe(10);
    expect(deps.ledger.entries.get("rc-a1")?.status).toBe("confirmed");
    expect(offer).toBe("created");
    expect(deps.records.offers.get("acme-wholesale--d8123")).toMatchObject({ unitCost: { amount: "2.50" }, priceDate: "2026-12-10", priceSource: "invoice" });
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
        expect(deps.records.offers.get("acme-wholesale--d8123")?.unitCost.amount).toBe("2.50");
        expectR3(deps);
        expectR5(deps);
        expectLedgerFirst(deps);
      }
    }
  });

  it("Retry on a pending count sends it exactly as first saved", async () => {
    const deps = await setup();
    deps.faults.failAt(3, "before"); // lot, count, then the ledger write fails
    await expect(saveCount(deps, input())).rejects.toThrow(/Injected/);
    const count = deps.records.counts.get("rc-a1")!;
    expect(count.status).toBe("pending");
    await saveCount(deps, retryInput(count, deps.records.lots.get(LOT1)!, "2026-12-15"));
    expect(deps.inventory.onHandByItem.get("1001")).toBe(10);
  });

  it("refuses a count handle reused for a different count, counts of 0, and a first count with no cost", async () => {
    const deps = await setup();
    await expect(saveCount(deps, input({ cost: undefined }))).rejects.toThrow(/cost/);
    await expect(saveCount(deps, input({ cost: "2.5" }))).rejects.toThrow(ReceivingError);
    await expect(saveCount(deps, input({ quantity: 0 }))).rejects.toThrow(ReceivingError);
    await saveCount(deps, input());
    await expect(saveCount(deps, input({ quantity: 7 }))).rejects.toThrow(ReceivingError);
  });
});

describe("C4: one lot per product per invoice, every lot and count on one receipt", () => {
  it("the same product in several boxes, by several people, with retries: one lot, counts add up", async () => {
    const deps = await setup({ "1001": 0 });
    await saveCount(deps, input({ countHandle: "rc-a1", quantity: 6 }));
    deps.faults.failAt(4, "after");
    await expect(saveCount(deps, input({ countHandle: "rc-b1", quantity: 4, enteredBy: "Ben", cost: undefined }))).rejects.toThrow(/Injected/);
    await saveCount(deps, input({ countHandle: "rc-b1", quantity: 4, enteredBy: "Ben", cost: undefined }));
    await saveCount(deps, input({ countHandle: "rc-c1", quantity: 2, enteredBy: "Cy" }));
    expect([...deps.records.lots.keys()]).toEqual([LOT1]);
    expect(deps.records.lots.get(LOT1)).toMatchObject({ quantityReceived: 12, receivedBy: "Ana" });
    expect([...deps.records.counts.values()].map((c) => [c.handle, c.enteredBy, c.quantity])).toEqual([
      ["rc-a1", "Ana", 6],
      ["rc-b1", "Ben", 4],
      ["rc-c1", "Cy", 2],
    ]);
    expect(deps.inventory.onHandByItem.get("1001")).toBe(12);
    expectC4(deps);
  });

  it("the same product on another invoice gets its own lot", async () => {
    const deps = await setup();
    deps.records.receipts.set("receipt-acme-wholesale-88214", acmeReceipt({ handle: "receipt-acme-wholesale-88214", invoiceNumber: "88214" }));
    await saveCount(deps, input());
    await saveCount(deps, input({ receiptHandle: "receipt-acme-wholesale-88214", countHandle: "rc-z1" }));
    expect(deps.records.lots.size).toBe(2);
    expectC4(deps);
  });

  it("a changed cost updates the lot and the offer, and is logged once however often it is retried", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    const changed = input({ countHandle: "rc-b1", quantity: 2, cost: "2.60", enteredBy: "Ben" });
    deps.faults.failAt(2, "before"); // the cost is logged, then the lot write fails
    await expect(saveCount(deps, changed)).rejects.toThrow(/Injected/);
    await saveCount(deps, changed);
    await saveCount(deps, changed);
    expect(deps.records.lots.get(LOT1)).toMatchObject({ enteredCost: { amount: "2.60" }, unitCostPaid: { amount: "2.60" }, quantityReceived: 8 });
    expect(deps.records.offers.get("acme-wholesale--d8123")?.unitCost.amount).toBe("2.60");
    const costs = deps.records.receipts.get(RECEIPT)!.history.filter((h) => h.what === "cost");
    expect(costs).toEqual([{ what: "cost", lotHandle: LOT1, old: "2.50", new: "2.60", by: "Ben", at: changed.enteredAt }]);
  });

  it("a count with no cost keeps the lot's cost at that moment, even one changed since the panel opened (decided Dec 22)", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    await changeCost(deps, { receiptHandle: RECEIPT, lotHandle: LOT1, cost: "2.75", by: "Ben", at: "2026-12-15T16:00:00Z" });
    await saveCount(deps, input({ countHandle: "rc-b1", quantity: 4, cost: undefined }));
    expect(deps.records.lots.get(LOT1)).toMatchObject({ enteredCost: { amount: "2.75" }, quantityReceived: 10 });
    expect(deps.records.receipts.get(RECEIPT)!.history.filter((h) => h.what === "cost")).toHaveLength(1);
  });

  it("changeCost without a count does the same, and never changes stock", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    const before = deps.inventory.applied.length;
    const r = await changeCost(deps, { receiptHandle: RECEIPT, lotHandle: LOT1, cost: "2.40", by: "Cy", at: "t" });
    expect(r.lot.enteredCost?.amount).toBe("2.40");
    expect(deps.inventory.applied.length).toBe(before);
    await expect(changeCost(deps, { receiptHandle: RECEIPT, lotHandle: LOT2, cost: "1.00", by: "Cy", at: "t" })).rejects.toThrow(ReceivingError);
  });
});

describe("O2: a count never overwrites a newer offer price", () => {
  it("leaves an offer dated after the invoice alone", async () => {
    const deps = await setup();
    deps.records.offers.set("acme-wholesale--d8123", {
      handle: "acme-wholesale--d8123",
      itemId: "1001",
      distributorHandle: "acme-wholesale",
      vendorItemId: "D8123",
      unitCost: { amount: "2.10", currencyCode: "USD" },
      packSize: 1,
      priceSource: "website",
      priceDate: "2026-12-12",
      status: "active",
    });
    const r = await saveCount(deps, input());
    expect(r.offer).toBe("older");
    expect(deps.records.offers.get("acme-wholesale--d8123")?.unitCost.amount).toBe("2.10");
  });
});

describe("O1: a count goes to the offer the product already has", () => {
  it("uses the offer's handle even when the offer learned its item code later", async () => {
    const deps = await setup();
    const handle = "acme-wholesale--v1001";
    deps.records.offers.set(handle, {
      handle,
      itemId: "1001",
      distributorHandle: "acme-wholesale",
      vendorItemId: "D8123",
      unitCost: { amount: "2.10", currencyCode: "USD" },
      packSize: 1,
      priceSource: "invoice",
      priceDate: "2026-11-01",
      status: "active",
    });
    const r = await saveCount(deps, input({ offerHandle: handle }));
    expect(r.offer).toBe("written");
    expect(r.lot.offerHandle).toBe(handle);
    expect([...deps.records.offers.keys()]).toEqual([handle]);
  });

  it("refuses another distributor's offer", async () => {
    const deps = await setup();
    await expect(saveCount(deps, input({ offerHandle: "northside--d8123" }))).rejects.toThrow(/distributor/);
  });
});

describe("Free goods (decided Dec 18): received at $0, never change an offer", () => {
  const paidOffer = {
    handle: "acme-wholesale--d8123",
    itemId: "1001",
    distributorHandle: "acme-wholesale",
    vendorItemId: "D8123",
    unitCost: { amount: "2.10", currencyCode: "USD" as const },
    packSize: 1,
    priceSource: "invoice" as const,
    priceDate: "2026-12-01",
    status: "active" as const,
  };

  it("a $0 count adds stock and a $0 lot, and leaves the offer's cost alone", async () => {
    const deps = await setup();
    deps.records.offers.set(paidOffer.handle, paidOffer);
    const r = await saveCount(deps, input({ cost: "0.00" }));
    expect(r.offer).toBe("free");
    expect(r.lot).toMatchObject({ quantityReceived: 6, unitCostPaid: { amount: "0.00" } });
    expect(toMicros(r.lot.unitCostPaid!.amount)).toBe(0n);
    expect(deps.inventory.onHandByItem.get("1001")).toBe(10);
    expect(deps.records.offers.get(paidOffer.handle)?.unitCost.amount).toBe("2.10");
  });

  it("a cost changed to $0 leaves the offer at the paid price", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    const r = await changeCost(deps, { receiptHandle: RECEIPT, lotHandle: LOT1, cost: "0.00", by: "Cy", at: "t" });
    expect(r.offer).toBe("free");
    expect(deps.records.offers.get("acme-wholesale--d8123")?.unitCost.amount).toBe("2.50");
  });

  it("at Close a $0 lot takes no freight, and the paid lots still add up (C6)", async () => {
    const deps = await setup({ "1001": 0, "1002": 0 });
    await saveCount(deps, input({ quantity: 12 }));
    await saveCount(deps, input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", quantity: 6, cost: "0.00" }));
    const r = await closeInvoice(deps, close);
    if (!r.ok) throw new Error(r.reason);
    expect(toMicros(deps.records.lots.get(LOT2)!.unitCostPaid!.amount)).toBe(0n);
    expect(deps.records.lots.get(LOT1)?.unitCostPaid?.amount).toBe("2.95");
    expect(deps.records.offers.get("acme-wholesale--n440")).toBeUndefined();
    expect(r.summary).toMatchObject({ subtotal: "30.00", total: "35.40", units: 18 });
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

  it("is only entered before the product's first count on this invoice", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    await expect(saveCount(deps, input({ countHandle: "rc-b1", shelfCount: 3 }))).rejects.toThrow(/first count/);
  });
});

describe("mistyped counts are fixed with a correction count", () => {
  it("lowers stock by the correction, once, and the lot follows (R2, R5)", async () => {
    const deps = await setup({ "1001": 0 });
    await saveCount(deps, input({ quantity: 60 }));
    const fix = input({ countHandle: "rc-fix", kind: "correction", quantity: -54, corrects: "rc-a1", enteredBy: "Ben", cost: undefined });
    await saveCount(deps, fix);
    await saveCount(deps, fix);
    expect(deps.inventory.onHandByItem.get("1001")).toBe(6);
    expect(deps.records.lots.get(LOT1)?.quantityReceived).toBe(6);
    expect(deps.inventory.applied.at(-1)).toMatchObject({ reason: "correction", delta: -54, referenceId: "rc-fix" });
  });

  it("can't take a lot below zero, or correct a product with no count", async () => {
    const deps = await setup();
    await expect(saveCount(deps, input({ kind: "correction", quantity: -1, corrects: "rc-x" }))).rejects.toThrow(/no count/);
    await saveCount(deps, input({ quantity: 6 }));
    await expect(
      saveCount(deps, input({ countHandle: "rc-fix", kind: "correction", quantity: -7, corrects: "rc-a1" })),
    ).rejects.toThrow(ReceivingError);
  });
});

describe("C5: a closed invoice is completed, not locked; edits after close are logged; Close and Reopen change no stock", () => {
  it("saves a count, a correction and a cost change on a closed invoice, each logged once with old and new values, who and when", async () => {
    const deps = await setup({ "1001": 0, "1002": 0 });
    await saveCount(deps, input({ quantity: 12 }));
    await saveCount(deps, input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", quantity: 6, cost: "4.00" }));
    expect((await closeInvoice(deps, close)).ok).toBe(true);

    // A late box of a product already on the invoice, retried.
    const late = input({ countHandle: "rc-late", quantity: 3, enteredBy: "Dee", enteredAt: "2026-12-18T09:00:00Z" });
    await saveCount(deps, late);
    await saveCount(deps, late);
    // A mistyped count fixed after close.
    const fix = input({ countHandle: "rc-fix", kind: "correction", quantity: -2, corrects: "rc-late", cost: undefined, enteredBy: "Eve", enteredAt: "2026-12-18T09:05:00Z" });
    await saveCount(deps, fix);
    await saveCount(deps, fix);
    // A cost fixed after close, retried.
    const cost = { receiptHandle: RECEIPT, lotHandle: LOT2, cost: "3.80", by: "Fay", at: "2026-12-18T09:10:00Z" };
    await changeCost(deps, cost);
    await changeCost(deps, cost);

    expect(deps.inventory.onHandByItem.get("1001")).toBe(13);
    const receipt = deps.records.receipts.get(RECEIPT)!;
    expect(receipt.status).toBe("closed");
    expect(receipt.history.slice(1)).toEqual([
      { what: "count", lotHandle: LOT1, countHandle: "rc-late", kind: "count", old: 12, new: 15, by: "Dee", at: "2026-12-18T09:00:00Z" },
      { what: "count", lotHandle: LOT1, countHandle: "rc-fix", kind: "correction", old: 15, new: 13, by: "Eve", at: "2026-12-18T09:05:00Z" },
      { what: "cost", lotHandle: LOT2, old: "4.00", new: "3.80", by: "Fay", at: "2026-12-18T09:10:00Z" },
    ]);
    expect(deps.records.lots.get(LOT1)?.status).toBe("closed");
    // C6 still holds after the edits: freight is spread again over what the invoice now has.
    const lots = [...deps.records.lots.values()];
    const subtotal = lots.reduce((s, l) => s + BigInt(l.quantityReceived) * toMicros(l.enteredCost!.amount), 0n);
    const paid = lots.reduce((s, l) => s + BigInt(l.quantityReceived) * toMicros(l.unitCostPaid!.amount), 0n);
    const units = lots.reduce((s, l) => s + l.quantityReceived, 0);
    const diff = paid - (subtotal + toMicros("5.40"));
    expect(diff < 0n ? -diff : diff).toBeLessThanOrEqual(BigInt(units) * 5000n);
    expect(deps.records.offers.get("acme-wholesale--n440")?.unitCost.amount).toBe(deps.records.lots.get(LOT2)?.unitCostPaid?.amount);
    expectR3(deps);
    expectR5(deps);
  });

  it("a product first counted after close gets a closed lot, logged from 0", async () => {
    const deps = await setup({ "1001": 0, "1002": 0 });
    await saveCount(deps, input());
    await closeInvoice(deps, close);
    await saveCount(deps, input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", quantity: 4, cost: "4.00", enteredBy: "Dee" }));
    expect(deps.records.lots.get(LOT2)).toMatchObject({ status: "closed", quantityReceived: 4 });
    expect(deps.records.receipts.get(RECEIPT)!.history.at(-1)).toMatchObject({ what: "count", lotHandle: LOT2, old: 0, new: 4, by: "Dee" });
  });

  it("changing freight or the discount on a closed invoice is allowed and logged with the values it replaces", async () => {
    const deps = await setup();
    await saveCount(deps, input({ quantity: 10 }));
    await closeInvoice(deps, close);
    const r = await closeInvoice(deps, { ...close, freight: "0.00", invoiceDiscount: "2.50", by: "Gus", at: "t2" });
    expect(r).toMatchObject({ ok: true, changed: true });
    const receipt = deps.records.receipts.get(RECEIPT)!;
    expect(receipt).toMatchObject({ status: "closed", freight: { amount: "0.00" }, invoiceDiscount: { amount: "2.50" }, closedBy: "Gus" });
    expect(receipt.history.at(-1)).toEqual({
      what: "close",
      freight: "0.00",
      invoiceDiscount: "2.50",
      previous: { freight: "5.40", invoiceDiscount: "0.00" },
      by: "Gus",
      at: "t2",
    });
    expect(deps.records.lots.get(LOT1)?.unitCostPaid?.amount).toBe("2.25");
  });

  it("an edit after close killed at every write, then retried: logged once, same result as a clean run", async () => {
    const prepare = async (deps: Deps) => {
      await saveCount(deps, input({ quantity: 12 }));
      await saveCount(deps, input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", quantity: 6, cost: "4.00" }));
      await closeInvoice(deps, close);
    };
    const late = input({ countHandle: "rc-late", quantity: 3, cost: "2.40", enteredBy: "Dee" });
    const clean = await setup();
    await prepare(clean);
    await saveCount(clean, late);
    const n = await writesFor((deps) => saveCount(deps, late), prepare);
    for (const mode of modes) {
      for (let k = 1; k <= n; k++) {
        const deps = await setup();
        await prepare(deps);
        deps.faults.failAt(k, mode);
        await expect(saveCount(deps, late)).rejects.toThrow(/Injected/);
        deps.faults.clear();
        await saveCount(deps, late);
        expect([...deps.records.lots.values()], `${mode} write ${k}`).toEqual([...clean.records.lots.values()]);
        expect(deps.records.receipts.get(RECEIPT)!.history, `${mode} write ${k}`).toEqual(clean.records.receipts.get(RECEIPT)!.history);
        expect(deps.inventory.onHandByItem.get("1001")).toBe(clean.inventory.onHandByItem.get("1001"));
      }
    }
  });

  it("refuses Close without the confirmation, and while a count is pending", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    deps.faults.failAt(3, "before");
    await expect(saveCount(deps, input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", cost: "4.00" }))).rejects.toThrow(/Injected/);
    expect(await closeInvoice(deps, { ...close, confirmed: false })).toMatchObject({ ok: false });
    expect(await closeInvoice(deps, close)).toMatchObject({ ok: false, pendingCounts: ["rc-b1"] });
    expect(deps.records.receipts.get(RECEIPT)?.status).toBe("open");
    await saveCount(deps, input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", cost: "4.00" }));
    expect((await closeInvoice(deps, close)).ok).toBe(true);
  });

  it("Close and Reopen, repeated and killed part way, never change stock", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    const stock = JSON.stringify(deps.inventory.applied);
    for (let k = 1; k <= 4; k++) {
      deps.faults.failAt(k, "after");
      await closeInvoice(deps, close).catch(() => undefined);
      await closeInvoice(deps, close);
      deps.faults.failAt(k, "before");
      await reopenInvoice(deps.records, { receiptHandle: RECEIPT, by: "Cy", at: "t" }).catch(() => undefined);
      await reopenInvoice(deps.records, { receiptHandle: RECEIPT, by: "Cy", at: "t" });
    }
    deps.faults.clear();
    expect(JSON.stringify(deps.inventory.applied)).toBe(stock);
    expect(deps.faults.events.filter((e) => e.startsWith("inventory:"))).toHaveLength(1);
  });
});

describe("C6: Close spreads freight and the invoice discount by value", () => {
  it("sets each lot's unit cost and the offers, closes lots and receipt, and logs it", async () => {
    const deps = await setup({ "1001": 0, "1002": 0 });
    await saveCount(deps, input({ quantity: 12 }));
    await saveCount(deps, input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", quantity: 6, cost: "4.00" }));
    const r = await closeInvoice(deps, close);
    if (!r.ok) throw new Error(r.reason);
    expect(deps.records.lots.get(LOT1)).toMatchObject({ enteredCost: { amount: "2.50" }, unitCostPaid: { amount: "2.75" }, status: "closed" });
    expect(deps.records.lots.get(LOT2)).toMatchObject({ enteredCost: { amount: "4.00" }, unitCostPaid: { amount: "4.40" }, status: "closed" });
    expect(deps.records.offers.get("acme-wholesale--d8123")?.unitCost.amount).toBe("2.75");
    expect(deps.records.receipts.get(RECEIPT)).toMatchObject({ status: "closed", closedBy: "Ben", freight: { amount: "5.40" } });
    expect(r.summary).toMatchObject({ subtotal: "54.00", total: "59.40", units: 18 });
  });

  it("closing again with the same values writes nothing", async () => {
    const deps = await setup();
    await saveCount(deps, input());
    await closeInvoice(deps, close);
    const writes = deps.faults.writeCount;
    const again = await closeInvoice(deps, close);
    expect(again).toMatchObject({ ok: true, changed: false });
    expect(deps.faults.writeCount).toBe(writes);
    expect(deps.records.receipts.get(RECEIPT)!.history.filter((h) => h.what === "close")).toHaveLength(1);
  });

  it("killed at every write, then pressed again: the same result as a clean Close", async () => {
    const prepare = async (deps: Deps) => {
      await saveCount(deps, input({ quantity: 12 }));
      await saveCount(deps, input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", quantity: 6, cost: "4.00" }));
    };
    const clean = await setup();
    await prepare(clean);
    await closeInvoice(clean, close);
    const n = await writesFor((deps) => closeInvoice(deps, close), prepare);
    for (const mode of modes) {
      for (let k = 1; k <= n; k++) {
        const deps = await setup();
        await prepare(deps);
        deps.faults.failAt(k, mode);
        await expect(closeInvoice(deps, close)).rejects.toThrow(/Injected/);
        await closeInvoice(deps, close);
        expect([...deps.records.lots.values()], `${mode} write ${k}`).toEqual([...clean.records.lots.values()]);
        expect(deps.records.receipts.get(RECEIPT)).toEqual(clean.records.receipts.get(RECEIPT));
      }
    }
  });

  it("re-closing after Reopen spreads the new values from the entered costs", async () => {
    const deps = await setup();
    await saveCount(deps, input({ quantity: 10 }));
    await closeInvoice(deps, close);
    await reopenInvoice(deps.records, { receiptHandle: RECEIPT, by: "Cy", at: "t" });
    await closeInvoice(deps, { ...close, freight: "0.00", invoiceDiscount: "2.50" });
    expect(deps.records.lots.get(LOT1)?.unitCostPaid?.amount).toBe("2.25");
    expect(deps.records.receipts.get(RECEIPT)!.history.map((h) => h.what)).toEqual(["close", "reopen", "close"]);
  });

  it("over random lots, freight and discounts the lots add up to the invoice, within half a cent per unit (property)", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const rand = seeded(seed);
      const deps = await setup({});
      const products = 1 + Math.floor(rand() * 8);
      for (let p = 0; p < products; p++) {
        const cost = (0.25 + rand() * 40).toFixed(2);
        const qty = 1 + Math.floor(rand() * 60);
        await saveCount(deps, input({ itemId: String(2000 + p), vendorItemId: undefined, countHandle: `rc-${p}`, quantity: qty, cost }));
      }
      const lots = [...deps.records.lots.values()];
      const subtotal = lots.reduce((s, l) => s + BigInt(l.quantityReceived) * toMicros(l.enteredCost!.amount), 0n);
      const freight = (rand() * 30).toFixed(2);
      const discount = rand() < 0.4 ? (rand() * Number(subtotal / 1_000_000n) * 0.2).toFixed(2) : "0.00";
      const r = await closeInvoice(deps, { ...close, freight, invoiceDiscount: discount });
      if (!r.ok) throw new Error(`seed ${seed}: ${r.reason}`);
      const want = subtotal + toMicros(freight) - toMicros(discount);
      let got = 0n;
      let units = 0n;
      for (const lot of deps.records.lots.values()) {
        got += BigInt(lot.quantityReceived) * toMicros(lot.unitCostPaid!.amount);
        units += BigInt(lot.quantityReceived);
      }
      const diff = got > want ? got - want : want - got;
      expect(diff <= units * 5_000n, `seed ${seed}: off by ${diff} micros over ${units} units`).toBe(true);
      const writes = deps.faults.writeCount;
      await closeInvoice(deps, { ...close, freight, invoiceDiscount: discount });
      expect(deps.faults.writeCount).toBe(writes);
    }
  });
});

describe("R2: receiving's call log holds only allowed stock changes", () => {
  it("every change is a count, a correction count or a shelf count, tied to its record", async () => {
    const deps = await setup({ "1001": 4, "1002": 10 });
    await saveCount(deps, input({ shelfCount: 2 }));
    await saveCount(deps, input({ countHandle: "rc-a2", quantity: 50 }));
    await saveCount(deps, input({ countHandle: "rc-a3", kind: "correction", quantity: -44, corrects: "rc-a2" }));
    await saveCount(deps, input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", shelfCount: 12, cost: "4.00" }));
    await closeInvoice(deps, close);
    await reopenInvoice(deps.records, { receiptHandle: RECEIPT, by: "Cy", at: "t" });
    for (const a of deps.inventory.applied) {
      const isCount = a.idempotencyKey.startsWith("rc-") && deps.records.counts.has(a.referenceId);
      const isShelf = a.idempotencyKey === `count-${a.referenceId}` && deps.records.lots.has(a.referenceId);
      expect(isCount || isShelf, a.idempotencyKey).toBe(true);
      if (isCount) expect(a.reason).toBe(a.delta > 0 ? "received" : "correction");
      if (isShelf) expect(a.reason).toBe(a.delta > 0 ? "correction" : "shrinkage");
    }
    // Two shelf counts, three counts and one correction.
    expect(deps.inventory.applied).toHaveLength(6);
  });
});

describe("R5 and C4 over random sequences of counts, corrections, cost changes and failures (property)", () => {
  it("after every step each product has one lot, and received = the sum of posted counts", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rand = seeded(seed);
      const deps = await setup({ "1001": 0, "1002": 0 });
      const posted: { handle: string; item: string; left: number }[] = [];
      let next = 0;
      // A save killed part way can leave its lot behind its counts until the next save of that product or a retry.
      const behind = new Set<string>();
      for (let step = 0; step < 30; step++) {
        let item = rand() < 0.5 ? "1001" : "1002";
        const r = rand();
        if (rand() < 0.15) deps.faults.failAt(1 + Math.floor(rand() * 6), rand() < 0.5 ? "before" : "after");
        try {
          if (r < 0.2 && posted.some((p) => p.left > 0)) {
            const open = posted.filter((p) => p.left > 0);
            const target = open[Math.floor(rand() * open.length)]!;
            const take = 1 + Math.floor(rand() * target.left);
            item = target.item;
            target.left -= take; // a correction left pending still counts against its count
            await saveCount(deps, input({ itemId: item, countHandle: `rc-${next++}`, kind: "correction", quantity: -take, corrects: target.handle, cost: undefined }));
          } else {
            const handle = `rc-${next++}`;
            const quantity = 1 + Math.floor(rand() * 5);
            const cost = rand() < 0.2 ? "3.10" : item === "1001" ? "2.50" : "4.00";
            await saveCount(deps, input({ itemId: item, vendorItemId: undefined, countHandle: handle, quantity, cost }));
            posted.push({ handle, item, left: quantity });
          }
          behind.delete(lotHandle("acme-wholesale", "88213", item));
        } catch (e) {
          if (!(e instanceof Error) || !/Injected/.test(e.message)) throw e;
          behind.add(lotHandle("acme-wholesale", "88213", item));
        }
        deps.faults.clear();
        expectR3(deps);
        expectC4(deps);
        for (const lot of deps.records.lots.values()) {
          const sum = [...deps.records.counts.values()].filter((c) => c.lotHandle === lot.handle && c.status === "posted").reduce((s, c) => s + c.quantity, 0);
          if (!behind.has(lot.handle)) expect(lot.quantityReceived, `seed ${seed} step ${step}`).toBe(sum);
          expect(lot.quantityReceived).toBeGreaterThanOrEqual(0);
        }
      }
      // Settle: retry anything left pending, then every lot is exactly on the rule.
      for (const c of [...deps.records.counts.values()].filter((c) => c.status === "pending")) {
        await saveCount(deps, retryInput(c, deps.records.lots.get(c.lotHandle)!, "2026-12-15"));
      }
      for (const lot of deps.records.lots.values()) await refreshLot(deps, { receiptHandle: RECEIPT, lotHandle: lot.handle });
      expectR5(deps);
      expectLedgerFirst(deps);
    }
  });
});
