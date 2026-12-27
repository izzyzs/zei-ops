/**
 * Build order on Shopify: the `order_plan` and `order_plan_line` records, and
 * what the screen reads to fill its list (prices, stock, what arrived). The
 * only place that knows the plans' field keys. Every write is an upsert by
 * handle, and Build order writes nothing but these two record types (P4).
 */

import { fingerprint, fromMicros, isTypedId, MAX_PLAN_LINES, toMicros, typedItemId, type ArrivedUnits, type OrderPlan, type PlanLine, type PlanStatus } from "@zei-ops/core";
import { variantGid, type DistributorRecord } from "./offers";
import { receivingRecords, type ReceivingRecordsOptions } from "./receiving";
import type { AdminGraphql } from "./setup/runSetup";

const numericId = (gid: string) => gid.slice(gid.lastIndexOf("/") + 1);
const errors = (list: { message: string }[]) => list.map((e) => e.message).join("; ");
/** A money field keeps cents. */
const money = (amount: string) => JSON.stringify({ amount: fromMicros(toMicros(amount), 2), currency_code: "USD" });
const readMoney = (value: string | undefined) => (value ? Number(JSON.parse(value).amount).toFixed(2) : undefined);

type Field = { key: string; value: string };
type FieldNode = { key: string; value: string | null };

export function planLineFields(l: PlanLine): Field[] {
  const text = (key: string, value: string | number | boolean | undefined): Field => ({ key, value: value === undefined ? "" : String(value) });
  return [
    { key: "variant", value: isTypedId(l.itemId) ? "" : variantGid(l.itemId) },
    text("typed_name", l.typed?.name),
    text("typed_item_number", l.typed?.itemNumber),
    text("offer", l.offerRef),
    text("suggested_qty", l.suggestedQty),
    text("approved_qty", l.approvedQty),
    { key: "unit_cost", value: l.unitCost ? money(l.unitCost) : "" },
    { key: "dozen_price", value: l.dozenPrice ? money(l.dozenPrice) : "" },
    text("below_moq", l.belowMoq),
    text("pack_size", l.packSize),
    text("must_have", l.mustHave ?? false),
    text("shelf_count", l.shelfCount),
    { key: "requests", value: l.requestRefs.length ? JSON.stringify(l.requestRefs) : "" },
    text("received_qty", l.receivedQty),
    text("new_item", l.newItem || undefined),
  ].filter((f) => f.value);
}

/**
 * `{plan}-v{variant id}-{fingerprint of the values}`, where a product typed on
 * the order has `typed-…` for the variant id. A changed line is a new
 * record and the plan is switched to it last, so a save cut off half way
 * leaves the saved order whole, and a retry lands on the same records.
 */
export const planLineHandle = (plan: string, l: PlanLine) => `${plan}-v${l.itemId}-${fingerprint(JSON.stringify(planLineFields(l)))}`;

export function planLineFromFields(fields: FieldNode[]): PlanLine {
  const f = new Map(fields.map((x) => [x.key, x.value ?? undefined]));
  const int = (key: string) => (f.get(key) ? Number(f.get(key)) : undefined);
  const name = f.get("typed_name");
  const typed = name ? { name, ...(f.get("typed_item_number") ? { itemNumber: f.get("typed_item_number")! } : {}) } : undefined;
  const line: PlanLine = {
    itemId: typed ? typedItemId(typed) : numericId(f.get("variant") ?? ""),
    ...(typed ? { typed } : {}),
    suggestedQty: int("suggested_qty") ?? 0,
    approvedQty: int("approved_qty") ?? 0,
    belowMoq: f.get("below_moq") === "true",
    requestRefs: f.get("requests") ? (JSON.parse(f.get("requests")!) as string[]) : [],
  };
  if (f.get("offer")) line.offerRef = f.get("offer");
  if (f.get("unit_cost")) line.unitCost = readMoney(f.get("unit_cost"));
  if (f.get("dozen_price")) line.dozenPrice = readMoney(f.get("dozen_price"));
  if (int("pack_size")) line.packSize = int("pack_size");
  if (f.get("must_have") === "true") line.mustHave = true;
  if (int("shelf_count") !== undefined) line.shelfCount = int("shelf_count");
  if (int("received_qty") !== undefined) line.receivedQty = int("received_qty");
  if (f.get("new_item") === "true") line.newItem = true;
  return line;
}

export function planFields(p: Omit<OrderPlan, "lines">, distributor: DistributorRecord, lineIds: string[]): Field[] {
  if (p.distributorHandle !== distributor.handle) throw new Error(`Plan ${p.handle} is not for ${distributor.handle}`);
  return [
    { key: "label", value: `${distributor.name} · ${p.plannedDate} · ${p.status}` },
    { key: "distributor", value: distributor.id },
    { key: "status", value: p.status },
    { key: "planned_date", value: p.plannedDate },
    { key: "days_to_next_order", value: String(p.daysToNextOrder) },
    { key: "recent_days", value: p.recentDays ? String(p.recentDays) : "" },
    { key: "sent_at", value: p.sentAt ?? "" },
    { key: "budget", value: p.budget ? money(p.budget) : "" },
    { key: "new_item_share", value: p.newItemShare === undefined ? "" : String(p.newItemShare) },
    { key: "lines", value: JSON.stringify(lineIds) },
    { key: "notes", value: p.notes ?? "" },
  ];
}

/** A plan without its lines, as the list of plans shows it. */
export interface PlanSummary extends Omit<OrderPlan, "lines"> {
  id: string;
  /** Changes with every save, so a page can tell that someone else saved in between. */
  version: string;
  lineIds: string[];
}

export interface StoredPlan extends OrderPlan {
  id: string;
  version: string;
}

function summaryOf(n: any, distributors: Map<string, string>): PlanSummary {
  const f = new Map((n.fields as FieldNode[]).map((x) => [x.key, x.value ?? undefined]));
  const out: PlanSummary = {
    id: n.id,
    handle: n.handle,
    version: n.updatedAt,
    distributorHandle: distributors.get(f.get("distributor") ?? "") ?? "",
    status: (f.get("status") ?? "draft") as PlanStatus,
    plannedDate: f.get("planned_date") ?? "",
    daysToNextOrder: Number(f.get("days_to_next_order") ?? 0),
    lineIds: f.get("lines") ? (JSON.parse(f.get("lines")!) as string[]) : [],
  };
  if (f.get("recent_days")) out.recentDays = Number(f.get("recent_days"));
  if (f.get("sent_at")) out.sentAt = new Date(f.get("sent_at")!).toISOString();
  if (f.get("budget")) out.budget = readMoney(f.get("budget"));
  if (f.get("new_item_share")) out.newItemShare = Number(f.get("new_item_share"));
  if (f.get("notes")) out.notes = f.get("notes");
  return out;
}

const PLAN = `id handle updatedAt fields { key value }`;

const LIST = `#graphql
  query OrderPlans($after: String) {
    metaobjects(type: "order_plan", first: 50, after: $after, sortKey: "updated_at", reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes { ${PLAN} }
    }
  }`;

const byGid = (distributors: DistributorRecord[]) => new Map(distributors.map((d) => [d.id, d.handle]));

/** Saved plans, most recently changed first. */
export async function listPlans(graphql: AdminGraphql, distributors: DistributorRecord[], limit = 1000): Promise<PlanSummary[]> {
  const out: PlanSummary[] = [];
  for (let after: string | null = null; out.length < limit; ) {
    const page: any = (await graphql(LIST, { after })).metaobjects;
    out.push(...page.nodes.map((n: any) => summaryOf(n, byGid(distributors))));
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return out.slice(0, limit);
}

const LINES = `#graphql
  query OrderPlanLines($ids: [ID!]!) {
    nodes(ids: $ids) { ... on Metaobject { id fields { key value } } }
  }`;

/** Lines by item, in the order given, with their record ids. One deleted in Admin is left out. */
async function linesById(graphql: AdminGraphql, ids: string[]): Promise<Map<string, { id: string; line: PlanLine }>> {
  const out = new Map<string, { id: string; line: PlanLine }>();
  for (let i = 0; i < ids.length; i += 100) {
    const nodes: any[] = (await graphql(LINES, { ids: ids.slice(i, i + 100) })).nodes;
    for (const n of nodes) {
      if (!n?.id) continue;
      const line = planLineFromFields(n.fields);
      out.set(line.itemId, { id: n.id, line });
    }
  }
  return out;
}

export async function withLines(graphql: AdminGraphql, plan: PlanSummary): Promise<StoredPlan> {
  const { lineIds, ...rest } = plan;
  return { ...rest, lines: [...(await linesById(graphql, lineIds)).values()].map((x) => x.line) };
}

const BY_HANDLE = `#graphql
  query OrderPlanByHandle($handle: String!) {
    metaobjectByHandle(handle: { type: "order_plan", handle: $handle }) { ${PLAN} }
  }`;

async function summaryByHandle(graphql: AdminGraphql, handle: string, distributors: DistributorRecord[]): Promise<PlanSummary | null> {
  const n = (await graphql(BY_HANDLE, { handle })).metaobjectByHandle;
  return n ? summaryOf(n, byGid(distributors)) : null;
}

export async function loadPlan(graphql: AdminGraphql, handle: string, distributors: DistributorRecord[]): Promise<StoredPlan | null> {
  const s = await summaryByHandle(graphql, handle, distributors);
  return s ? withLines(graphql, s) : null;
}

const UPSERT_PLAN = `#graphql
  mutation UpsertOrderPlan($handle: String!, $fields: [MetaobjectFieldInput!]!) {
    metaobjectUpsert(handle: { type: "order_plan", handle: $handle }, metaobject: { fields: $fields }) {
      metaobject { id updatedAt }
      userErrors { field message }
    }
  }`;

/** Upserts lines 20 to a call and returns their ids by item. */
async function upsertLines(graphql: AdminGraphql, plan: string, lines: PlanLine[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 20) {
    const batch = lines.slice(i, i + 20);
    const mutation = `#graphql
      mutation UpsertOrderPlanLines(${batch.map((_, n) => `$h${n}: String!, $f${n}: [MetaobjectFieldInput!]!`).join(", ")}) {
        ${batch
          .map((_, n) => `m${n}: metaobjectUpsert(handle: { type: "order_plan_line", handle: $h${n} }, metaobject: { fields: $f${n} }) { metaobject { id } userErrors { field message } }`)
          .join("\n        ")}
      }`;
    const vars = Object.fromEntries(batch.flatMap((l, n) => [[`h${n}`, planLineHandle(plan, l)], [`f${n}`, planLineFields(l)]]));
    const res = await graphql(mutation, vars);
    batch.forEach((l, n) => {
      const r = res[`m${n}`];
      if (r.userErrors.length) throw new Error(`Order line for product ${l.itemId} not saved: ${errors(r.userErrors)}`);
      ids.set(l.itemId, r.metaobject.id);
    });
  }
  return ids;
}

/** Lines replaced or taken off. The plan no longer lists them, so one that can't be deleted does no harm. */
async function deleteLines(graphql: AdminGraphql, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 20) {
    const batch = ids.slice(i, i + 20);
    const mutation = `#graphql
      mutation DeleteOrderPlanLines(${batch.map((_, n) => `$i${n}: ID!`).join(", ")}) {
        ${batch.map((_, n) => `m${n}: metaobjectDelete(id: $i${n}) { deletedId userErrors { field message } }`).join("\n        ")}
      }`;
    await graphql(mutation, Object.fromEntries(batch.map((id, n) => [`i${n}`, id]))).catch((e) => console.error("Order lines not deleted", e));
  }
}

/** Someone else saved the plan after this page read it. */
export class PlanChanged extends Error {
  constructor() {
    super("This order was changed somewhere else since you opened it. Open it again to see the latest, then make your change.");
    this.name = "PlanChanged";
  }
}

const same = (a: PlanLine, b: PlanLine) => JSON.stringify(planLineFields(a)) === JSON.stringify(planLineFields(b));

/** Saves of one plan in this app run one after another. */
const saving = new Map<string, Promise<unknown>>();

/**
 * Saves a plan: the lines first, then the plan that lists them, so a save cut
 * off half way leaves the last complete plan in place and a retry finishes
 * it. `version` is what the page last read, or null for a plan it is saving
 * for the first time. A save whose answer got lost finds its own result
 * already there; saving it again changes nothing.
 */
export async function savePlan(graphql: AdminGraphql, plan: OrderPlan, distributor: DistributorRecord, version: string | null): Promise<StoredPlan> {
  const key = `${distributor.id}/${plan.handle}`;
  const turn = (saving.get(key) ?? Promise.resolve()).catch(() => {}).then(() => saveNow(graphql, plan, distributor, version));
  saving.set(key, turn);
  try {
    return await turn;
  } finally {
    if (saving.get(key) === turn) saving.delete(key);
  }
}

async function saveNow(graphql: AdminGraphql, plan: OrderPlan, distributor: DistributorRecord, version: string | null): Promise<StoredPlan> {
  if (plan.lines.length > MAX_PLAN_LINES) throw new Error(`An order can hold ${MAX_PLAN_LINES} products. This one has ${plan.lines.length}.`);
  if (new Set(plan.lines.map((l) => l.itemId)).size !== plan.lines.length) throw new Error("A product is on this order twice.");
  const read = () => summaryByHandle(graphql, plan.handle, [distributor]);
  const found = await read();
  if ((found?.version ?? null) !== version) {
    const stored = found && (await withLines(graphql, found));
    if (stored && isSame(stored, plan, distributor)) return stored;
    throw new PlanChanged();
  }
  const before = found ? await linesById(graphql, found.lineIds) : new Map<string, { id: string; line: PlanLine }>();
  const changed = plan.lines.filter((l) => !before.has(l.itemId) || !same(before.get(l.itemId)!.line, l));
  const ids = new Map([...before].map(([itemId, b]) => [itemId, b.id]));
  for (const [itemId, id] of await upsertLines(graphql, plan.handle, changed)) ids.set(itemId, id);
  const lineIds = plan.lines.map((l) => ids.get(l.itemId)!);
  const all = planFields(plan, distributor, lineIds);
  // On a new plan, empty fields are left out; on a saved one they clear the old value.
  const fields = found ? all : all.filter((f) => f.value);
  // Once more, now that the slow part is done: someone may have saved from Admin or another machine.
  if (((await read())?.version ?? null) !== version) throw new PlanChanged();
  const r: any = (await graphql(UPSERT_PLAN, { handle: plan.handle, fields })).metaobjectUpsert;
  if (r.userErrors.length) throw new Error(`Order not saved: ${errors(r.userErrors)}`);
  const kept = new Set(lineIds);
  await deleteLines(graphql, [...before.values()].map((b) => b.id).filter((id) => !kept.has(id)));
  return { ...plan, id: r.metaobject.id, version: r.metaobject.updatedAt };
}

const isSame = (a: OrderPlan, b: OrderPlan, d: DistributorRecord) =>
  a.lines.length === b.lines.length &&
  a.lines.every((l, i) => l.itemId === b.lines[i]!.itemId && same(l, b.lines[i]!)) &&
  JSON.stringify(planFields(a, d, [])) === JSON.stringify(planFields(b, d, []));

// ---------------------------------------------------------------- what the list needs

const ITEMS = `#graphql
  query BuildOrderItems($ids: [ID!]!, $location: ID!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        legacyResourceId title sku barcode price
        selectedOptions { name value }
        product { title status }
        inventoryItem {
          tracked
          unitCost { amount }
          inventoryLevel(locationId: $location) { quantities(names: ["on_hand"]) { quantity } }
        }
      }
    }
  }`;

export interface OrderableItem {
  itemId: string;
  title: string;
  sku?: string;
  barcode?: string;
  /** From the variant's Color and Size options, when it has them. */
  color?: string;
  size?: string;
  price: string | null;
  /** Shopify's "Cost per item". */
  costPerItem: string | null;
  /** Null when Shopify doesn't track this product's stock at the location. */
  onHand: number | null;
  /** Set when the product is archived or a draft in Shopify, so it can't be sold. */
  inactive?: "archived" | "draft";
}

/** What the screen needs to know about each product. One that no longer exists is left out. */
export async function orderableItems(graphql: AdminGraphql, locationId: string, itemIds: string[]): Promise<OrderableItem[]> {
  const out: OrderableItem[] = [];
  const unique = [...new Set(itemIds)];
  for (let i = 0; i < unique.length; i += 100) {
    const nodes: any[] = (await graphql(ITEMS, { ids: unique.slice(i, i + 100).map(variantGid), location: locationId })).nodes;
    for (const n of nodes) {
      if (!n?.legacyResourceId) continue;
      const level = n.inventoryItem?.inventoryLevel;
      const option = (name: RegExp) => (n.selectedOptions ?? []).find((o: { name: string; value: string }) => name.test(o.name.trim()))?.value;
      const [color, size] = [option(/^colou?r$/i), option(/^size$/i)];
      out.push({
        itemId: String(n.legacyResourceId),
        title: [n.product?.title, n.title && n.title !== "Default Title" ? n.title : null].filter(Boolean).join(" · "),
        ...(n.sku ? { sku: n.sku } : {}),
        ...(n.barcode ? { barcode: n.barcode } : {}),
        ...(color ? { color } : {}),
        ...(size ? { size } : {}),
        price: n.price ?? null,
        costPerItem: n.inventoryItem?.unitCost?.amount ?? null,
        onHand: n.inventoryItem?.tracked && level ? (level.quantities[0]?.quantity ?? 0) : null,
        ...(n.product?.status === "ARCHIVED" ? { inactive: "archived" as const } : n.product?.status === "DRAFT" ? { inactive: "draft" as const } : {}),
      });
    }
  }
  return out;
}

const RECEIPTS = `#graphql
  query ReceiptsSince($after: String) {
    metaobjects(type: "receipt", first: 100, after: $after, sortKey: "updated_at", reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes { handle updatedAt distributor: field(key: "distributor") { value } startedAt: field(key: "started_at") { value } }
    }
  }`;

/** Units received from these distributors on invoices opened after `since`. `options` adds the lots the cost ledger knows, so a lagging search can't hide one. */
export async function arrivedSince(graphql: AdminGraphql, distributors: DistributorRecord[], since: string, options: ReceivingRecordsOptions = {}): Promise<ArrivedUnits[]> {
  if (!distributors.length) return [];
  const byId = new Map(distributors.map((d) => [d.id, d]));
  const from = Date.parse(since);
  const receipts: { handle: string; distributor: DistributorRecord; openedAt: string }[] = [];
  // Newest change first, and an invoice opened after `since` also changed after it.
  for (let after: string | null = null, more = true; more; ) {
    const page: any = (await graphql(RECEIPTS, { after })).metaobjects;
    for (const n of page.nodes) {
      if (Date.parse(n.updatedAt) < from) more = false;
      const distributor = byId.get(n.distributor?.value ?? "");
      const openedAt = n.startedAt?.value;
      if (distributor && openedAt && Date.parse(openedAt) >= from) receipts.push({ handle: n.handle, distributor, openedAt });
    }
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  const out: ArrivedUnits[] = [];
  // Several at a time: a few months of invoices one by one would keep the page waiting.
  for (let i = 0; i < receipts.length; i += 8) {
    const batch = receipts.slice(i, i + 8);
    const lots = await Promise.all(batch.map((r) => receivingRecords(graphql, r.distributor, options).lotsForReceipt(r.handle)));
    batch.forEach((r, n) => {
      for (const lot of lots[n]!) if (lot.quantityReceived > 0) out.push({ distributorHandle: r.distributor.handle, itemId: lot.itemId, units: lot.quantityReceived, openedAt: r.openedAt });
    });
  }
  return out;
}

const REFERRERS = `#graphql
  query RequestReferrers($id: ID!, $after: String) {
    node(id: $id) {
      ... on Metaobject {
        referencedBy(first: 50, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { referencer { ... on Metaobject { id type } } }
        }
      }
    }
  }`;

const MANY_REFERRERS = `#graphql
  query ManyRequestReferrers($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Metaobject {
        id
        referencedBy(first: 20) {
          pageInfo { hasNextPage endCursor }
          nodes { referencer { ... on Metaobject { id type } } }
        }
      }
    }
  }`;

const LINE_PLANS = `#graphql
  query LinePlans($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Metaobject {
        id
        fields { key value }
        referencedBy(first: 3) { nodes { referencer { ... on Metaobject { type status: field(key: "status") { value } } } } }
      }
    }
  }`;

/** The lines that link to any of these requests and are on a plan marked received. */
export async function receivedLinesFor(graphql: AdminGraphql, requestIds: string[]): Promise<PlanLine[]> {
  const lineIds = new Set<string>();
  const keep = (refs: any) => {
    for (const n of refs?.nodes ?? []) if (n.referencer?.type === "order_plan_line") lineIds.add(n.referencer.id);
    return refs?.pageInfo.hasNextPage ? (refs.pageInfo.endCursor as string) : null;
  };
  for (let i = 0; i < requestIds.length; i += 25) {
    for (const n of (await graphql(MANY_REFERRERS, { ids: requestIds.slice(i, i + 25) })).nodes as any[]) {
      for (let after = keep(n?.referencedBy); after; ) after = keep((await graphql(REFERRERS, { id: n.id, after })).node?.referencedBy);
    }
  }
  const out: PlanLine[] = [];
  const all = [...lineIds];
  for (let i = 0; i < all.length; i += 25) {
    const nodes: any[] = (await graphql(LINE_PLANS, { ids: all.slice(i, i + 25) })).nodes;
    for (const n of nodes) if (n?.referencedBy?.nodes.some((x: any) => x.referencer?.type === "order_plan" && x.referencer.status?.value === "received")) out.push(planLineFromFields(n.fields));
  }
  return out;
}
