/**
 * The go-live opening step on Shopify (R7): bulk queries that read the
 * snapshot (every variant's on-hand at the store's location, its cost, its
 * lot list), the newest offer cost per variant, and opening lots already
 * written; and the lines for the bulk mutations that write the opening lots,
 * add them to each variant's lot list, and set Cost per item where the lot's
 * cost came from an offer. Nothing here changes stock: there is no inventory
 * quantity mutation in this file.
 */

import { OPENING_STOCK_DISTRIBUTOR, openingItemId, openingLotHandle, type ExistingOpeningLot, type OpeningPlanItem, type OpeningSnapshotRow } from "@zei-ops/core";
import { lotFields } from "./receiving";
import { NAMESPACE } from "./setup/definitions";
import type { AdminGraphql } from "./setup/runSetup";
import type { DistributorRecord } from "./offers";

const numericId = (gid: string) => gid.split("/").pop() ?? gid;
const errors = (list: { message: string }[]) => list.map((e) => e.message).join("; ");

// ---------------------------------------------------------------- reads (bulk queries)

export function snapshotQuery(locationId: string): string {
  return `{
  productVariants {
    edges {
      node {
        id
        inventoryItem {
          id
          tracked
          unitCost { amount }
          inventoryLevel(locationId: ${JSON.stringify(locationId)}) { quantities(names: ["on_hand"]) { name quantity } }
        }
        lots: metafield(namespace: "${NAMESPACE}", key: "receiving_lots") { value }
      }
    }
  }
}`;
}

export interface SnapshotVariant extends OpeningSnapshotRow {
  inventoryItemId: string;
  lotIds: string[];
}

/** A bad lot list stops the run: treating it as empty would drop the variant's existing lot links. */
function parseLotList(variantId: string, value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const list = JSON.parse(value);
    if (Array.isArray(list) && list.every((x) => typeof x === "string")) return list;
  } catch {
    /* falls through */
  }
  throw new Error(`The lot list of ${variantId} is not readable: ${value.slice(0, 80)}`);
}

/** An offer's unit cost, or null when it is missing or unreadable. */
function offerCost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const amount = String(JSON.parse(raw).amount ?? "");
    return /^\d+(\.\d+)?$/.test(amount) && Number(amount) > 0 ? amount : null;
  } catch {
    return null;
  }
}

/** A lot's unit cost, "0.00" for free goods, or null when it has none. */
function lotCost(raw: string | null | undefined): string | null {
  try {
    const amount = raw ? String(JSON.parse(raw).amount ?? "") : "";
    return /^\d+(\.\d+)?$/.test(amount) ? Number(amount).toFixed(2) : null;
  } catch {
    return null;
  }
}

/** The snapshot query's result lines → one row per variant. */
export function parseSnapshot(lines: any[]): SnapshotVariant[] {
  return lines
    .filter((l) => typeof l.id === "string" && l.id.includes("/ProductVariant/"))
    .map((l) => {
      const item = l.inventoryItem ?? {};
      const level = item.inventoryLevel;
      const onHand = item.tracked && level ? (level.quantities?.find((q: { name: string }) => q.name === "on_hand")?.quantity ?? null) : null;
      return {
        itemId: numericId(l.id),
        inventoryItemId: item.id ?? "",
        onHand: typeof onHand === "number" ? onHand : null,
        shopifyCost: item.unitCost?.amount != null ? String(item.unitCost.amount) : null,
        lotIds: parseLotList(l.id, l.lots?.value),
      };
    });
}

/**
 * Every variant's lot list, read again just before the lists are written, so
 * a lot added since the snapshot is kept (metafieldsSet replaces the list).
 */
export const LISTS_QUERY = `{
  productVariants {
    edges { node { id lots: metafield(namespace: "${NAMESPACE}", key: "receiving_lots") { value } } }
  }
}`;

export function parseLists(lines: any[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const l of lines) if (typeof l.id === "string" && l.id.includes("/ProductVariant/")) out.set(numericId(l.id), parseLotList(l.id, l.lots?.value));
  return out;
}

export const OFFERS_QUERY = `{
  metaobjects(type: "supplier_offer") {
    edges { node { id fields { key value } } }
  }
}`;

/** Each variant's newest offer cost (by price date; active offers first). */
export function newestOfferCosts(lines: any[]): Map<string, string> {
  const best = new Map<string, { date: string; active: boolean; cost: string }>();
  for (const l of lines) {
    if (!Array.isArray(l.fields)) continue;
    const f = new Map((l.fields as { key: string; value: string | null }[]).map((x) => [x.key, x.value]));
    const variant = f.get("variant");
    const cost = offerCost(f.get("unit_cost"));
    if (!variant || !cost) continue;
    const date = f.get("price_date") ?? "";
    const active = (f.get("status") ?? "active") === "active";
    const itemId = numericId(variant);
    const cur = best.get(itemId);
    if (!cur || Number(active) > Number(cur.active) || (active === cur.active && date > cur.date)) best.set(itemId, { date, active, cost });
  }
  return new Map([...best].map(([k, v]) => [k, v.cost]));
}

export const LOTS_QUERY = `{
  metaobjects(type: "receiving_lot") {
    edges { node { id handle fields { key value } } }
  }
}`;

/** Opening lots already in the store, by handle, with their ids. */
export function existingOpeningLots(lines: any[]): Map<string, ExistingOpeningLot & { id: string }> {
  const out = new Map<string, ExistingOpeningLot & { id: string }>();
  for (const l of lines) {
    if (typeof l.handle !== "string" || !l.handle.startsWith("opening-") || !Array.isArray(l.fields)) continue;
    const f = new Map((l.fields as { key: string; value: string | null }[]).map((x) => [x.key, x.value]));
    if (f.get("source") !== "opening") continue;
    out.set(l.handle, {
      id: l.id,
      quantityReceived: Number(f.get("quantity_received") ?? 0),
      unitCost: lotCost(f.get("unit_cost_paid")),
      dateReceived: f.get("date_received") ?? undefined,
      costBasis: (f.get("cost_basis") ?? "pending") as ExistingOpeningLot["costBasis"],
    });
  }
  return out;
}

// ---------------------------------------------------------------- the reserved distributor

const UPSERT_DISTRIBUTOR = `#graphql
  mutation EnsureOpeningDistributor($handle: MetaobjectHandleInput!, $metaobject: MetaobjectUpsertInput!) {
    metaobjectUpsert(handle: $handle, metaobject: $metaobject) { metaobject { id handle } userErrors { field message } }
  }`;

export const OPENING_DISTRIBUTOR_NAME = "Unknown (opening stock)";

/** The reserved distributor opening lots point to; upserted by handle, so safe to repeat. */
export async function ensureOpeningDistributor(graphql: AdminGraphql): Promise<DistributorRecord> {
  const r: any = (
    await graphql(UPSERT_DISTRIBUTOR, {
      handle: { type: "distributor", handle: OPENING_STOCK_DISTRIBUTOR },
      metaobject: { fields: [{ key: "name", value: OPENING_DISTRIBUTOR_NAME }] },
    })
  ).metaobjectUpsert;
  if (r.userErrors.length) throw new Error(errors(r.userErrors));
  return { id: r.metaobject.id, handle: OPENING_STOCK_DISTRIBUTOR, name: OPENING_DISTRIBUTOR_NAME };
}

// ---------------------------------------------------------------- writes (bulk mutation lines)

export const LOT_UPSERT_MUTATION = `mutation UpsertOpeningLot($handle: MetaobjectHandleInput!, $metaobject: MetaobjectUpsertInput!) {
  metaobjectUpsert(handle: $handle, metaobject: $metaobject) { metaobject { id handle } userErrors { field message } }
}`;

/** `reserved` is the opening-stock distributor; `others` are the ones past deliveries came from, by handle. */
export function lotUpsertLines(items: OpeningPlanItem[], reserved: DistributorRecord, others: Record<string, DistributorRecord> = {}): object[] {
  return items.map(({ lot }) => {
    const distributor = lot.distributorHandle === reserved.handle ? reserved : others[lot.distributorHandle];
    if (!distributor) throw new Error(`Past deliveries name the distributor ${lot.distributorHandle}, which isn't in the store.`);
    return { handle: { type: "receiving_lot", handle: lot.handle }, metaobject: { fields: lotFields(lot, { distributor }) } };
  });
}

export interface BulkLineResult {
  ids: Map<string, string>;
  failed: { line: number; error: string }[];
}

/** The lot upsert job's result lines → lot id by handle, and the lines that failed. */
export function parseLotUpsertResults(lines: any[]): BulkLineResult {
  const ids = new Map<string, string>();
  const failed: BulkLineResult["failed"] = [];
  for (const l of lines) {
    const r = l.data?.metaobjectUpsert;
    if (r?.metaobject?.id) ids.set(r.metaobject.handle, r.metaobject.id);
    const errs = [...(r?.userErrors ?? []), ...(l.errors ?? [])];
    if (errs.length || !r?.metaobject) failed.push({ line: Number(l.__lineNumber ?? -1), error: errs.length ? errors(errs) : "no result" });
  }
  return { ids, failed };
}

export const LIST_SET_MUTATION = `mutation SetOpeningLotList($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) { metafields { id } userErrors { field message } }
}`;

/** A product's opening lots, oldest first: the lot for unexplained units, then by date. */
const oldestFirst = (itemId: string, dates: ReadonlyMap<string, string | undefined>) => (a: string, b: string) =>
  Number(b === openingLotHandle(itemId)) - Number(a === openingLotHandle(itemId)) || (dates.get(a) ?? "").localeCompare(dates.get(b) ?? "") || a.localeCompare(b);

/**
 * Adds each variant's opening lots to its lot list, at the end (lists are
 * newest first and opening lots are the oldest). Lots already on the list are
 * left where they are; a variant missing none gets no line. `dates` gives
 * each lot's date, by handle.
 */
export function variantListLines(snapshot: SnapshotVariant[], lotIdsByHandle: Map<string, string>, dates: ReadonlyMap<string, string | undefined> = new Map()): object[] {
  const byItem = new Map<string, string[]>();
  for (const handle of lotIdsByHandle.keys()) {
    const itemId = openingItemId(handle);
    if (itemId) byItem.set(itemId, [...(byItem.get(itemId) ?? []), handle]);
  }
  const out: object[] = [];
  for (const v of snapshot) {
    const ids = (byItem.get(v.itemId) ?? [])
      .sort(oldestFirst(v.itemId, dates))
      .reverse()
      .map((h) => lotIdsByHandle.get(h)!)
      .filter((id) => !v.lotIds.includes(id));
    if (!ids.length) continue;
    out.push({
      metafields: [
        { ownerId: `gid://shopify/ProductVariant/${v.itemId}`, namespace: NAMESPACE, key: "receiving_lots", type: "list.metaobject_reference", value: JSON.stringify([...v.lotIds, ...ids]) },
      ],
    });
  }
  return out;
}

export const COST_MUTATION = `mutation SetOpeningCost($id: ID!, $input: InventoryItemInput!) {
  inventoryItemUpdate(id: $id, input: $input) { inventoryItem { id } userErrors { field message } }
}`;

/**
 * Cost per item is the oldest lot's cost (L6), so it is set here for products
 * whose oldest opening lot took its cost from a past invoice or an offer. Covers
 * lots planned now and opening lots already in the store (a run that stopped
 * before this job), skipping products whose Cost per item already matches.
 * Products with Shopify's own cost already match their opening lot, and
 * pending ones have no cost to write yet.
 */
export function costLines(items: OpeningPlanItem[], snapshot: SnapshotVariant[], existing: Map<string, ExistingOpeningLot> = new Map()): object[] {
  const byItem = new Map(snapshot.map((v) => [v.itemId, v]));
  const wanted = new Map<string, string>();
  const lots = new Map<string, Map<string, { date?: string; cost: string | null; basis: string }>>();
  const add = (itemId: string, handle: string, lot: { date?: string; cost: string | null; basis: string }) => lots.set(itemId, (lots.get(itemId) ?? new Map()).set(handle, lot));
  for (const [handle, l] of existing) add(openingItemId(handle)!, handle, { date: l.dateReceived, cost: l.unitCost, basis: l.costBasis });
  for (const { lot: l } of items) add(l.itemId, l.handle, { date: l.dateReceived, cost: l.unitCostPaid?.amount ?? null, basis: l.costBasis });
  for (const [itemId, own] of lots) {
    const oldest = own.get([...own.keys()].sort(oldestFirst(itemId, new Map([...own].map(([h, l]) => [h, l.date]))))[0]!)!;
    if ((oldest.basis === "offer" || oldest.basis === "invoice") && oldest.cost) wanted.set(itemId, oldest.cost);
  }
  const out: object[] = [];
  for (const [itemId, cost] of wanted) {
    const v = byItem.get(itemId);
    if (!v?.inventoryItemId) continue;
    if (v.shopifyCost != null && Number(v.shopifyCost).toFixed(2) === Number(cost).toFixed(2)) continue;
    out.push({ id: v.inventoryItemId, input: { cost } });
  }
  return out;
}

/** Any bulk job's result lines → the lines that failed (userErrors or GraphQL errors). */
export function failedLines(lines: any[]): { line: number; error: string }[] {
  const out: { line: number; error: string }[] = [];
  for (const l of lines) {
    const payload = l.data ? (Object.values(l.data)[0] as any) : null;
    const errs = [...(payload?.userErrors ?? []), ...(l.errors ?? [])];
    if (errs.length) out.push({ line: Number(l.__lineNumber ?? -1), error: errors(errs) });
  }
  return out;
}

// ---------------------------------------------------------------- first delivery fills a pending opening lot

const LOT_EXISTS_QUERY = `#graphql
  query OpeningLotExists($handle: MetaobjectHandleInput!) { metaobjectByHandle(handle: $handle) { id } }`;

const LOT_COST_MUTATION = `#graphql
  mutation SetOpeningLotCost($handle: MetaobjectHandleInput!, $metaobject: MetaobjectUpsertInput!) {
    metaobjectUpsert(handle: $handle, metaobject: $metaobject) { metaobject { id } userErrors { field message } }
  }`;

/**
 * Writes the first delivery's cost onto a pending opening lot (cost basis
 * first_delivery, decided Dec 8). An upsert of two fields by handle, so
 * repeating it changes nothing; the lot's other fields stay as they are.
 * A lot Shopify refused has no entry yet: nothing is written, and the opening
 * step's next run writes it with the cost the ledger has by then.
 */
export async function setOpeningLotCost(graphql: AdminGraphql, lotHandle: string, unitCost: string): Promise<void> {
  if (!lotHandle.startsWith("opening-")) throw new Error(`${lotHandle} is not an opening lot`);
  const found: any = await graphql(LOT_EXISTS_QUERY, { handle: { type: "receiving_lot", handle: lotHandle } });
  if (!found.metaobjectByHandle) return;
  const r: any = (
    await graphql(LOT_COST_MUTATION, {
      handle: { type: "receiving_lot", handle: lotHandle },
      metaobject: {
        fields: [
          { key: "unit_cost_paid", value: JSON.stringify({ amount: Number(unitCost).toFixed(2), currency_code: "USD" }) },
          { key: "cost_basis", value: "first_delivery" },
        ],
      },
    })
  ).metaobjectUpsert;
  if (r.userErrors.length) throw new Error(errors(r.userErrors));
}
