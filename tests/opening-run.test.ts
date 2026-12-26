import { describe, expect, it } from "vitest";
import { ledgerUnits, recordEvent } from "@zei-ops/core";
import { MemoryLedgerRepo } from "../packages/core/src/testing/ledgerMemory";
import { advance, canDiscard, canStart, confirmRun, newRun, retryRun, type OpeningData, type OpeningDeps, type OpeningRun } from "../apps/shopify-admin/app/openingRun";

/**
 * A fake Shopify that runs bulk queries and bulk mutations in memory, and
 * logs every operation, so the whole opening run can be checked end to end:
 * R7 (no inventory change, opening lots that add up to on-hand, a re-run
 * creates nothing new) and resuming after a stop.
 */
interface Variant {
  itemId: string;
  onHand: number | null;
  cost: string | null;
  lots: string[];
}

function fakeShopify(variants: Variant[], offers: { itemId: string; cost: string; date: string }[] = []) {
  const lots = new Map<string, { id: string; fields: Record<string, string> }>();
  const distributors = new Map<string, string>();
  const costs = new Map(variants.map((v) => [v.itemId, v.cost]));
  const ops: string[] = [];
  const jobs = new Map<string, { status: string; result: object[]; polls: number }>();
  const uploads = new Map<string, string>();
  let nextId = 1000;
  let failNextJob = false;
  /** Lots Shopify refuses, by handle. */
  const refuse = new Set<string>();
  const gid = (t: string, n: string | number) => `gid://shopify/${t}/${n}`;
  const job = (result: object[]) => {
    const id = gid("BulkOperation", nextId++);
    jobs.set(id, { status: failNextJob ? "FAILED" : "COMPLETED", result, polls: 0 });
    failNextJob = false;
    return id;
  };

  const runQuery = (q: string): object[] => {
    if (q.includes("inventoryLevel"))
      return variants.map((v) => ({
        id: gid("ProductVariant", v.itemId),
        inventoryItem: {
          id: gid("InventoryItem", v.itemId),
          tracked: v.onHand !== null,
          unitCost: costs.get(v.itemId) ? { amount: costs.get(v.itemId) } : null,
          inventoryLevel: v.onHand === null ? null : { quantities: [{ name: "on_hand", quantity: v.onHand }] },
        },
        lots: v.lots.length ? { value: JSON.stringify(v.lots) } : null,
      }));
    if (q.includes("supplier_offer"))
      return offers.map((o, i) => ({
        id: gid("Metaobject", `o${i}`),
        fields: [
          { key: "variant", value: gid("ProductVariant", o.itemId) },
          { key: "unit_cost", value: JSON.stringify({ amount: o.cost, currency_code: "USD" }) },
          { key: "price_date", value: o.date },
          { key: "status", value: "active" },
        ],
      }));
    if (q.includes(`type: "receiving_lot"`)) return [...lots].map(([handle, l]) => ({ id: l.id, handle, fields: Object.entries(l.fields).map(([key, value]) => ({ key, value })) }));
    return variants.map((v) => ({ id: gid("ProductVariant", v.itemId), lots: v.lots.length ? { value: JSON.stringify(v.lots) } : null }));
  };

  const runMutation = (m: string, line: any, n: number): object => {
    if (m.includes("metaobjectUpsert")) {
      const handle = line.handle.handle;
      if (refuse.has(handle)) return { data: { metaobjectUpsert: { metaobject: null, userErrors: [{ message: "refused" }] } }, __lineNumber: n };
      const existing = lots.get(handle);
      const id = existing?.id ?? gid("Metaobject", nextId++);
      lots.set(handle, { id, fields: Object.fromEntries(line.metaobject.fields.map((f: any) => [f.key, f.value])) });
      return { data: { metaobjectUpsert: { metaobject: { id, handle }, userErrors: [] } }, __lineNumber: n };
    }
    if (m.includes("metafieldsSet")) {
      const mf = line.metafields[0];
      const v = variants.find((x) => gid("ProductVariant", x.itemId) === mf.ownerId)!;
      v.lots = JSON.parse(mf.value);
      return { data: { metafieldsSet: { metafields: [{ id: "x" }], userErrors: [] } }, __lineNumber: n };
    }
    if (m.includes("inventoryItemUpdate")) {
      costs.set(line.id.split("/").pop(), line.input.cost);
      return { data: { inventoryItemUpdate: { inventoryItem: { id: line.id }, userErrors: [] } }, __lineNumber: n };
    }
    throw new Error(`unexpected bulk mutation ${m}`);
  };

  const graphql = async (query: string, variables?: any) => {
    const name = /(?:mutation|query)\s+(\w+)/.exec(query)?.[1] ?? "?";
    ops.push(name);
    if (query.includes("bulkOperationRunQuery")) return { bulkOperationRunQuery: { bulkOperation: { id: job(runQuery(variables.query)), status: "CREATED" }, userErrors: [] } };
    if (query.includes("stagedUploadsCreate"))
      return { stagedUploadsCreate: { stagedTargets: [{ url: "https://upload.test/", parameters: [{ name: "key", value: `tmp/${nextId++}.jsonl` }] }], userErrors: [] } };
    if (query.includes("bulkOperationRunMutation")) {
      ops.push(`bulk:${/(?:mutation)\s+(\w+)/.exec(variables.mutation)?.[1]}`);
      const lines = uploads.get(variables.path)!.trim().split("\n").map((l) => JSON.parse(l));
      if (variables.client.length < 10) throw new Error("clientIdentifier too short");
      const willFail = failNextJob;
      const result = willFail ? [] : lines.map((l, i) => runMutation(variables.mutation, l, i));
      return { bulkOperationRunMutation: { bulkOperation: { id: job(result), status: "CREATED" }, userErrors: [] } };
    }
    if (query.includes("bulkOperation(id")) {
      const j = jobs.get(variables.id)!;
      j.polls++;
      const status = j.polls === 1 ? "RUNNING" : j.status;
      return { bulkOperation: { id: variables.id, status, errorCode: status === "FAILED" ? "INTERNAL_SERVER_ERROR" : null, objectCount: j.result.length, url: status === "COMPLETED" && j.result.length ? `https://result.test/${variables.id}` : null, partialDataUrl: null } };
    }
    if (query.includes("metaobjectUpsert")) {
      const id = distributors.get(variables.handle.handle) ?? gid("Metaobject", nextId++);
      distributors.set(variables.handle.handle, id);
      return { metaobjectUpsert: { metaobject: { id, handle: variables.handle.handle }, userErrors: [] } };
    }
    if (query.includes('type: "distributor"')) return { metaobjects: { nodes: [{ id: gid("Metaobject", 71), handle: "acme-wholesale", name: { value: "Acme Wholesale" } }], pageInfo: { hasNextPage: false } } };
    throw new Error(`unexpected call ${name}`);
  };

  const fetcher: OpeningDeps["fetcher"] = async (url, init) => {
    if (init?.method === "POST") {
      uploads.set(init.body!.get("key") as string, await (init.body!.get("file") as Blob).text());
      return { ok: true, status: 201, text: async () => "" };
    }
    const id = url.replace("https://result.test/", "");
    return { ok: true, status: 200, text: async () => jobs.get(id)!.result.map((l) => JSON.stringify(l)).join("\n") + "\n" };
  };

  return { graphql, fetcher, ops, lots, costs, variants, refuse, failNext: () => (failNextJob = true) };
}

const variants = (): Variant[] => [
  { itemId: "1", onHand: 5, cost: "2.50", lots: [] },
  { itemId: "2", onHand: 3, cost: null, lots: ["gid://shopify/Metaobject/9"] },
  { itemId: "3", onHand: 2, cost: null, lots: [] },
  { itemId: "4", onHand: 0, cost: "1.00", lots: [] },
  { itemId: "5", onHand: null, cost: "1.00", lots: [] },
  { itemId: "6", onHand: -2, cost: "1.00", lots: [] },
];
const INVENTORY_QTY = /inventoryAdjust|inventorySet|inventoryMove|inventoryActivate|Quantities/i;

async function drive(run: OpeningRun, data: OpeningData, deps: OpeningDeps, max = 200) {
  for (let n = 0; n < max && run.status === "working"; n++) ({ run, data } = await advance(run, data, deps));
  return { run, data };
}

function setup(store = fakeShopify(variants(), [{ itemId: "2", cost: "1.75", date: "2026-11-01" }]), ledger = new MemoryLedgerRepo()) {
  let pullStart: string | null = null;
  const deps: OpeningDeps = {
    graphql: store.graphql,
    fetcher: store.fetcher,
    ledger,
    startPull: async (at) => ({ startedAt: (pullStart ??= at) }),
    locationId: async () => "gid://shopify/Location/1",
    chunkSize: 2,
  };
  return { store, ledger, deps };
}

describe("the opening run", () => {
  it("reads, waits for a go-ahead, then writes one opening lot per product with stock and starts the ledger (R7)", async () => {
    const { store, ledger, deps } = setup();
    let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
    ({ run, data } = await drive(run, data, deps));
    expect(run.phase).toBe("review");
    expect(run.status).toBe("waiting");
    expect(run.summary).toMatchObject({ lotsPlanned: 3, units: 10, byCostBasis: { shopify_cost: 1, offer: 1, pending: 1 } });
    expect(store.lots.size).toBe(0); // nothing written before the go-ahead
    expect(store.ops.some((o) => o.startsWith("bulk:"))).toBe(false);

    run = confirmRun(run, "Test Person", "2027-01-02T08:05:00.000Z");
    ({ run, data } = await drive(run, data, deps));
    expect(run.status).toBe("done");
    expect(run.failures).toEqual([]);
    expect([...store.lots.keys()].sort()).toEqual(["opening-1", "opening-2", "opening-3"]);
    expect(store.lots.get("opening-1")!.fields).toMatchObject({ quantity_received: "5", source: "opening", status: "closed", cost_basis: "shopify_cost" });
    expect(store.lots.get("opening-3")!.fields.cost_basis).toBe("pending");
    // Lists: the opening lot goes last, after what was there.
    expect(store.variants[1]!.lots).toEqual(["gid://shopify/Metaobject/9", store.lots.get("opening-2")!.id]);
    expect(store.variants[0]!.lots).toEqual([store.lots.get("opening-1")!.id]);
    expect(store.variants[3]!.lots).toEqual([]);
    // Cost per item: only the product whose cost came from an offer.
    expect(store.costs.get("2")).toBe("1.75");
    expect(store.costs.get("3")).toBe(null);
    expect(store.costs.get("1")).toBe("2.50");
    // Ledger: balances equal on-hand, and Shopify's own cost counts as written.
    expect((await ledger.load("1"))!.lots[0]).toMatchObject({ left: 5, unitCost: "2.50", opening: true });
    expect((await ledger.load("3"))!.lots[0]).toMatchObject({ left: 2, unitCost: null });
    expect((await ledger.load("1"))!.costWritten).toBe("2.50");
    expect(await ledger.load("4")).toBe(null);
    expect(run.counts).toEqual({ lotsWritten: 3, listsWritten: 3, costsWritten: 1, eventsRecorded: 3 });
    expect(run.pullStartedAt).toBe(run.snapshotAt);
    // R7: no inventory quantity change anywhere.
    expect(store.ops.filter((o) => INVENTORY_QTY.test(o))).toEqual([]);
    expect(store.ops.filter((o) => o.startsWith("bulk:"))).toEqual(["bulk:UpsertOpeningLot", "bulk:UpsertOpeningLot", "bulk:SetOpeningLotList", "bulk:SetOpeningLotList", "bulk:SetOpeningCost"]);
  });

  it("R7: a second run creates nothing new and changes no balance", async () => {
    const { store, ledger, deps } = setup();
    let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
    ({ run, data } = await drive(run, data, deps));
    ({ run, data } = await drive(confirmRun(run, "A", "t"), data, deps));
    const before = structuredClone([...ledger.ledgers]);
    const lotsBefore = structuredClone([...store.lots]);

    let again = newRun("run2", "dev.myshopify.com", "2027-01-02", "2027-01-03T08:00:00.000Z");
    again = await drive(again.run, again.data, deps);
    expect(again.run.summary).toMatchObject({ lotsPlanned: 0, alreadyOpened: 3 });
    again = await drive(confirmRun(again.run, "A", "t"), again.data, deps);
    expect(again.run.status).toBe("done");
    expect(again.run.counts).toEqual({ lotsWritten: 0, listsWritten: 0, costsWritten: 0, eventsRecorded: 0 });
    expect([...store.lots]).toEqual(lotsBefore);
    expect([...ledger.ledgers]).toEqual(before);
  });

  it("a run after go-live leaves Cost per item alone once the ledger has moved past the opening lot (L6)", async () => {
    const { store, ledger, deps } = setup();
    let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
    ({ run, data } = await drive(run, data, deps));
    ({ run, data } = await drive(confirmRun(run, "A", "t"), data, deps));
    // After go-live: a delivery at $2.00, then the 3 opening units sell; the ledger moves Cost per item to $2.00.
    await recordEvent(ledger, { kind: "receive", key: "rc-x", itemId: "2", lotHandle: "lot-x", quantity: 4, unitCost: "2.00", dateReceived: "2027-01-05", at: "2027-01-05T10:00:00.000Z" } as any);
    await recordEvent(ledger, { kind: "sale", key: "sale-1", itemId: "2", quantity: 3, revenue: "15.00", at: "2027-01-06T10:00:00.000Z" } as any);
    await ledger.setCostWritten("2", "2.00");
    store.costs.set("2", "2.00");
    store.variants[1]!.onHand = 4;

    let again = newRun("run2", "dev.myshopify.com", "2027-01-02", "2027-01-07T08:00:00.000Z");
    again = await drive(again.run, again.data, deps);
    again = await drive(confirmRun(again.run, "A", "t"), again.data, deps);
    expect(again.run.status).toBe("done");
    expect(store.costs.get("2")).toBe("2.00");
    expect(again.run.counts.costsWritten).toBe(0);
  });

  it("a run that keeps failing before anything is written can be discarded", async () => {
    const { store, deps } = setup();
    let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
    store.failNext();
    ({ run, data } = await drive(run, data, deps));
    expect(run).toMatchObject({ phase: "snapshot", status: "failed" });
    expect(canDiscard(run)).toBe(true);
    expect(canDiscard({ ...run, phase: "write-lots" })).toBe(false);
  });

  it("stops on a failed job, and Retry finishes without doubling anything", async () => {
    const { store, ledger, deps } = setup();
    let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
    ({ run, data } = await drive(run, data, deps));
    run = confirmRun(run, "A", "t");
    store.failNext();
    ({ run, data } = await drive(run, data, deps));
    expect(run.status).toBe("failed");
    expect(run.phase).toBe("write-lots");
    expect(run.error).toMatch(/Retry/);
    ({ run, data } = await drive(retryRun(run), data, deps));
    expect(run.status).toBe("done");
    expect(store.lots.size).toBe(3);
    expect((await ledger.load("2"))!.lots).toHaveLength(1);
    expect((await ledger.load("2"))!.lots[0]!.left).toBe(3);
  });

  it("a stop after the lots were written but before the ledger is finished by a new run (resume events)", async () => {
    const { store, ledger, deps } = setup();
    let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
    ({ run, data } = await drive(run, data, deps));
    run = confirmRun(run, "A", "t");
    while (run.phase !== "lists-read") ({ run, data } = await advance(run, data, deps)); // lots written, then the run is abandoned
    expect(store.lots.size).toBe(3);

    let again = newRun("run2", "dev.myshopify.com", "2027-01-02", "2027-01-02T09:00:00.000Z");
    again = await drive(again.run, again.data, deps);
    again = await drive(confirmRun(again.run, "A", "t"), again.data, deps);
    expect(again.run.status).toBe("done");
    expect(store.lots.size).toBe(3);
    expect(again.run.counts.eventsRecorded).toBe(3);
    expect(store.costs.get("2")).toBe("1.75"); // the offer cost a stopped run never set
    expect(store.variants[1]!.lots).toEqual(["gid://shopify/Metaobject/9", store.lots.get("opening-2")!.id]);
    for (const id of ["1", "2", "3"]) expect((await ledger.load(id))!.lots).toHaveLength(1);
  });

  it("keeps a lot added to a list after the snapshot", async () => {
    const { store, deps } = setup();
    let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
    ({ run, data } = await drive(run, data, deps));
    store.variants[0]!.lots = ["gid://shopify/Metaobject/55"]; // received during the review
    ({ run, data } = await drive(confirmRun(run, "A", "t"), data, deps));
    expect(store.variants[0]!.lots).toEqual(["gid://shopify/Metaobject/55", store.lots.get("opening-1")!.id]);
  });

  describe("in layers, from past deliveries", () => {
    const past = (itemId: string, invoiceDate: string, units: number, unitCost: string) => ({ distributorHandle: "acme-wholesale", invoiceNumber: invoiceDate, invoiceDate, itemId, units, unitCost });
    const layered = () => {
      const s = setup();
      s.deps.pastDeliveries = async () => [past("1", "2026-06-01", 2, "2.10"), past("1", "2026-12-01", 2, "2.80"), past("3", "2026-12-01", 24, "0.90"), past("4", "2026-12-01", 5, "1.00")];
      return s;
    };
    const ref = (n: string) => `opening-1-acme-wholesale--${n}`;

    it("writes one lot per delivery, lists them newest first, and sets Cost per item to the oldest (R7, L6)", async () => {
      const { store, ledger, deps } = layered();
      let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
      ({ run, data } = await drive(run, data, deps));
      expect(run.summary).toMatchObject({ lotsPlanned: 5, units: 10, layers: { lots: 3, units: 6, products: 2 } });
      ({ run, data } = await drive(confirmRun(run, "A", "t"), data, deps));
      expect(run).toMatchObject({ status: "done", failures: [] });
      const id = (h: string) => store.lots.get(h)!.id;
      expect(store.variants[0]!.lots).toEqual([id(ref("2026-12-01")), id(ref("2026-06-01")), id("opening-1")]);
      expect(store.lots.get(ref("2026-06-01"))!.fields).toMatchObject({ quantity_received: "2", invoice_number: "2026-06-01", distributor: "gid://shopify/Metaobject/71", cost_basis: "invoice" });
      expect(store.costs.get("1")).toBe("2.10"); // the unexplained unit, at the oldest delivery's cost
      expect(store.costs.get("3")).toBe("0.90");
      expect((await ledger.load("1"))!.lots.reduce((n, l) => n + l.left, 0)).toBe(5);
      expect(store.ops.filter((o) => INVENTORY_QTY.test(o))).toEqual([]);

      const lotsBefore = structuredClone([...store.lots]);
      const ledgerBefore = structuredClone([...ledger.ledgers]);
      store.variants[0]!.onHand = 60; // a delivery came in since
      let again = newRun("run2", "dev.myshopify.com", "2027-01-02", "2027-02-02T08:00:00.000Z");
      again = await drive(again.run, again.data, deps);
      again = await drive(confirmRun(again.run, "A", "t"), again.data, deps);
      expect(again.run.status).toBe("done");
      expect([...store.lots]).toEqual(lotsBefore);
      expect([...ledger.ledgers]).toEqual(ledgerBefore);
    });

    it("a lot Shopify refuses still starts the whole balance, and a new run writes the missing entry", async () => {
      const { store, ledger, deps } = layered();
      store.refuse.add(ref("2026-06-01"));
      let r = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
      r = await drive(r.run, r.data, deps);
      r = await drive(confirmRun(r.run, "A", "t"), r.data, deps);
      expect(r.run.failures).toHaveLength(1);
      expect((await ledger.load("1"))!.lots.reduce((n, l) => n + l.left, 0)).toBe(5);
      expect(store.costs.get("1")).toBe("2.10");
      expect(store.lots.has(ref("2026-06-01"))).toBe(false);

      // Every unit sells before the next run: nothing is counted twice or lost.
      await recordEvent(ledger, { kind: "sale", key: "s1", itemId: "1", quantity: 5, revenue: "20.00", at: "2027-01-03T10:00:00Z" });
      store.variants[0]!.onHand = 0;
      store.refuse.clear();
      const ledgerBefore = structuredClone([...ledger.ledgers]);
      r = newRun("run2", "dev.myshopify.com", "2027-01-02", "2027-01-04T08:00:00.000Z");
      r = await drive(r.run, r.data, deps);
      expect(r.run.summary).toMatchObject({ lotsPlanned: 0, rewritten: 1 });
      r = await drive(confirmRun(r.run, "A", "t"), r.data, deps);
      expect(r.run).toMatchObject({ status: "done", failures: [] });
      expect(store.lots.get(ref("2026-06-01"))!.fields).toMatchObject({ quantity_received: "2", invoice_number: "2026-06-01", distributor: "gid://shopify/Metaobject/71" });
      expect(new Set(store.variants[0]!.lots).size).toBe(3);
      expect([...ledger.ledgers]).toEqual(ledgerBefore);
      expect(ledgerUnits((await ledger.load("1"))!)).toBe(0);
    });

    it("a product first received after go-live gets no opening lot on a re-run (R7)", async () => {
      const { ledger, deps } = layered();
      await recordEvent(ledger, { kind: "receive", key: "rc1", itemId: "1", lotHandle: "lot-1", quantity: 5, unitCost: "2.00", dateReceived: "2027-01-05", at: "2027-01-05T10:00:00Z" });
      let r = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-06T08:00:00.000Z");
      r = await drive(r.run, r.data, deps);
      expect(r.run.summary).toMatchObject({ lotsPlanned: 2 });
    });

    it("a time limit never stops the ledger between two lots of one product", async () => {
      const { ledger, deps } = layered();
      let r = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
      r = await drive(r.run, r.data, deps);
      r = { run: confirmRun(r.run, "A", "t"), data: r.data };
      while (r.run.phase !== "ledger") r = await advance(r.run, r.data, deps);
      const commit = ledger.commit.bind(ledger);
      let n = 0;
      const now = Date.now;
      ledger.commit = async (c) => (++n === 1 && (Date.now = () => now() + 60_000), commit(c)); // the budget runs out after the first lot
      try {
        r = await advance(r.run, r.data, deps);
      } finally {
        Date.now = now;
      }
      expect(r.run.phase).toBe("ledger");
      const [book, ...others] = [...ledger.ledgers.values()];
      expect(others).toEqual([]);
      expect(ledgerUnits(book!)).toBe(5);
      expect(book!.lots[0]!.lotHandle).toBe("opening-1");
    });

    it("a new run can't replace one that stopped after writing began", () => {
      const { run } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
      expect(canStart(null)).toBe(true);
      expect(canStart({ ...run, phase: "ledger", status: "failed" })).toBe(false);
      expect(canStart({ ...run, phase: "done", status: "done" })).toBe(true);
    });

    it("a distributor missing from the store stops the run before the go-ahead, and Retry reads it again", async () => {
      const { deps } = layered();
      const known = deps.pastDeliveries!;
      deps.pastDeliveries = async () => (await known()).map((x) => ({ ...x, distributorHandle: "northside" }));
      let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
      ({ run, data } = await drive(run, data, deps));
      expect(run).toMatchObject({ status: "failed", phase: "lots" });
      expect(run.error).toContain("northside");
      expect(canDiscard(run)).toBe(true);
      deps.pastDeliveries = known;
      ({ run, data } = await drive(retryRun(run), data, deps));
      expect(run.phase).toBe("review");
    });
  });

  it("does nothing while waiting, and refuses a go-ahead twice", async () => {
    const { deps } = setup();
    let { run, data } = newRun("run1", "dev.myshopify.com", "2027-01-02", "2027-01-02T08:00:00.000Z");
    ({ run, data } = await drive(run, data, deps));
    const same = await advance(run, data, deps);
    expect(same.run).toBe(run);
    const confirmed = confirmRun(run, "A", "t");
    expect(() => confirmRun(confirmed, "A", "t")).toThrow();
    expect(() => newRun("x", "s", "Jan 2", "t")).toThrow("YYYY-MM-DD");
  });
});
