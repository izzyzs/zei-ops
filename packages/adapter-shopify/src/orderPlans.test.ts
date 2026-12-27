import { describe, expect, it } from "vitest";
import { typedItemId, type OrderPlan, type PlanLine } from "@zei-ops/core";
import { arrivedSince, listPlans, loadPlan, orderableItems, PlanChanged, receivedLinesFor, savePlan } from "./orderPlans";
import type { AdminGraphql } from "./setup/runSetup";

const acme = { id: "gid://shopify/Metaobject/900", handle: "acme", name: "Acme Wholesale" };

/** In-memory metaobjects that logs every operation, and every record type a mutation names. */
function fakeShopify() {
  const objects = new Map<string, { id: string; type: string; handle: string; updatedAt: string; fields: Map<string, string> }>();
  const calls: { op: string; types: string[] }[] = [];
  let n = 0;
  let failPlan = false;
  const upsert = (type: string, handle: string, fields: { key: string; value: string }[]) => {
    const key = `${type}/${handle}`;
    const o = objects.get(key) ?? { id: `gid://shopify/Metaobject/${++n}`, type, handle, updatedAt: "", fields: new Map() };
    for (const f of fields) f.value ? o.fields.set(f.key, f.value) : o.fields.delete(f.key);
    o.updatedAt = new Date(Date.UTC(2026, 11, 26) + ++n * 1000).toISOString();
    objects.set(key, o);
    return { metaobject: { id: o.id, updatedAt: o.updatedAt }, userErrors: [] };
  };
  const node = (o: any) => o && { id: o.id, handle: o.handle, updatedAt: o.updatedAt, fields: [...o.fields].map(([key, value]) => ({ key, value })) };
  const byId = (id: string) => [...objects.values()].find((o) => o.id === id) ?? null;
  const graphql: AdminGraphql = async (query, vars: any = {}) => {
    const [, kind, op] = /(query|mutation)\s+(\w+)/.exec(query)!;
    calls.push({ op: op!, types: kind === "mutation" ? [...query.matchAll(/type: "(\w+)"/g)].map((m) => m[1]!) : [] });
    switch (op) {
      case "OrderPlanByHandle":
        return { metaobjectByHandle: node(objects.get(`order_plan/${vars.handle}`)) ?? null };
      case "OrderPlans":
        return { metaobjects: { pageInfo: { hasNextPage: false }, nodes: [...objects.values()].filter((o) => o.type === "order_plan").map(node) } };
      case "OrderPlanLines":
        return { nodes: vars.ids.map((id: string) => node(byId(id))) };
      case "UpsertOrderPlan":
        if (failPlan) throw new Error("connection lost");
        return { metaobjectUpsert: upsert("order_plan", vars.handle, vars.fields) };
      case "UpsertOrderPlanLines":
        return Object.fromEntries(Object.keys(vars).filter((k) => k[0] === "h").map((k) => [`m${k.slice(1)}`, upsert("order_plan_line", vars[k], vars[`f${k.slice(1)}`])]));
      case "DeleteOrderPlanLines":
        for (const id of Object.values(vars) as string[]) {
          const o = byId(id)!;
          expect(o.type).toBe("order_plan_line");
          objects.delete(`${o.type}/${o.handle}`);
        }
        return {};
      default:
        throw new Error(`Unexpected operation ${op}`);
    }
  };
  return { graphql, objects, calls, fail: (v: boolean) => (failPlan = v) };
}

const line = (itemId: string, over: Partial<PlanLine> = {}): PlanLine => ({ itemId, suggestedQty: 12, approvedQty: 12, unitCost: "2.50", belowMoq: false, packSize: 12, requestRefs: [], ...over });
const plan = (over: Partial<OrderPlan> = {}): OrderPlan => ({
  handle: "plan-acme-2026-12-26-1",
  distributorHandle: "acme",
  status: "draft",
  plannedDate: "2026-12-26",
  daysToNextOrder: 14,
  recentDays: 60,
  budget: "500",
  lines: [
    line("1", { mustHave: true, shelfCount: 0, requestRefs: ["gid://shopify/Metaobject/71"], offerRef: "gid://shopify/Metaobject/50" }),
    line("2", { unitCost: "0.833334", belowMoq: true, dozenPrice: "10" }),
  ],
  ...over,
});

describe("savePlan", () => {
  it("saves a plan that reads back the same", async () => {
    const s = fakeShopify();
    await savePlan(s.graphql, plan(), acme, null);
    const back = (await loadPlan(s.graphql, "plan-acme-2026-12-26-1", [acme]))!;
    expect(back).toMatchObject({ ...plan({ budget: "500.00" }), lines: [plan().lines[0], line("2", { belowMoq: true, dozenPrice: "10.00", unitCost: "0.83" })] });
    expect(await listPlans(s.graphql, [acme])).toMatchObject([{ handle: back.handle, status: "draft", distributorHandle: "acme", lineIds: [expect.any(String), expect.any(String)] }]);
  });

  it("P4: saving, editing, sending and dropping lines write only order_plan and order_plan_line", async () => {
    const s = fakeShopify();
    let p = await savePlan(s.graphql, plan(), acme, null);
    p = await savePlan(s.graphql, { ...p, lines: [line("1"), line("3")] }, acme, p.version);
    p = await savePlan(s.graphql, { ...p, status: "sent", sentAt: "2026-12-26T15:00:00.000Z" }, acme, p.version);
    await savePlan(s.graphql, { ...p, status: "received", lines: p.lines.map((l) => ({ ...l, receivedQty: 5 })) }, acme, p.version);
    const written = new Set(s.calls.flatMap((c) => c.types));
    expect([...written].sort()).toEqual(["order_plan", "order_plan_line"]);
    expect(new Set(s.calls.map((c) => c.op))).toEqual(new Set(["OrderPlanByHandle", "OrderPlanLines", "UpsertOrderPlanLines", "UpsertOrderPlan", "DeleteOrderPlanLines"]));
    expect([...s.objects.values()].filter((o) => o.type === "order_plan_line").map((o) => o.handle.replace(/-[a-z0-9]+$/, ""))).toEqual(["plan-acme-2026-12-26-1-v1", "plan-acme-2026-12-26-1-v3"]);
  });

  it("keeps the new-item share, and a product typed on the order without a store item (P4: it makes none)", async () => {
    const s = fakeShopify();
    const typed = { name: "Shea Curl Cream 12 oz", itemNumber: "SC-12" };
    const lines = [line(typedItemId(typed), { typed, newItem: true, requestRefs: ["gid://shopify/Metaobject/71"] }), line(typedItemId({ name: "No number" }), { typed: { name: "No number" } })];
    const p = await savePlan(s.graphql, plan({ lines, newItemShare: 0 }), acme, null);
    const back = (await loadPlan(s.graphql, p.handle, [acme]))!;
    expect(back.lines).toEqual(lines);
    expect(back.newItemShare).toBe(0);
    expect([...new Set(s.calls.flatMap((c) => c.types))].sort()).toEqual(["order_plan", "order_plan_line"]);
    expect([...s.objects.values()].filter((o) => o.type === "order_plan_line").some((o) => o.fields.has("variant"))).toBe(false);
    const again = await savePlan(s.graphql, { ...back, newItemShare: undefined }, acme, back.version);
    expect((await loadPlan(s.graphql, again.handle, [acme]))!.newItemShare).toBeUndefined();
  });

  it("writes only the lines that changed, and clears values taken off a line", async () => {
    const s = fakeShopify();
    const p = await savePlan(s.graphql, plan(), acme, null);
    s.calls.length = 0;
    await savePlan(s.graphql, p, acme, p.version);
    expect(s.calls.map((c) => c.op)).not.toContain("UpsertOrderPlanLines");
    const again = (await loadPlan(s.graphql, p.handle, [acme]))!;
    await savePlan(s.graphql, { ...again, budget: undefined, lines: [line("1", { requestRefs: [] }), again.lines[1]!] }, acme, again.version);
    const back = (await loadPlan(s.graphql, p.handle, [acme]))!;
    expect(back.budget).toBeUndefined();
    expect(back.lines[0]).toEqual(line("1"));
  });

  it("a retry after a cut-off or unanswered save makes no second plan", async () => {
    const s = fakeShopify();
    s.fail(true);
    await expect(savePlan(s.graphql, plan(), acme, null)).rejects.toThrow("connection lost");
    expect(await listPlans(s.graphql, [acme])).toEqual([]);
    s.fail(false);
    await savePlan(s.graphql, plan(), acme, null);
    await savePlan(s.graphql, plan(), acme, null); // the answer to the first got lost
    expect([...s.objects.values()].map((o) => o.type).sort()).toEqual(["order_plan", "order_plan_line", "order_plan_line"]);
  });

  it("a save cut off half way leaves the saved order whole, and keeps no value that was taken off", async () => {
    const s = fakeShopify();
    const p = await savePlan(s.graphql, plan(), acme, null);
    s.fail(true);
    const edited = { ...p, lines: [line("1", { approvedQty: 99 }), p.lines[1]!] };
    await expect(savePlan(s.graphql, edited, acme, p.version)).rejects.toThrow("connection lost");
    expect((await loadPlan(s.graphql, p.handle, [acme]))!.lines[0]).toEqual(plan().lines[0]);
    s.fail(false);
    await savePlan(s.graphql, { ...edited, lines: [line("1"), p.lines[1]!] }, acme, p.version);
    expect((await loadPlan(s.graphql, p.handle, [acme]))!.lines[0]).toEqual(line("1"));
  });

  it("of two saves at the same moment, one wins whole and the other is told", async () => {
    const s = fakeShopify();
    const p = await savePlan(s.graphql, plan(), acme, null);
    const edit = (approvedQty: number) => savePlan(s.graphql, { ...p, lines: p.lines.map((l) => ({ ...l, approvedQty })) }, acme, p.version);
    const results = await Promise.allSettled([edit(1), edit(2)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((await loadPlan(s.graphql, p.handle, [acme]))!.lines.map((l) => l.approvedQty)).toEqual([1, 1]);
  });

  it("refuses to save over someone else's change, or over another plan", async () => {
    const s = fakeShopify();
    const mine = await savePlan(s.graphql, plan(), acme, null);
    await savePlan(s.graphql, { ...mine, daysToNextOrder: 21 }, acme, mine.version);
    await expect(savePlan(s.graphql, { ...mine, daysToNextOrder: 7 }, acme, mine.version)).rejects.toThrow(PlanChanged);
    await expect(savePlan(s.graphql, plan({ lines: [line("9")] }), acme, null)).rejects.toThrow(PlanChanged);
  });

  it("refuses more than 1,024 lines, a product twice, and another distributor", async () => {
    const s = fakeShopify();
    await expect(savePlan(s.graphql, plan({ lines: Array.from({ length: 1025 }, (_, i) => line(String(i))) }), acme, null)).rejects.toThrow("1024");
    await expect(savePlan(s.graphql, plan({ lines: [line("1"), line("1")] }), acme, null)).rejects.toThrow("twice");
    await expect(savePlan(s.graphql, plan({ distributorHandle: "other", lines: [] }), acme, null)).rejects.toThrow("not for acme");
  });
});

describe("what the list reads", () => {
  it("reads units from invoices opened after a time, from the given distributors, with lots only the ledger knows", async () => {
    const receipt = (handle: string, distributor: string, startedAt: string, updatedAt: string) => ({ handle, updatedAt, distributor: { value: distributor }, startedAt: { value: startedAt } });
    const lot = (receipt: string, item: string, quantity: string) => ({
      id: `id-${receipt}-${item}`,
      handle: `lot-${receipt.slice(8)}-v${item}`,
      fields: [
        { key: "variant", value: `gid://shopify/ProductVariant/${item}` }, { key: "quantity_received", value: quantity },
        { key: "receipt", value: receipt, reference: { handle: receipt } }, { key: "distributor", value: acme.id, reference: { handle: "acme" } },
      ],
    });
    const lots = [lot("receipt-acme-1", "5", "7"), lot("receipt-acme-1", "6", "0"), lot("receipt-acme-1", "8", "2")];
    const opened: string[] = [];
    const graphql: AdminGraphql = async (query, vars: any) => {
      if (query.includes("ReceiptsSince")) {
        return {
          metaobjects: {
            pageInfo: { hasNextPage: true, endCursor: "x" },
            nodes: [
              receipt("receipt-acme-1", acme.id, "2026-12-20T00:00:00Z", "2026-12-21T00:00:00Z"),
              receipt("receipt-other-2", "other", "2026-12-20T00:00:00Z", "2026-12-20T00:00:00Z"),
              receipt("receipt-acme-3", acme.id, "2026-12-01T00:00:00Z", "2026-12-19T00:00:00Z"),
              receipt("receipt-acme-4", acme.id, "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z"),
            ],
          },
        };
      }
      if (query.includes("ReceiptByHandle")) return opened.push(vars.handle), { metaobjectByHandle: { id: "r1", handle: vars.handle, fields: [] } };
      if (query.includes("ReceivingSearch")) return { metaobjects: { pageInfo: { hasNextPage: false }, nodes: lots.slice(0, 2).map((l) => ({ id: l.id })) } };
      if (query.includes("ReceivingByIds")) return { nodes: lots.filter((l) => vars.ids.includes(l.id)) };
      if (query.includes("ReceivingByHandles")) return { n0: lots.find((l) => l.handle === vars.h0) ?? null };
      throw new Error(query);
    };
    const ledgerLotsByPrefix = async (prefix: string) => [`${prefix}8`];
    const got = await arrivedSince(graphql, [acme], "2026-12-10T00:00:00Z", { ledgerLotsByPrefix });
    expect(got).toEqual([5, 8].map((i) => ({ distributorHandle: "acme", itemId: String(i), units: i === 5 ? 7 : 2, openedAt: "2026-12-20T00:00:00Z" })));
    expect(new Set(opened)).toEqual(new Set(["receipt-acme-1"]));
  });

  it("gives null on hand for a product without tracked stock", async () => {
    const node = (id: string, tracked: boolean, level: object | null) => ({ legacyResourceId: id, title: "Default Title", sku: "", barcode: "123", price: "5.00", product: { title: `Gel ${id}` }, inventoryItem: { tracked, unitCost: null, inventoryLevel: level } });
    const graphql: AdminGraphql = async () => ({ nodes: [node("1", true, { quantities: [{ quantity: 4 }] }), node("2", false, { quantities: [{ quantity: 4 }] }), node("3", true, null), null] });
    expect((await orderableItems(graphql, "loc", ["1", "2", "3", "4"])).map((i) => [i.itemId, i.title, i.onHand])).toEqual([["1", "Gel 1", 4], ["2", "Gel 2", null], ["3", "Gel 3", null]]);
  });

  it("finds the lines on received plans that link to a request, past the first page", async () => {
    const plans: Record<string, string> = { l1: "cancelled", l2: "received", l3: "draft" };
    const graphql: AdminGraphql = async (query, vars: any) => {
      if (query.includes("RequestReferrers")) {
        if (vars.ids) return { nodes: [{ id: "a", referencedBy: { pageInfo: { hasNextPage: true, endCursor: "1" }, nodes: [] } }, null] };
        const nodes = vars.after === "2" ? [{ referencer: { id: "l2", type: "order_plan_line" } }] : [{ referencer: { id: "l1", type: "order_plan_line" } }, { referencer: { id: "l3", type: "order_plan_line" } }, { referencer: {} }];
        return { node: { referencedBy: { pageInfo: { hasNextPage: vars.after !== "2", endCursor: "2" }, nodes } } };
      }
      return { nodes: vars.ids.map((id: string) => ({ id, fields: [{ key: "variant", value: "gid://shopify/ProductVariant/5" }, { key: "received_qty", value: "3" }], referencedBy: { nodes: [{ referencer: { type: "order_plan", status: { value: plans[id] } } }] } })) };
    };
    expect(await receivedLinesFor(graphql, ["a"])).toMatchObject([{ itemId: "5", receivedQty: 3 }]);
  });
});
