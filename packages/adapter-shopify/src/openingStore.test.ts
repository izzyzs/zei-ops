import { describe, expect, it } from "vitest";
import { OPENING_STOCK_DISTRIBUTOR, planOpening } from "@zei-ops/core";
import { bulkJob, chunk, parseJsonl, startBulkMutation, startBulkQuery, type TextFetcher } from "./bulk";
import {
  costLines,
  setOpeningLotCost,
  ensureOpeningDistributor,
  existingOpeningLots,
  failedLines,
  LIST_SET_MUTATION,
  LOT_UPSERT_MUTATION,
  COST_MUTATION,
  lotUpsertLines,
  newestOfferCosts,
  OPENING_DISTRIBUTOR_NAME,
  parseLotUpsertResults,
  parseSnapshot,
  snapshotQuery,
  variantListLines,
} from "./openingStore";

const LOC = "gid://shopify/Location/1";
const variantLine = (n: number, onHand: number | null, cost: string | null, lots: string[] = [], tracked = true) => ({
  id: `gid://shopify/ProductVariant/${n}`,
  inventoryItem: {
    id: `gid://shopify/InventoryItem/${n}0`,
    tracked,
    unitCost: cost === null ? null : { amount: cost },
    inventoryLevel: onHand === null ? null : { quantities: [{ name: "on_hand", quantity: onHand }] },
  },
  lots: lots.length ? { value: JSON.stringify(lots) } : null,
});
const distributor = { id: "gid://shopify/Metaobject/77", handle: OPENING_STOCK_DISTRIBUTOR, name: OPENING_DISTRIBUTOR_NAME };
const INVENTORY_QTY = /inventoryAdjustQuantities|inventorySetQuantities|inventorySetOnHandQuantities|inventoryMoveQuantities|inventoryActivate/;

describe("opening snapshot", () => {
  it("asks for on-hand at the one location only", () => {
    const q = snapshotQuery(LOC);
    expect(q).toContain(`inventoryLevel(locationId: "${LOC}")`);
    expect(q).toContain(`quantities(names: ["on_hand"])`);
  });

  it("reads on-hand, cost and lot list; untracked or not stocked here is null", () => {
    const rows = parseSnapshot([
      variantLine(1, 5, "2.50", ["gid://shopify/Metaobject/9"]),
      variantLine(2, 3, null, [], false),
      variantLine(3, null, "1.00"),
      { id: "gid://shopify/Product/4" }, // not a variant line
    ]);
    expect(rows).toEqual([
      { itemId: "1", inventoryItemId: "gid://shopify/InventoryItem/10", onHand: 5, shopifyCost: "2.50", lotIds: ["gid://shopify/Metaobject/9"] },
      { itemId: "2", inventoryItemId: "gid://shopify/InventoryItem/20", onHand: null, shopifyCost: null, lotIds: [] },
      { itemId: "3", inventoryItemId: "gid://shopify/InventoryItem/30", onHand: null, shopifyCost: "1.00", lotIds: [] },
    ]);
  });
});

describe("unreadable values", () => {
  it("stops on an unreadable lot list instead of dropping its links", () => {
    expect(() => parseSnapshot([{ ...variantLine(1, 1, null), lots: { value: "{oops" } }])).toThrow("ProductVariant/1");
  });
  it("names the line of a cut-off result file", () => {
    expect(() => parseJsonl('{"a":1}\n{"a":')).toThrow("line 2");
  });
});

describe("newest offer cost", () => {
  const offer = (variant: number, cost: string, date: string, status = "active") => ({
    id: `gid://shopify/Metaobject/${variant}${date}`,
    fields: [
      { key: "variant", value: `gid://shopify/ProductVariant/${variant}` },
      { key: "unit_cost", value: JSON.stringify({ amount: cost, currency_code: "USD" }) },
      { key: "price_date", value: date },
      { key: "status", value: status },
    ],
  });
  it("takes the newest active offer, and an inactive one only when there is no active one", () => {
    const costs = newestOfferCosts([
      offer(1, "1.00", "2026-01-01"),
      offer(1, "1.20", "2026-06-01"),
      offer(1, "9.99", "2026-12-01", "inactive"),
      offer(2, "3.00", "2026-02-01", "inactive"),
      { id: "x", fields: [{ key: "variant", value: "gid://shopify/ProductVariant/3" }] }, // no cost
      { id: "y", fields: [{ key: "variant", value: "gid://shopify/ProductVariant/2" }, { key: "unit_cost", value: "{}" }, { key: "price_date", value: "2026-12-31" }, { key: "status", value: "active" }] }, // unreadable, ignored
    ]);
    expect(costs).toEqual(new Map([["1", "1.20"], ["2", "3.00"]]));
  });
});

describe("existing opening lots", () => {
  it("keeps only opening lots, with quantity, cost and basis", () => {
    const lots = existingOpeningLots([
      {
        id: "gid://shopify/Metaobject/5",
        handle: "opening-1",
        fields: [
          { key: "source", value: "opening" },
          { key: "quantity_received", value: "4" },
          { key: "unit_cost_paid", value: JSON.stringify({ amount: "2.5", currency_code: "USD" }) },
          { key: "cost_basis", value: "shopify_cost" },
        ],
      },
      { id: "gid://shopify/Metaobject/6", handle: "opening-2", fields: [{ key: "source", value: "opening" }, { key: "quantity_received", value: "1" }] },
      { id: "gid://shopify/Metaobject/7", handle: "lot-abc", fields: [{ key: "source", value: "receiving" }] },
      { id: "gid://shopify/Metaobject/8", handle: "opening-like", fields: [{ key: "source", value: "receiving" }] },
    ]);
    expect([...lots.keys()]).toEqual(["opening-1", "opening-2"]);
    expect(lots.get("opening-1")).toEqual({ id: "gid://shopify/Metaobject/5", quantityReceived: 4, unitCost: "2.50", costBasis: "shopify_cost" });
    expect(lots.get("opening-2")).toMatchObject({ unitCost: null, costBasis: "pending" });
  });
});

describe("opening writes", () => {
  const snapshot = parseSnapshot([variantLine(1, 5, "2.50", ["gid://shopify/Metaobject/9"]), variantLine(2, 3, null), variantLine(3, 2, null), variantLine(4, 0, "1.00")]);
  const rows = snapshot.map((v) => ({ ...v, newestOfferCost: v.itemId === "2" ? "1.75" : null }));
  const plan = planOpening(rows, "2027-01-02", "2027-01-02T08:00:00.000Z");

  it("upserts one closed opening lot per product with stock, by handle, at the reserved distributor", () => {
    const lines = lotUpsertLines(plan.items, distributor) as any[];
    expect(lines.map((l) => l.handle)).toEqual([
      { type: "receiving_lot", handle: "opening-1" },
      { type: "receiving_lot", handle: "opening-2" },
      { type: "receiving_lot", handle: "opening-3" },
    ]);
    const f = (i: number) => new Map((lines[i].metaobject.fields as { key: string; value: string }[]).map((x) => [x.key, x.value]));
    expect(f(0).get("source")).toBe("opening");
    expect(f(0).get("status")).toBe("closed");
    expect(f(0).get("distributor")).toBe(distributor.id);
    expect(f(0).get("quantity_received")).toBe("5");
    expect(f(1).get("cost_basis")).toBe("offer");
    expect(f(2).get("cost_basis")).toBe("pending");
    expect(f(2).has("unit_cost_paid")).toBe(false);
    expect(LOT_UPSERT_MUTATION).toContain("metaobjectUpsert");
  });

  it("reads lot ids back and reports failed lines", () => {
    const r = parseLotUpsertResults([
      { data: { metaobjectUpsert: { metaobject: { id: "gid://shopify/Metaobject/101", handle: "opening-1" }, userErrors: [] } }, __lineNumber: 0 },
      { data: { metaobjectUpsert: { metaobject: null, userErrors: [{ field: ["x"], message: "bad" }] } }, __lineNumber: 1 },
      { errors: [{ message: "throttled" }], __lineNumber: 2 },
    ]);
    expect(r.ids).toEqual(new Map([["opening-1", "gid://shopify/Metaobject/101"]]));
    expect(r.failed).toEqual([{ line: 1, error: "bad" }, { line: 2, error: "throttled" }]);
  });

  it("adds the opening lot at the end of each lot list, once", () => {
    const ids = new Map([["opening-1", "gid://shopify/Metaobject/101"], ["opening-2", "gid://shopify/Metaobject/102"]]);
    const withIt = snapshot.map((v) => (v.itemId === "2" ? { ...v, lotIds: ["gid://shopify/Metaobject/102"] } : v));
    const lines = variantListLines(withIt, ids) as any[];
    expect(lines).toHaveLength(1);
    expect(lines[0].metafields[0]).toMatchObject({
      ownerId: "gid://shopify/ProductVariant/1",
      key: "receiving_lots",
      value: JSON.stringify(["gid://shopify/Metaobject/9", "gid://shopify/Metaobject/101"]),
    });
    expect(LIST_SET_MUTATION).toContain("metafieldsSet");
  });

  it("writes Cost per item only where the lot's cost came from an offer", () => {
    expect(costLines(plan.items, snapshot)).toEqual([{ id: "gid://shopify/InventoryItem/20", input: { cost: "1.75" } }]);
    expect(COST_MUTATION).toContain("inventoryItemUpdate");
  });

  it("sets the cost for offer-basis lots a stopped run already wrote, and skips costs that already match", () => {
    const existing = new Map([
      ["opening-2", { quantityReceived: 3, unitCost: "1.75", costBasis: "offer" as const }],
      ["opening-1", { quantityReceived: 5, unitCost: "2.50", costBasis: "shopify_cost" as const }],
    ]);
    const resumed = planOpening(rows, "2027-01-02", "2027-01-02T08:00:00.000Z", existing);
    expect(resumed.items.map((i) => i.lot.itemId)).toEqual(["3"]);
    expect(costLines(resumed.items, snapshot, existing)).toEqual([{ id: "gid://shopify/InventoryItem/20", input: { cost: "1.75" } }]);
    const already = snapshot.map((v) => (v.itemId === "2" ? { ...v, shopifyCost: "1.75" } : v));
    expect(costLines(resumed.items, already, existing)).toEqual([]);
  });

  it("R7: no opening write changes stock", () => {
    for (const m of [LOT_UPSERT_MUTATION, LIST_SET_MUTATION, COST_MUTATION]) expect(m).not.toMatch(INVENTORY_QTY);
    for (const l of costLines(plan.items, snapshot) as any[]) expect(Object.keys(l.input)).toEqual(["cost"]);
  });

  it("finds failed lines in any job's result", () => {
    expect(
      failedLines([
        { data: { metafieldsSet: { userErrors: [] } }, __lineNumber: 0 },
        { data: { metafieldsSet: { userErrors: [{ message: "too long" }] } }, __lineNumber: 1 },
      ]),
    ).toEqual([{ line: 1, error: "too long" }]);
  });
});

describe("reserved distributor", () => {
  it("is upserted by handle", async () => {
    const calls: any[] = [];
    const d = await ensureOpeningDistributor(async (query, variables) => {
      calls.push({ query, variables });
      return { metaobjectUpsert: { metaobject: { id: "gid://shopify/Metaobject/77", handle: OPENING_STOCK_DISTRIBUTOR }, userErrors: [] } };
    });
    expect(d).toEqual(distributor);
    expect(calls[0].variables.handle).toEqual({ type: "distributor", handle: OPENING_STOCK_DISTRIBUTOR });
  });
});

describe("bulk operations", () => {
  it("starts a bulk query and reads its status", async () => {
    const graphql = async (query: string) =>
      query.includes("bulkOperationRunQuery")
        ? { bulkOperationRunQuery: { bulkOperation: { id: "gid://shopify/BulkOperation/1", status: "CREATED" }, userErrors: [] } }
        : { bulkOperation: { id: "gid://shopify/BulkOperation/1", status: "COMPLETED", errorCode: null, objectCount: "12", rootObjectCount: "12", url: "https://x/r.jsonl", partialDataUrl: null } };
    expect(await startBulkQuery(graphql, "{ x }")).toBe("gid://shopify/BulkOperation/1");
    expect(await bulkJob(graphql, "gid://shopify/BulkOperation/1")).toEqual({
      id: "gid://shopify/BulkOperation/1",
      status: "COMPLETED",
      errorCode: null,
      objectCount: 12,
      rootObjectCount: 12,
      url: "https://x/r.jsonl",
      partialDataUrl: null,
    });
  });

  it("asks again when Shopify doesn't know a job yet, and gives up after a few tries", async () => {
    let asked = 0;
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const later = async () => ({ bulkOperation: ++asked < 3 ? null : { id: "gid://shopify/BulkOperation/1", status: "RUNNING", objectCount: "0" } });
    expect((await bulkJob(later, "gid://shopify/BulkOperation/1", sleep)).status).toBe("RUNNING");
    expect(asked).toBe(3);
    expect(waits).toHaveLength(2);
    asked = 0;
    const never = async () => (asked++, { bulkOperation: null });
    await expect(bulkJob(never, "gid://shopify/BulkOperation/1", sleep)).rejects.toThrow("No bulk operation");
    expect(asked).toBe(6);
  });

  it("refuses a bulk query Shopify rejects", async () => {
    const graphql = async () => ({ bulkOperationRunQuery: { bulkOperation: null, userErrors: [{ field: ["query"], message: "Too deep" }] } });
    await expect(startBulkQuery(graphql, "{ x }")).rejects.toThrow("Too deep");
  });

  it("uploads one JSONL line per mutation, then starts the job with the staged key", async () => {
    const calls: any[] = [];
    const graphql = async (query: string, variables?: any) => {
      calls.push({ query, variables });
      if (query.includes("stagedUploadsCreate"))
        return { stagedUploadsCreate: { stagedTargets: [{ url: "https://up/", resourceUrl: null, parameters: [{ name: "key", value: "tmp/k.jsonl" }, { name: "policy", value: "p" }] }], userErrors: [] } };
      return { bulkOperationRunMutation: { bulkOperation: { id: "gid://shopify/BulkOperation/2", status: "CREATED" }, userErrors: [] } };
    };
    let uploaded = "";
    const fetcher: TextFetcher = async (url, init) => {
      expect(url).toBe("https://up/");
      expect(init?.body?.get("key")).toBe("tmp/k.jsonl");
      uploaded = await (init!.body!.get("file") as Blob).text();
      return { ok: true, status: 201, text: async () => "" };
    };
    const id = await startBulkMutation(graphql, LOT_UPSERT_MUTATION, [{ a: 1 }, { a: 2 }], { fetcher, clientIdentifier: "opening-1" });
    expect(id).toBe("gid://shopify/BulkOperation/2");
    expect(parseJsonl(uploaded)).toEqual([{ a: 1 }, { a: 2 }]);
    expect(calls[1].variables).toEqual({ mutation: LOT_UPSERT_MUTATION, path: "tmp/k.jsonl", client: "opening-1" });
    expect(calls.every((c) => !INVENTORY_QTY.test(c.query))).toBe(true);
  });

  it("stops when the upload fails, before starting any job", async () => {
    const calls: string[] = [];
    const graphql = async (query: string) => {
      calls.push(query);
      return { stagedUploadsCreate: { stagedTargets: [{ url: "https://up/", parameters: [{ name: "key", value: "k" }] }], userErrors: [] } };
    };
    const fetcher: TextFetcher = async () => ({ ok: false, status: 403, text: async () => "denied" });
    await expect(startBulkMutation(graphql, "m", [{}], { fetcher })).rejects.toThrow("403");
    expect(calls.some((q) => q.includes("bulkOperationRunMutation"))).toBe(false);
  });

  it("chunks", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe("first delivery fills a pending opening lot", () => {
  it("upserts only the cost and its basis, by handle, and only on opening lots", async () => {
    const calls: any[] = [];
    const graphql = async (query: string, variables?: any) => {
      calls.push({ query, variables });
      return { metaobjectByHandle: { id: "gid://shopify/Metaobject/5" }, metaobjectUpsert: { metaobject: { id: "gid://shopify/Metaobject/5" }, userErrors: [] } };
    };
    await setOpeningLotCost(graphql, "opening-7", "2.2");
    expect(calls[1].variables).toEqual({
      handle: { type: "receiving_lot", handle: "opening-7" },
      metaobject: { fields: [{ key: "unit_cost_paid", value: JSON.stringify({ amount: "2.20", currency_code: "USD" }) }, { key: "cost_basis", value: "first_delivery" }] },
    });
    expect(calls[1].query).not.toMatch(INVENTORY_QTY);
    await expect(setOpeningLotCost(graphql, "lot-a", "1.00")).rejects.toThrow("not an opening lot");
  });

  it("writes nothing for a lot Shopify refused earlier, so receiving goes on; the opening step's next run writes it", async () => {
    const ops: string[] = [];
    await setOpeningLotCost(async (query: string) => (ops.push(query), { metaobjectByHandle: null }), "opening-7", "2.2");
    expect(ops).toHaveLength(1);
    expect(ops[0]).not.toContain("mutation");
  });
});
