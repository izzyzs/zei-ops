import { describe, expect, it } from "vitest";
import { closeInvoice, lotHandle, reopenInvoice, saveCount, type CountInput } from "@zei-ops/core";
import { MemoryLedger } from "../../core/src/testing/memory";
import { acmeReceipt } from "../../core/src/testing/receiptFixture";
import type { DistributorRecord } from "./offers";
import { receiptFields } from "./receipts";
import {
  countFields,
  countFromFields,
  findVariantsByCode,
  linkVariantLists,
  lotFields,
  lotFromFields,
  receivingLocation,
  receivingRecords,
  referenceUri,
  shopifyInventory,
} from "./receiving";
import type { AdminGraphql } from "./setup/runSetup";

const acme: DistributorRecord = { id: "gid://shopify/Metaobject/1", handle: "acme-wholesale", name: "Acme Wholesale" };
const RECEIPT = "receipt-acme-wholesale-88213";
const LOT1 = lotHandle("acme-wholesale", "88213", "1001");
const LOT2 = lotHandle("acme-wholesale", "88213", "1002");
const LOCATION = "gid://shopify/Location/9";

type Obj = { id: string; type: string; handle: string; fields: { key: string; value: string }[]; seq: number };

/**
 * A stand-in for the Shopify endpoints receiving uses. It behaves like
 * Shopify where the invariants depend on it: upserts by handle, a repeated
 * idempotency key never changes stock twice, and a search can lag: with
 * `lag` set, the newest `lag` records written are missing from search
 * results (reads by handle or id are always current).
 */
function fakeShopify(opts: { lag?: number; onHand?: Record<string, number>; locations?: number } = {}) {
  const objects = new Map<string, Obj>(); // by id
  const byHandle = new Map<string, string>(); // `${type}:${handle}` → id
  const onHand = new Map(Object.entries(opts.onHand ?? { "1001": 4, "1002": 0 }));
  const keys = new Map<string, string>(); // idempotency key → request
  const adjustments: { key: string; reason: string; name: string; uri: string; delta: number; item: string }[] = [];
  const mutations: string[] = [];
  const variantLists = new Map<string, { offers?: string[]; lots?: string[] }>();
  let n = 100;
  let seq = 0;
  let failAt: { n: number; mode: "before" | "after" } | null = null;
  let mutationCount = 0;

  objects.set(acme.id, { id: acme.id, type: "distributor", handle: acme.handle, fields: [], seq: 0 });
  byHandle.set(`distributor:${acme.handle}`, acme.id);

  const withRefs = (o: Obj) => ({
    id: o.id,
    handle: o.handle,
    updatedAt: "2026-12-15T00:00:00Z",
    fields: o.fields.map((f) => {
      const ref = f.value?.startsWith("gid://shopify/Metaobject/") ? objects.get(f.value) : undefined;
      return { ...f, reference: ref ? { handle: ref.handle } : null };
    }),
  });
  const upsert = (type: string, handle: string, fields: { key: string; value: string }[]) => {
    const key = `${type}:${handle}`;
    const id = byHandle.get(key) ?? `gid://shopify/Metaobject/${++n}`;
    const prev = objects.get(id);
    const merged = new Map((prev?.fields ?? []).map((f) => [f.key, f]));
    for (const f of fields) merged.set(f.key, f);
    objects.set(id, { id, type, handle, fields: [...merged.values()], seq: prev?.seq ?? ++seq });
    byHandle.set(key, id);
    return { metaobject: { id, handle }, userErrors: [] };
  };
  const variantId = (gid: string) => gid.slice(gid.lastIndexOf("/") + 1);

  const handlers: Record<string, (v: any) => unknown> = {
    UpsertReceipt: (v) => ({ metaobjectUpsert: upsert("receipt", v.handle, v.fields) }),
    ReceiptByHandle: (v) => {
      const id = byHandle.get(`receipt:${v.handle}`);
      return { metaobjectByHandle: id ? withRefs(objects.get(id)!) : null };
    },
    ReceivingUpsert: (v) => ({ metaobjectUpsert: upsert(v.type, v.handle, v.fields) }),
    ReceivingByHandle: (v) => {
      const id = byHandle.get(`${v.type}:${v.handle}`);
      return { metaobjectByHandle: id ? withRefs(objects.get(id)!) : null };
    },
    ReceivingSearch: (v) => {
      const [, key, value] = /^fields\.(\w+):"(.*)"$/.exec(v.query)!;
      const visibleUpTo = seq - (opts.lag ?? 0);
      const nodes = [...objects.values()]
        .filter((o) => o.type === v.type && o.seq <= visibleUpTo && o.fields.some((f) => f.key === key && f.value === value))
        .map((o) => ({ id: o.id }));
      return { metaobjects: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } };
    },
    ReceivingByHandles: (v) =>
      Object.fromEntries(
        Object.entries(v)
          .filter(([k]) => /^h\d+$/.test(k))
          .map(([k, h]) => {
            const id = byHandle.get(`${v.type}:${h}`);
            return [`n${k.slice(1)}`, id ? withRefs(objects.get(id)!) : null];
          }),
      ),
    ReceivingByIds: (v) => ({ nodes: v.ids.map((id: string) => (objects.has(id) ? withRefs(objects.get(id)!) : null)) }),
    ReceivingLocations: () => ({
      locations: {
        nodes: Array.from({ length: opts.locations ?? 1 }, (_, i) => ({
          id: i ? `gid://shopify/Location/${10 + i}` : LOCATION,
          legacyResourceId: i ? String(10 + i) : "9",
          name: i ? `Back room ${i}` : "Shop",
          isActive: true,
        })),
      },
    }),
    ReceivingStock: (v) => ({
      nodes: v.ids.map((gid: string) => {
        const id = variantId(gid);
        return {
          legacyResourceId: id,
          inventoryItem: { id: `gid://shopify/InventoryItem/${id}`, tracked: true, inventoryLevel: { quantities: [{ name: "on_hand", quantity: onHand.get(id) ?? 0 }] } },
        };
      }),
    }),
    ReceivingAdjust: (v) => {
      const request = JSON.stringify(v.input);
      const seen = keys.get(v.key);
      if (seen !== undefined) {
        // Shopify answers a repeated key with the first result and refuses a different request under it.
        if (seen !== request) return { inventoryAdjustQuantities: { inventoryAdjustmentGroup: null, userErrors: [{ message: "Key reused" }] } };
        return { inventoryAdjustQuantities: { inventoryAdjustmentGroup: { id: "g" }, userErrors: [] } };
      }
      keys.set(v.key, request);
      for (const c of v.input.changes) {
        const item = variantId(c.inventoryItemId);
        onHand.set(item, (onHand.get(item) ?? 0) + c.delta);
        adjustments.push({ key: v.key, reason: v.input.reason, name: v.input.name, uri: v.input.referenceDocumentUri, delta: c.delta, item });
      }
      return { inventoryAdjustQuantities: { inventoryAdjustmentGroup: { id: "g" }, userErrors: [] } };
    },
    VariantReceivingLists: (v) => {
      const l = variantLists.get(v.id) ?? {};
      return {
        productVariant: {
          id: v.id,
          offers: l.offers ? { value: JSON.stringify(l.offers) } : null,
          lots: l.lots ? { value: JSON.stringify(l.lots) } : null,
        },
      };
    },
    SetVariantReceivingLists: (v) => {
      for (const m of v.metafields) {
        const l = variantLists.get(m.ownerId) ?? {};
        l[m.key === "supplier_offers" ? "offers" : "lots"] = JSON.parse(m.value);
        variantLists.set(m.ownerId, l);
      }
      return { metafieldsSet: { userErrors: [] } };
    },
    VariantsByCode: () => ({
      productVariants: {
        nodes: [
          { legacyResourceId: "2001", sku: "12345", barcodes: { nodes: [] }, title: "Default Title", product: { title: "Rat-tail comb" } },
          { legacyResourceId: "2002", sku: null, barcodes: { nodes: [{ value: "12345" }] }, title: "Black", product: { title: "Bonnet" } },
          { legacyResourceId: "2003", sku: "123456", barcodes: { nodes: [] }, title: "Default Title", product: { title: "Near miss" } },
        ],
      },
    }),
  };

  const graphql: AdminGraphql = async (query, vars) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)![1]!;
    const isMutation = /^\s*(#graphql\s*)?mutation/.test(query);
    if (op === "ReceivingAdjust") expect(query).toMatch(/@idempotent\(key: \$key\)/);
    if (isMutation) {
      mutations.push(op === "ReceivingUpsert" ? `upsert:${(vars as any).type}` : op);
      const k = ++mutationCount;
      const fail = failAt && failAt.n === k ? failAt : null;
      if (fail) failAt = null;
      if (fail?.mode === "before") throw new Error(`Injected failure before ${op}`);
      const out = handlers[op]!(vars);
      if (fail?.mode === "after") throw new Error(`Injected failure after ${op}`);
      return out;
    }
    const h = handlers[op];
    if (!h) throw new Error(`Unexpected operation ${op}`);
    return h(vars);
  };

  const find = (type: string, handle: string) => {
    const id = byHandle.get(`${type}:${handle}`);
    return id ? withRefs(objects.get(id)!) : null;
  };
  const all = (type: string) => [...objects.values()].filter((o) => o.type === type).map(withRefs);

  return {
    graphql,
    onHand,
    adjustments,
    mutations,
    variantLists,
    find,
    all,
    failMutation: (k: number, mode: "before" | "after") => (failAt = { n: mutationCount + k, mode }),
    get mutationCount() {
      return mutationCount;
    },
  };
}

async function setup(opts: Parameters<typeof fakeShopify>[0] = {}) {
  const shop = fakeShopify(opts);
  await shop.graphql(
    `mutation UpsertReceipt($handle: String!, $fields: [MetaobjectFieldInput!]!) { x }`,
    { handle: RECEIPT, fields: receiptFields(acmeReceipt(), acme) },
  );
  const ledger = new MemoryLedger();
  const ledgerCounts = async (lot: string) => [...ledger.entries.values()].filter((e) => e.lotHandle === lot && e.key.startsWith("rc-")).map((e) => e.key);
  const ledgerLotsByPrefix = async (prefix: string) => [...new Set([...ledger.entries.values()].map((e) => e.lotHandle).filter((l) => l.startsWith(prefix)))];
  const deps = () => ({ records: receivingRecords(shop.graphql, acme, { ledgerCounts, ledgerLotsByPrefix }), inventory: shopifyInventory(shop.graphql, LOCATION), ledger });
  return { shop, ledger, deps };
}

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

const fieldsOf = (node: { fields: { key: string; value: string | null }[] } | null) =>
  Object.fromEntries((node?.fields ?? []).map((f) => [f.key, f.value]));

/** R5 checked on everything in the fake store. */
function expectR5(shop: ReturnType<typeof fakeShopify>) {
  const counts = shop.all("receiving_count").map((c) => countFromFields(c.handle, c.fields));
  for (const node of shop.all("receiving_lot")) {
    const lot = lotFromFields(node.handle, node.fields);
    const sum = counts.filter((c) => c.lotHandle === lot.handle && c.status === "posted").reduce((s, c) => s + c.quantity, 0);
    expect(lot.quantityReceived, lot.handle).toBe(sum);
  }
}

describe("lot and count fields", () => {
  it("a lot reads back as it was written", async () => {
    const { shop, deps } = await setup();
    await saveCount(deps(), input({ shelfCount: 3 }));
    const lot = lotFromFields(LOT1, shop.find("receiving_lot", LOT1)!.fields);
    expect(lot).toMatchObject({
      handle: LOT1,
      receiptHandle: RECEIPT,
      itemId: "1001",
      distributorHandle: "acme-wholesale",
      offerHandle: "acme-wholesale--d8123",
      vendorItemId: "D8123",
      enteredCost: { amount: "2.50", currencyCode: "USD" },
      unitCostPaid: { amount: "2.50", currencyCode: "USD" },
      quantityReceived: 6,
      dateReceived: "2026-12-15",
      invoiceNumber: "88213",
      receivedBy: "Ana",
      status: "open",
      source: "receiving",
      costBasis: "invoice",
      shelfCount: 3,
      onHandBefore: 4,
    });
    expect(fieldsOf(shop.find("receiving_lot", LOT1)).label).toBe("2026-12-15 · Acme Wholesale · INV 88213 · D8123");
    // The offer the count created is linked on the lot.
    expect(fieldsOf(shop.find("receiving_lot", LOT1)).offer).toBe(shop.find("supplier_offer", "acme-wholesale--d8123")!.id);
  });

  it("a count reads back as it was written, with its label", async () => {
    const { shop, deps } = await setup();
    await saveCount(deps(), input());
    const node = shop.find("receiving_count", "rc-a1")!;
    expect(countFromFields(node.handle, node.fields)).toEqual({
      handle: "rc-a1",
      receiptHandle: RECEIPT,
      lotHandle: LOT1,
      kind: "count",
      quantity: 6,
      corrects: undefined,
      enteredBy: "Ana",
      enteredAt: "2026-12-15T14:05:00Z",
      status: "posted",
    });
    expect(fieldsOf(node).label).toBe("INV 88213 · D8123 · +6 · Ana");
  });

  it("refuses to write a lot below 0 or a count on another lot", () => {
    const lot = lotFromFields(LOT1, []);
    expect(() => lotFields({ ...lot, distributorHandle: "acme-wholesale", quantityReceived: -1, unitCostPaid: { amount: "1.00", currencyCode: "USD" } }, { distributor: acme })).toThrow(/below 0/);
    expect(() =>
      countFields(
        { handle: "rc-x", receiptHandle: RECEIPT, lotHandle: "lot-other", kind: "count", quantity: 1, enteredBy: "A", enteredAt: "t", status: "pending" },
        lot,
        { receiptId: "r", lotId: "l" },
      ),
    ).toThrow(/not on lot/);
  });
});

describe("R1, R3 and R8 on Shopify: a retried count changes stock once", () => {
  it("a clean count adds its quantity at the receiving location with reason received", async () => {
    const { shop, deps } = await setup();
    await saveCount(deps(), input());
    expect(shop.onHand.get("1001")).toBe(10);
    expect(shop.adjustments).toEqual([
      { key: "rc-a1", reason: "received", name: "available", uri: "gid://zei-ops/ReceivingCount/rc-a1", delta: 6, item: "1001" },
    ]);
  });

  for (const mode of ["before", "after"] as const) {
    it(`with a failure ${mode} each Shopify write, retries 1, 2 and 5 times end at the same stock (shelf count included)`, async () => {
      // How many writes a clean save makes.
      const clean = await setup();
      const start = clean.shop.mutationCount;
      await saveCount(clean.deps(), input({ shelfCount: 7 }));
      const writes = clean.shop.mutationCount - start;
      expect(clean.shop.onHand.get("1001")).toBe(13); // 4 → shelf 7 → +6

      for (let at = 1; at <= writes; at++) {
        for (const retries of [1, 2, 5]) {
          const { shop, deps } = await setup();
          shop.failMutation(at, mode);
          await expect(saveCount(deps(), input({ shelfCount: 7 }))).rejects.toThrow(/Injected/);
          for (let i = 0; i < retries; i++) await saveCount(deps(), input({ shelfCount: 7 }));
          expect(shop.onHand.get("1001"), `fail ${mode} write ${at}, ${retries} retries`).toBe(13);
          expect(shop.adjustments.filter((a) => a.key === "rc-a1")).toHaveLength(1); // R3
          expect(shop.adjustments.filter((a) => a.key === `count-${LOT1}`)).toHaveLength(1); // R8
          expect(fieldsOf(shop.find("receiving_count", "rc-a1")).status).toBe("posted");
          expectR5(shop);
        }
      }
    });
  }

  it("Close and Reopen write unit costs and statuses and change no stock (C5, C6)", async () => {
    const { shop, deps } = await setup({ onHand: { "1001": 0, "1002": 0 } });
    await saveCount(deps(), input({ quantity: 12 }));
    await saveCount(deps(), input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", quantity: 6, cost: "4.00" }));
    const before = shop.adjustments.length;
    const r = await closeInvoice(deps(), { receiptHandle: RECEIPT, freight: "5.40", confirmed: true, by: "Ben", at: "2026-12-16T10:00:00Z" });
    expect(r.ok).toBe(true);
    expect(fieldsOf(shop.find("receiving_lot", LOT1))).toMatchObject({ unit_cost_paid: JSON.stringify({ amount: "2.75", currency_code: "USD" }), status: "closed" });
    expect(fieldsOf(shop.find("receiving_lot", LOT2)).unit_cost_paid).toBe(JSON.stringify({ amount: "4.40", currency_code: "USD" }));
    expect(fieldsOf(shop.find("receipt", RECEIPT))).toMatchObject({ status: "closed", closed_by: "Ben", freight: JSON.stringify({ amount: "5.40", currency_code: "USD" }) });
    expect(fieldsOf(shop.find("supplier_offer", "acme-wholesale--d8123")).unit_cost).toBe(JSON.stringify({ amount: "2.75", currency_code: "USD" }));
    await reopenInvoice(deps().records, { receiptHandle: RECEIPT, by: "Cy", at: "t" });
    expect(fieldsOf(shop.find("receipt", RECEIPT)).status).toBe("open");
    expect(fieldsOf(shop.find("receiving_lot", LOT1)).status).toBe("open");
    expect(JSON.parse(fieldsOf(shop.find("receipt", RECEIPT)).history!).map((h: { what: string }) => h.what)).toEqual(["close", "reopen"]);
    expect(shop.adjustments).toHaveLength(before);
  });
});

describe("R2 on Shopify: receiving makes only idempotent, referenced stock changes", () => {
  it("every inventory mutation is inventoryAdjustQuantities on available, keyed and pointing at a count or lot", async () => {
    const { shop, deps } = await setup();
    await saveCount(deps(), input({ shelfCount: 1 }));
    await saveCount(deps(), input({ countHandle: "rc-a2", quantity: 60 }));
    await saveCount(deps(), input({ countHandle: "rc-a3", kind: "correction", quantity: -54, corrects: "rc-a2" }));
    await closeInvoice(deps(), { receiptHandle: RECEIPT, freight: "1.00", confirmed: true, by: "Ben", at: "2026-12-15T15:00:00Z" });

    const inventoryOps = shop.mutations.filter((m) => /inventory/i.test(m) || /Adjust/.test(m));
    expect(new Set(inventoryOps)).toEqual(new Set(["ReceivingAdjust"]));
    expect(shop.adjustments.map((a) => [a.key, a.reason, a.delta, a.uri])).toEqual([
      [`count-${LOT1}`, "shrinkage", -3, `gid://zei-ops/ReceivingLot/${LOT1}`],
      ["rc-a1", "received", 6, "gid://zei-ops/ReceivingCount/rc-a1"],
      ["rc-a2", "received", 60, "gid://zei-ops/ReceivingCount/rc-a2"],
      ["rc-a3", "correction", -54, "gid://zei-ops/ReceivingCount/rc-a3"],
    ]);
    expect(shop.adjustments.every((a) => a.name === "available")).toBe(true);
    expect(shop.onHand.get("1001")).toBe(1 + 6 + 60 - 54);
    expectR5(shop);
  });

  it("names the reference by kind", () => {
    expect(referenceUri("rc-x")).toBe("gid://zei-ops/ReceivingCount/rc-x");
    expect(referenceUri("lot-a-1")).toBe("gid://zei-ops/ReceivingLot/lot-a-1");
  });
});

describe("R5 when Shopify's search lags", () => {
  it("a lot is summed from every count with a ledger entry, even ones search doesn't show yet", async () => {
    const { shop, deps } = await setup({ lag: 3 });
    await saveCount(deps(), input());
    await saveCount(deps(), input({ countHandle: "rc-a2", quantity: 4 }));
    expect(lotFromFields(LOT1, shop.find("receiving_lot", LOT1)!.fields).quantityReceived).toBe(10);
    expect(shop.onHand.get("1001")).toBe(14);
    expectR5(shop);
  });

  it("the receipt's counts include every count with a ledger entry, even ones search doesn't show yet", async () => {
    const shop = fakeShopify({ lag: 10 });
    await shop.graphql(`mutation UpsertReceipt($handle: String!, $fields: [MetaobjectFieldInput!]!) { x }`, {
      handle: RECEIPT,
      fields: receiptFields(acmeReceipt(), acme),
    });
    const ledger = new MemoryLedger();
    const keys = (match: (lot: string) => boolean) => async () =>
      [...ledger.entries.values()].filter((e) => match(e.lotHandle) && e.key.startsWith("rc-")).map((e) => e.key);
    const deps = () => ({
      records: receivingRecords(shop.graphql, acme, {
        ledgerCounts: async (lot) => keys((l) => l === lot)(),
        ledgerCountsByPrefix: async (prefix) => keys((l) => l.startsWith(prefix))(),
      }),
      inventory: shopifyInventory(shop.graphql, LOCATION),
      ledger,
    });
    await saveCount(deps(), input());
    await saveCount(deps(), input({ itemId: "1002", vendorItemId: "N440", countHandle: "rc-b1", quantity: 2, cost: "4.00" }));
    const counts = await deps().records.countsForReceipt(RECEIPT);
    expect(counts.map((c) => c.handle).sort()).toEqual(["rc-a1", "rc-b1"]);
  });

  it("the invoice's lots are found through the ledger before search shows them", async () => {
    const { deps } = await setup({ lag: 10 });
    await saveCount(deps(), input());
    const lots = await deps().records.lotsForReceipt(RECEIPT);
    expect(lots.map((l) => [l.handle, l.quantityReceived])).toEqual([[LOT1, 6]]);
  });
});

describe("step 5: the variant's offer and lot lists", () => {
  it("adds each once, lots newest first", async () => {
    const shop = fakeShopify();
    await linkVariantLists(shop.graphql, "1001", { offerId: "gid://o/1", lotId: "gid://l/1" });
    await linkVariantLists(shop.graphql, "1001", { offerId: "gid://o/1", lotId: "gid://l/2" });
    await linkVariantLists(shop.graphql, "1001", { offerId: "gid://o/1", lotId: "gid://l/2" });
    expect(shop.variantLists.get("gid://shopify/ProductVariant/1001")).toEqual({ offers: ["gid://o/1"], lots: ["gid://l/2", "gid://l/1"] });
  });
});

describe("scanning and the receiving location", () => {
  it("finds exact barcode matches before SKU matches, and nothing near", async () => {
    const items = await findVariantsByCode(fakeShopify().graphql, " 12345 ");
    expect(items.map((i) => i.itemId)).toEqual(["2002", "2001"]);
    expect(items[0]!.title).toBe("Bonnet · Black");
  });

  it("finds a just-created product by SKU while Shopify's barcode search still misses it", async () => {
    const queries: string[] = [];
    const graphql: AdminGraphql = async (_query, vars) => {
      const q = String(vars!.query);
      queries.push(q);
      const node = { legacyResourceId: "3001", sku: "777", barcodes: { nodes: [{ value: "777" }] }, title: "Default Title", product: { title: "New lotion" } };
      return { productVariants: { nodes: q === 'sku:"777"' ? [node] : [] } };
    };
    expect((await findVariantsByCode(graphql, "777")).map((i) => i.itemId)).toEqual(["3001"]);
    expect(queries).toEqual(['barcode:"777" OR sku:"777"', 'sku:"777"']);
    // A code nobody has is still not found.
    expect(await findVariantsByCode(graphql, "778")).toEqual([]);
  });

  it("uses the only location, or the configured one, and refuses to guess", async () => {
    expect(await receivingLocation(fakeShopify().graphql, undefined)).toEqual({ id: LOCATION, name: "Shop" });
    const two = fakeShopify({ locations: 2 }).graphql;
    await expect(receivingLocation(two, undefined)).rejects.toThrow(/more than one location/);
    expect((await receivingLocation(two, "Back room 1")).id).toBe("gid://shopify/Location/11");
    expect((await receivingLocation(two, "9")).id).toBe(LOCATION);
    await expect(receivingLocation(two, "Warehouse")).rejects.toThrow(/isn't one of/);
  });
});
