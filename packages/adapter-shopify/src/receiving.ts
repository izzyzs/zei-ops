/**
 * Receive stock on Shopify: the `receiving_lot` and `receiving_count`
 * metaobjects, the distributor's offer as each count writes it, the variant's
 * offer and lot lists (step 5), and the stock changes. The only place that
 * knows those field keys and the inventory mutation.
 *
 * Every record write is an upsert by handle. Every stock change is
 * `inventoryAdjustQuantities` on `available` with `@idempotent(key: ...)`, so
 * a retried save never changes stock twice (R1, R8). The adapter makes no
 * other inventory change (R2).
 *
 * Reads that filter by a field go through Shopify's search, which can lag a
 * write by a moment. So every record found by a search is read again by id,
 * whatever this store wrote itself in the same request is laid over the
 * results, and a lot's counts
 * also include every count the cost ledger knows for it. Every count that
 * changed stock has a ledger entry under its handle, written before the
 * change (L2), so a lot is always summed from all of them (R5).
 */

import { offerHandle, StockChangeRefused } from "@zei-ops/core";
import type {
  CatalogItem,
  InventoryChange,
  InventoryStore,
  Receipt,
  ReceivingCount,
  ReceivingLot,
  RecordStore,
  SupplierOffer,
} from "@zei-ops/core";
import { offerFields, offerFromFields, variantGid, type DistributorRecord } from "./offers";
import { getReceipt, upsertReceipt, type StoredReceipt } from "./receipts";
import { NAMESPACE } from "./setup/definitions";
import type { AdminGraphql } from "./setup/runSetup";

const numericId = (gid: string) => gid.slice(gid.lastIndexOf("/") + 1);
const money = (amount: string) => JSON.stringify({ amount, currency_code: "USD" });
const readMoney = (value: string | undefined) =>
  value ? { amount: Number(JSON.parse(value).amount).toFixed(2), currencyCode: "USD" as const } : undefined;
const errors = (list: { message: string }[]) => list.map((e) => e.message).join("; ");

type FieldNode = { key: string; value: string | null; reference?: { handle?: string } | null };
type Node = { id: string; handle: string; updatedAt?: string; fields: FieldNode[] };

const FIELDS = `fields { key value reference { ... on Metaobject { handle } } }`;

// ---------------------------------------------------------------- lots

export function lotLabel(lot: ReceivingLot, distributorName: string): string {
  const what = lot.vendorItemId ?? `variant ${lot.itemId}`;
  return [lot.dateReceived, distributorName, lot.invoiceNumber ? `INV ${lot.invoiceNumber}` : null, what].filter(Boolean).join(" · ");
}

export interface LotRefs {
  distributor: DistributorRecord;
  receiptId?: string;
  offerId?: string;
}

export function lotFields(lot: ReceivingLot, refs: LotRefs) {
  if (lot.distributorHandle !== refs.distributor.handle) throw new Error(`Lot ${lot.handle} is not from ${refs.distributor.handle}`);
  if (lot.quantityReceived < 0 || !Number.isInteger(lot.quantityReceived)) throw new Error(`Lot ${lot.handle} would go below 0`); // R5
  if (lot.source === "receiving" && !lot.unitCostPaid) throw new Error(`Lot ${lot.handle} has no unit cost`); // R5
  const fields: { key: string; value: string }[] = [
    { key: "label", value: lotLabel(lot, refs.distributor.name) },
    { key: "variant", value: variantGid(lot.itemId) },
    { key: "distributor", value: refs.distributor.id },
    { key: "quantity_received", value: String(lot.quantityReceived) },
    { key: "date_received", value: lot.dateReceived },
    { key: "received_by", value: lot.receivedBy },
    { key: "status", value: lot.status },
    { key: "source", value: lot.source },
    { key: "cost_basis", value: lot.costBasis },
  ];
  const add = (key: string, value: string | number | undefined) => {
    if (value !== undefined && value !== "") fields.push({ key, value: String(value) });
  };
  add("receipt", refs.receiptId);
  add("offer", refs.offerId);
  add("vendor_item_id", lot.vendorItemId);
  add("invoice_number", lot.invoiceNumber);
  if (lot.enteredCost) add("entered_cost", money(lot.enteredCost.amount));
  if (lot.unitCostPaid) add("unit_cost_paid", money(lot.unitCostPaid.amount));
  add("shelf_count", lot.shelfCount);
  add("on_hand_before", lot.onHandBefore);
  return fields;
}

export function lotFromFields(handle: string, fields: FieldNode[]): ReceivingLot {
  const f = new Map(fields.map((x) => [x.key, x]));
  const v = (key: string) => f.get(key)?.value ?? undefined;
  const int = (key: string) => (v(key) !== undefined ? Number(v(key)) : undefined);
  const distributorHandle = f.get("distributor")?.reference?.handle ?? "";
  const itemId = numericId(v("variant") ?? "");
  const vendorItemId = v("vendor_item_id");
  const source = (v("source") ?? "receiving") as ReceivingLot["source"];
  // A receiving lot's offer may not exist yet (the count writes it after the lot), so its handle comes from the lot.
  const offer =
    f.get("offer")?.reference?.handle ??
    (source === "receiving" && distributorHandle && /^\d+$/.test(itemId) ? offerHandle(distributorHandle, { vendorItemId, itemId }) : undefined);
  return {
    handle,
    receiptHandle: f.get("receipt")?.reference?.handle,
    itemId,
    distributorHandle,
    offerHandle: offer,
    vendorItemId,
    enteredCost: readMoney(v("entered_cost")),
    quantityReceived: int("quantity_received") ?? 0,
    unitCostPaid: readMoney(v("unit_cost_paid")),
    dateReceived: v("date_received") ?? "",
    invoiceNumber: v("invoice_number"),
    receivedBy: v("received_by") ?? "",
    status: v("status") === "open" ? "open" : "closed",
    source,
    costBasis: (v("cost_basis") ?? "invoice") as ReceivingLot["costBasis"],
    shelfCount: int("shelf_count"),
    onHandBefore: int("on_hand_before"),
  };
}

// ---------------------------------------------------------------- counts

export function countLabel(count: ReceivingCount, lot: Pick<ReceivingLot, "vendorItemId" | "invoiceNumber" | "itemId">): string {
  const where = lot.vendorItemId ?? `variant ${lot.itemId}`;
  const qty = count.quantity > 0 ? `+${count.quantity}` : String(count.quantity);
  return [lot.invoiceNumber ? `INV ${lot.invoiceNumber}` : null, where, qty, count.enteredBy].filter(Boolean).join(" · ");
}

export function countFields(count: ReceivingCount, lot: ReceivingLot, refs: { receiptId: string; lotId: string }) {
  if (count.lotHandle !== lot.handle) throw new Error(`Count ${count.handle} is not on lot ${lot.handle}`);
  const fields = [
    { key: "label", value: countLabel(count, lot) },
    { key: "receipt", value: refs.receiptId },
    { key: "lot", value: refs.lotId },
    { key: "kind", value: count.kind },
    { key: "quantity", value: String(count.quantity) },
    { key: "entered_by", value: count.enteredBy },
    { key: "entered_at", value: count.enteredAt },
    { key: "status", value: count.status },
  ];
  if (count.corrects) fields.push({ key: "corrects", value: count.corrects });
  return fields;
}

export function countFromFields(handle: string, fields: FieldNode[]): ReceivingCount {
  const f = new Map(fields.map((x) => [x.key, x]));
  const v = (key: string) => f.get(key)?.value ?? undefined;
  return {
    handle,
    receiptHandle: f.get("receipt")?.reference?.handle ?? "",
    lotHandle: f.get("lot")?.reference?.handle ?? "",
    kind: (v("kind") ?? "count") as ReceivingCount["kind"],
    quantity: Number(v("quantity") ?? 0),
    corrects: v("corrects"),
    enteredBy: v("entered_by") ?? "",
    enteredAt: v("entered_at") ?? "",
    status: (v("status") ?? "pending") as ReceivingCount["status"],
  };
}

// ---------------------------------------------------------------- queries

const BY_HANDLE = `#graphql
  query ReceivingByHandle($type: String!, $handle: String!) {
    metaobjectByHandle(handle: { type: $type, handle: $handle }) { id handle updatedAt ${FIELDS} }
  }`;

const SEARCH = `#graphql
  query ReceivingSearch($type: String!, $query: String!, $after: String) {
    metaobjects(type: $type, first: 250, after: $after, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes { id }
    }
  }`;

const BY_IDS = `#graphql
  query ReceivingByIds($ids: [ID!]!) {
    nodes(ids: $ids) { ... on Metaobject { id handle type updatedAt ${FIELDS} } }
  }`;

const UPSERT = `#graphql
  mutation ReceivingUpsert($type: String!, $handle: String!, $fields: [MetaobjectFieldInput!]!) {
    metaobjectUpsert(handle: { type: $type, handle: $handle }, metaobject: { fields: $fields }) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

async function byHandle(graphql: AdminGraphql, type: string, handle: string): Promise<Node | null> {
  return (await graphql(BY_HANDLE, { type, handle })).metaobjectByHandle ?? null;
}

/** Search, then read every hit again by id, so values are current even when the search lags. */
async function search(graphql: AdminGraphql, type: string, query: string): Promise<Node[]> {
  const ids: string[] = [];
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(SEARCH, { type, query, after })).metaobjects;
    ids.push(...page.nodes.map((n: { id: string }) => n.id));
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  const out: Node[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const nodes: (Node | null)[] = (await graphql(BY_IDS, { ids: ids.slice(i, i + 100) })).nodes;
    out.push(...nodes.filter((n): n is Node => !!n));
  }
  return out;
}

/** Read many records of one type by handle in one call. Missing ones are left out. */
async function byHandles(graphql: AdminGraphql, type: string, handles: string[]): Promise<Node[]> {
  const out: Node[] = [];
  for (let i = 0; i < handles.length; i += 50) {
    const part = handles.slice(i, i + 50);
    const vars = Object.fromEntries(part.map((h, j) => [`h${j}`, h]));
    const query = `#graphql
      query ReceivingByHandles($type: String!, ${part.map((_, j) => `$h${j}: String!`).join(", ")}) {
        ${part.map((_, j) => `n${j}: metaobjectByHandle(handle: { type: $type, handle: $h${j} }) { id handle updatedAt ${FIELDS} }`).join("\n")}
      }`;
    const data: Record<string, Node | null> = await graphql(query, { type, ...vars });
    out.push(...Object.values(data).filter((n): n is Node => !!n));
  }
  return out;
}

async function upsert(graphql: AdminGraphql, type: string, handle: string, fields: { key: string; value: string }[]): Promise<string> {
  const r: any = (await graphql(UPSERT, { type, handle, fields })).metaobjectUpsert;
  if (r.userErrors.length) throw new Error(errors(r.userErrors));
  return r.metaobject.id;
}

const quoted = (gid: string) => `"${gid.replace(/["\\]/g, "\\$&")}"`;

// ---------------------------------------------------------------- record store

export interface ReceivingRecords extends RecordStore {
  getReceipt(handle: string): Promise<StoredReceipt | null>;
  /** Every count on the receipt. */
  countsForReceipt(receiptHandle: string): Promise<ReceivingCount[]>;
  /** The record's Shopify id, once read or written. */
  idOf(type: "receiving_lot" | "supplier_offer", handle: string): Promise<string | null>;
  /** When Shopify last saw the lot change, if it was read in this request. */
  lotUpdatedAt(handle: string): string | undefined;
}

/**
 * The RecordStore for receiving one distributor's invoices. Make one per
 * request: it remembers the ids and records it has read or written.
 */
export interface ReceivingRecordsOptions {
  /** Handles of every count that has a cost ledger entry on this lot (L2). */
  ledgerCounts?: (lotHandle: string) => Promise<string[]>;
  /** Handles of every count with a ledger entry on any lot whose handle starts with this prefix. */
  ledgerCountsByPrefix?: (lotHandlePrefix: string) => Promise<string[]>;
  /** Handles of every lot with a ledger entry whose handle starts with this prefix. */
  ledgerLotsByPrefix?: (lotHandlePrefix: string) => Promise<string[]>;
}

export function receivingRecords(
  graphql: AdminGraphql,
  distributor: DistributorRecord,
  options: ReceivingRecordsOptions = {},
): ReceivingRecords {
  const ids = new Map<string, string>(); // `${type}:${handle}` → gid
  const writtenLots = new Map<string, ReceivingLot>();
  const writtenCounts = new Map<string, ReceivingCount>();
  const distributors = new Map([[distributor.id, distributor.handle]]);
  const lotUpdated = new Map<string, string>();

  const idOf = async (type: string, handle: string): Promise<string | null> => {
    const key = `${type}:${handle}`;
    if (ids.has(key)) return ids.get(key)!;
    const node = await byHandle(graphql, type, handle);
    if (node) ids.set(key, node.id);
    return node?.id ?? null;
  };
  const need = async (type: string, handle: string) => {
    const id = await idOf(type, handle);
    if (!id) throw new Error(`No ${type} ${handle}`);
    return id;
  };
  const lotOf = (n: Node) => {
    ids.set(`receiving_lot:${n.handle}`, n.id);
    if (n.updatedAt) lotUpdated.set(n.handle, n.updatedAt);
    return lotFromFields(n.handle, n.fields);
  };
  const countOf = (n: Node) => {
    ids.set(`receiving_count:${n.handle}`, n.id);
    return countFromFields(n.handle, n.fields);
  };
  /** Search results with this request's own writes laid over them. */
  const overlay = <T extends { handle: string }>(found: T[], written: Map<string, T>, keep: (x: T) => boolean): T[] => {
    const out = new Map(found.map((x) => [x.handle, x]));
    for (const [handle, x] of written) if (keep(x)) out.set(handle, x);
    return [...out.values()];
  };

  const store: ReceivingRecords = {
    async upsertDistributor() {
      throw new Error("Receive stock doesn't write distributors.");
    },
    async getOffer(handle) {
      const n = await byHandle(graphql, "supplier_offer", handle);
      if (!n) return null;
      ids.set(`supplier_offer:${handle}`, n.id);
      return offerFromFields(n.id, n.handle, n.fields, distributors);
    },
    async upsertOffer(o: SupplierOffer) {
      ids.set(`supplier_offer:${o.handle}`, await upsert(graphql, "supplier_offer", o.handle, offerFields(o, distributor)));
    },
    getReceipt: async (handle) => {
      const r = await getReceipt(graphql, handle);
      if (r) ids.set(`receipt:${handle}`, r.id);
      return r;
    },
    upsertReceipt: async (r: Receipt) => {
      ids.set(`receipt:${r.handle}`, await upsertReceipt(graphql, r, distributor));
    },
    async upsertLot(lot) {
      const receiptId = lot.receiptHandle ? await need("receipt", lot.receiptHandle) : undefined;
      // The offer exists once an import or a count wrote it; until then the lot is linked on its next write.
      const offerId = lot.offerHandle ? ((await idOf("supplier_offer", lot.offerHandle)) ?? undefined) : undefined;
      const id = await upsert(graphql, "receiving_lot", lot.handle, lotFields(lot, { distributor, receiptId, offerId }));
      ids.set(`receiving_lot:${lot.handle}`, id);
      writtenLots.set(lot.handle, structuredClone(lot));
    },
    async getLot(handle) {
      if (writtenLots.has(handle)) return structuredClone(writtenLots.get(handle)!);
      const n = await byHandle(graphql, "receiving_lot", handle);
      return n ? lotOf(n) : null;
    },
    async lotsForReceipt(receiptHandle) {
      const receipt = await store.getReceipt(receiptHandle);
      if (!receipt) return [];
      // By search, then by the handles of every lot the ledger knows for this invoice, so a lag can't hide one.
      const prefix = `lot-${receiptHandle.slice("receipt-".length)}-v`;
      const [searched, known] = await Promise.all([
        search(graphql, "receiving_lot", `fields.receipt:${quoted(receipt.id)}`),
        options.ledgerLotsByPrefix ? options.ledgerLotsByPrefix(prefix) : Promise.resolve([]),
      ]);
      const have = new Set(searched.map((n) => n.handle));
      const missing = known.filter((h) => !have.has(h) && !writtenLots.has(h));
      const found = [...searched, ...(await byHandles(graphql, "receiving_lot", missing))].map(lotOf);
      return overlay(found, writtenLots, (l) => l.receiptHandle === receiptHandle).map((l) => structuredClone(l));
    },
    async upsertCount(count) {
      const lot = (await store.getLot(count.lotHandle)) ?? null;
      if (!lot) throw new Error(`No lot ${count.lotHandle}`);
      const refs = { receiptId: await need("receipt", count.receiptHandle), lotId: await need("receiving_lot", count.lotHandle) };
      ids.set(`receiving_count:${count.handle}`, await upsert(graphql, "receiving_count", count.handle, countFields(count, lot, refs)));
      writtenCounts.set(count.handle, structuredClone(count));
    },
    async getCount(handle) {
      if (writtenCounts.has(handle)) return structuredClone(writtenCounts.get(handle)!);
      const n = await byHandle(graphql, "receiving_count", handle);
      return n ? countOf(n) : null;
    },
    async countsForLot(lotHandle) {
      const lotId = await idOf("receiving_lot", lotHandle);
      if (!lotId) return overlay([], writtenCounts, (c) => c.lotHandle === lotHandle).map((c) => structuredClone(c));
      const [searched, known] = await Promise.all([
        search(graphql, "receiving_count", `fields.lot:${quoted(lotId)}`),
        options.ledgerCounts ? options.ledgerCounts(lotHandle) : Promise.resolve([]),
      ]);
      const have = new Set(searched.map((n) => n.handle));
      const missing = known.filter((h) => !have.has(h) && !writtenCounts.has(h));
      const found = [...searched, ...(await byHandles(graphql, "receiving_count", missing))].map(countOf);
      return overlay(found, writtenCounts, (c) => c.lotHandle === lotHandle).map((c) => structuredClone(c));
    },
    async countsForReceipt(receiptHandle) {
      const receiptId = await idOf("receipt", receiptHandle);
      if (!receiptId) return [];
      // Every lot of the receipt shares the prefix `lot-{distributor}-{invoice}-`.
      const prefix = `lot-${receiptHandle.slice("receipt-".length)}-`;
      const [searched, known] = await Promise.all([
        search(graphql, "receiving_count", `fields.receipt:${quoted(receiptId)}`),
        options.ledgerCountsByPrefix ? options.ledgerCountsByPrefix(prefix) : Promise.resolve([]),
      ]);
      const have = new Set(searched.map((n) => n.handle));
      const missing = known.filter((h) => !have.has(h) && !writtenCounts.has(h));
      const found = [...searched, ...(await byHandles(graphql, "receiving_count", missing))].map(countOf);
      return overlay(found, writtenCounts, (c) => c.receiptHandle === receiptHandle).map((c) => structuredClone(c));
    },
    idOf: (type, handle) => idOf(type, handle),
    lotUpdatedAt: (handle) => (writtenLots.has(handle) ? new Date().toISOString() : lotUpdated.get(handle)),
  };
  return store;
}

// ---------------------------------------------------------------- variant lists (step 5)

const VARIANT_LISTS = `#graphql
  query VariantReceivingLists($id: ID!) {
    productVariant(id: $id) {
      id
      offers: metafield(namespace: "${NAMESPACE}", key: "supplier_offers") { value }
      lots: metafield(namespace: "${NAMESPACE}", key: "receiving_lots") { value }
    }
  }`;

const SET_LISTS = `#graphql
  mutation SetVariantReceivingLists($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { userErrors { field message } }
  }`;

/**
 * Step 5: adds the offer and the lot to the variant's lists if they're
 * missing. Lots are kept newest first. Safe to repeat.
 */
export async function linkVariantLists(
  graphql: AdminGraphql,
  itemId: string,
  ids: { offerId?: string | null; lotId?: string | null },
): Promise<void> {
  const v: any = (await graphql(VARIANT_LISTS, { id: variantGid(itemId) })).productVariant;
  if (!v) throw new Error(`No variant ${itemId}`);
  const offers: string[] = v.offers ? JSON.parse(v.offers.value) : [];
  const lots: string[] = v.lots ? JSON.parse(v.lots.value) : [];
  const metafields = [];
  const list = (key: string, value: string[]) => ({ ownerId: v.id, namespace: NAMESPACE, key, type: "list.metaobject_reference", value: JSON.stringify(value) });
  if (ids.offerId && !offers.includes(ids.offerId)) metafields.push(list("supplier_offers", [...offers, ids.offerId]));
  if (ids.lotId && !lots.includes(ids.lotId)) metafields.push(list("receiving_lots", [ids.lotId, ...lots]));
  if (!metafields.length) return;
  const r: any = (await graphql(SET_LISTS, { metafields })).metafieldsSet;
  if (r.userErrors.length) throw new Error(errors(r.userErrors));
}

// ---------------------------------------------------------------- stock

const LOCATIONS = `#graphql
  query ReceivingLocations { locations(first: 50) { nodes { id legacyResourceId name isActive } } }`;

/**
 * The location receiving changes stock at: the one deployment config names
 * (by id or name), or the store's only active location. Anything else is refused.
 */
export async function receivingLocation(graphql: AdminGraphql, configured: string | undefined): Promise<{ id: string; name: string }> {
  const nodes: { id: string; legacyResourceId: string; name: string; isActive: boolean }[] = (await graphql(LOCATIONS)).locations.nodes;
  const want = configured?.trim();
  if (want) {
    const hit = nodes.find((n) => n.id === want || String(n.legacyResourceId) === want || n.name === want);
    if (!hit) throw new Error(`The receiving location in config (${want}) isn't one of this store's locations.`);
    return { id: hit.id, name: hit.name };
  }
  const active = nodes.filter((n) => n.isActive);
  if (active.length !== 1) throw new Error("This store has more than one location. Set ZEI_OPS_LOCATION to the one receiving uses.");
  return { id: active[0]!.id, name: active[0]!.name };
}

const STOCK = `#graphql
  query ReceivingStock($ids: [ID!]!, $location: ID!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        legacyResourceId
        inventoryItem {
          id
          tracked
          inventoryLevel(locationId: $location) { quantities(names: ["on_hand", "available"]) { name quantity } }
        }
      }
    }
  }`;

const ADJUST = `#graphql
  mutation ReceivingAdjust($input: InventoryAdjustQuantitiesInput!, $key: String!) {
    inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
      inventoryAdjustmentGroup { id }
      userErrors { field message code }
    }
  }`;

export interface StockLevel {
  inventoryItemId: string;
  tracked: boolean;
  /** Null when the item isn't stocked at the location. */
  onHand: number | null;
  /** On-hand less units committed to open orders and other states. Null when not stocked. */
  available: number | null;
}

/** On-hand at the location for each variant, by item id. */
export async function stockLevels(graphql: AdminGraphql, locationId: string, itemIds: string[]): Promise<Map<string, StockLevel>> {
  const out = new Map<string, StockLevel>();
  const unique = [...new Set(itemIds)];
  for (let i = 0; i < unique.length; i += 100) {
    const nodes: any[] = (await graphql(STOCK, { ids: unique.slice(i, i + 100).map(variantGid), location: locationId })).nodes;
    for (const n of nodes) {
      if (!n?.inventoryItem) continue;
      const level = n.inventoryItem.inventoryLevel;
      out.set(String(n.legacyResourceId), {
        inventoryItemId: n.inventoryItem.id,
        tracked: n.inventoryItem.tracked,
        onHand: level ? (level.quantities.find((q: { name: string }) => q.name === "on_hand")?.quantity ?? 0) : null,
        available: level ? (level.quantities.find((q: { name: string }) => q.name === "available")?.quantity ?? 0) : null,
      });
    }
  }
  return out;
}

/** What a stock change points back to: the count, or the lot for a shelf count (R2). */
export function referenceUri(referenceId: string): string {
  const type = referenceId.startsWith("rc-") ? "ReceivingCount" : referenceId.startsWith("lot-") ? "ReceivingLot" : "AdjustEntry";
  return `gid://zei-ops/${type}/${encodeURIComponent(referenceId)}`;
}

/** Shopify's stock at one location, changed only by idempotent adjustments. */
export function shopifyInventory(graphql: AdminGraphql, locationId: string): InventoryStore {
  const level = async (itemId: string) => {
    const l = (await stockLevels(graphql, locationId, [itemId])).get(itemId);
    if (!l) throw new Error(`No variant ${itemId}`);
    if (!l.tracked) throw new Error(`Shopify doesn't track stock for variant ${itemId}. Turn on "Track quantity" first.`);
    if (l.onHand === null) throw new Error(`Variant ${itemId} isn't stocked at the receiving location. Add it there in Admin first.`);
    return l;
  };
  return {
    async onHand(itemId) {
      return (await level(itemId)).onHand!;
    },
    async adjust(change: InventoryChange) {
      if (!Number.isInteger(change.delta) || change.delta === 0) throw new Error(`Bad stock change ${change.delta}`);
      const { inventoryItemId } = await level(change.itemId);
      const input = {
        name: "available",
        reason: change.reason,
        referenceDocumentUri: referenceUri(change.referenceId),
        changes: [{ inventoryItemId, locationId, delta: change.delta, changeFromQuantity: change.changeFromQuantity ?? null }],
      };
      const r: any = (await graphql(ADJUST, { input, key: change.idempotencyKey })).inventoryAdjustQuantities;
      // Shopify answered with errors: nothing changed (a stale compare-and-swap count, or a refused request).
      if (r.userErrors.length) {
        const stale = r.userErrors.some((e: { code?: string }) => e.code === "CHANGE_FROM_QUANTITY_STALE");
        throw new StockChangeRefused(stale ? "The count changed in Shopify since it was shown." : errors(r.userErrors), stale);
      }
    },
  };
}

// ---------------------------------------------------------------- scanning

const BY_CODE = `#graphql
  query VariantsByCode($query: String!) {
    productVariants(first: 10, query: $query) {
      nodes { legacyResourceId sku barcodes(first: 5) { nodes { value } } title product { title } }
    }
  }`;

const CODES = `#graphql
  query VariantCodes($ids: [ID!]!) {
    nodes(ids: $ids) { ... on ProductVariant { legacyResourceId sku barcodes(first: 5) { nodes { value } } } }
  }`;

const barcodesOf = (n: { barcodes?: { nodes: { value: string }[] } }) => (n.barcodes?.nodes ?? []).map((b) => b.value).filter(Boolean);
const escape = (code: string) => code.replace(/["\\]/g, "\\$&");

/**
 * Products whose barcode, then SKU, is exactly this code (the USB scanner types it).
 *
 * For up to about 20 seconds after a product is created, Shopify's barcode
 * search finds it one moment and misses it the next, while a search by SKU
 * alone already finds it. So a miss is checked once more by SKU alone.
 */
export async function findVariantsByCode(graphql: AdminGraphql, code: string): Promise<CatalogItem[]> {
  const c = code.trim();
  if (!c) return [];
  const found = await exactMatches(graphql, c, `barcode:"${escape(c)}" OR sku:"${escape(c)}"`);
  return found.length ? found : exactMatches(graphql, c, `sku:"${escape(c)}"`);
}

async function exactMatches(graphql: AdminGraphql, c: string, query: string): Promise<CatalogItem[]> {
  const nodes: any[] = (await graphql(BY_CODE, { query })).productVariants.nodes;
  const items = nodes
    .map(
      (n): CatalogItem => ({
        itemId: String(n.legacyResourceId),
        title: [n.product?.title, n.title && n.title !== "Default Title" ? n.title : null].filter(Boolean).join(" · "),
        sku: n.sku || undefined,
        barcodes: barcodesOf(n),
      }),
    )
    .filter((i) => i.barcodes.includes(c) || i.sku === c);
  // Barcode first, then SKU (docs/architecture.md, Variant metafields).
  return items.sort((a, b) => Number(b.barcodes.includes(c)) - Number(a.barcodes.includes(c)));
}

/** Barcode and SKU of each variant, by item id, so the screen can match a scan to a line without a round trip. */
export async function variantCodes(graphql: AdminGraphql, itemIds: string[]): Promise<Map<string, { barcodes: string[]; sku?: string }>> {
  const out = new Map<string, { barcodes: string[]; sku?: string }>();
  const unique = [...new Set(itemIds)];
  for (let i = 0; i < unique.length; i += 100) {
    const nodes: any[] = (await graphql(CODES, { ids: unique.slice(i, i + 100).map(variantGid) })).nodes;
    for (const n of nodes) {
      if (n?.legacyResourceId) out.set(String(n.legacyResourceId), { barcodes: barcodesOf(n), sku: n.sku || undefined });
    }
  }
  return out;
}
