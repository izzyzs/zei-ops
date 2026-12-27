/**
 * The `receipt` metaobject: one per invoice received (simplified Dec 16). The
 * only place that knows its field keys and the shape of its `history` json.
 * Every write is an upsert by handle (`receipt-{distributor}-{invoice number}`),
 * so the same invoice can only ever have one receipt.
 */

import type { HistoryEntry, Receipt, RecordStore } from "@zei-ops/core";
import { variantGid, type DistributorRecord } from "./offers";
import type { AdminGraphql } from "./setup/runSetup";

/** Shopify's limit on a json field. */
const JSON_LIMIT = 128 * 1024;

export function receiptLabel(r: Pick<Receipt, "invoiceNumber" | "invoiceDate">, distributorName: string): string {
  return `${distributorName} · INV ${r.invoiceNumber} · ${r.invoiceDate}`;
}

const money = (amount: string) => JSON.stringify({ amount, currency_code: "USD" });
const readMoney = (value: string | undefined) =>
  value ? { amount: Number(JSON.parse(value).amount).toFixed(2), currencyCode: "USD" as const } : undefined;

export function receiptFields(r: Receipt, distributor: DistributorRecord) {
  if (r.distributorHandle !== distributor.handle) throw new Error(`Receipt ${r.handle} is not from ${distributor.handle}`);
  const history = JSON.stringify(r.history);
  if (new TextEncoder().encode(history).length > JSON_LIMIT) {
    throw new Error(`Invoice ${r.invoiceNumber} has too much history to keep on one receipt.`);
  }
  const fields: { key: string; value: string }[] = [
    { key: "label", value: receiptLabel(r, distributor.name) },
    { key: "distributor", value: distributor.id },
    { key: "invoice_number", value: r.invoiceNumber },
    { key: "invoice_date", value: r.invoiceDate },
    { key: "started_by", value: r.startedBy },
    { key: "started_at", value: r.startedAt },
    { key: "status", value: r.status },
    { key: "history", value: history },
  ];
  const add = (key: string, value: string | undefined) => {
    if (value !== undefined && value !== "") fields.push({ key, value });
  };
  add("first_scan", r.firstScanFile);
  if (r.freight) add("freight", money(r.freight.amount));
  if (r.invoiceDiscount) add("invoice_discount", money(r.invoiceDiscount.amount));
  add("closed_by", r.closedBy);
  add("closed_at", r.closedAt);
  return fields;
}

type FieldNode = {
  key: string;
  value: string | null;
  reference?: { handle?: string; url?: string } | null;
};

export interface StoredReceipt extends Receipt {
  id: string;
  /** Link to the first scan, when there is one. */
  firstScanUrl?: string;
}

export function receiptFromFields(id: string, handle: string, fields: FieldNode[]): StoredReceipt {
  const f = new Map(fields.map((x) => [x.key, x]));
  const v = (key: string) => f.get(key)?.value ?? undefined;
  const status = v("status") === "closed" ? "closed" : "open";
  return {
    id,
    handle,
    distributorHandle: f.get("distributor")?.reference?.handle ?? "",
    invoiceNumber: v("invoice_number") ?? "",
    invoiceDate: v("invoice_date") ?? "",
    firstScanFile: v("first_scan"),
    firstScanUrl: f.get("first_scan")?.reference?.url ?? undefined,
    freight: readMoney(v("freight")),
    invoiceDiscount: readMoney(v("invoice_discount")),
    status,
    startedBy: v("started_by") ?? "",
    startedAt: v("started_at") ?? "",
    closedBy: v("closed_by"),
    closedAt: v("closed_at"),
    history: v("history") ? (JSON.parse(v("history")!) as HistoryEntry[]) : [],
  };
}

const FIELDS = `fields { key value reference { ... on Metaobject { handle } ... on GenericFile { url } } }`;

const BY_HANDLE = `#graphql
  query ReceiptByHandle($handle: String!) {
    metaobjectByHandle(handle: { type: "receipt", handle: $handle }) { id handle ${FIELDS} }
  }`;

const LIST = `#graphql
  query Receipts($query: String!, $after: String) {
    metaobjects(type: "receipt", first: 100, after: $after, query: $query, sortKey: "updated_at", reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes { id handle ${FIELDS} }
    }
  }`;

const UPSERT = `#graphql
  mutation UpsertReceipt($handle: String!, $fields: [MetaobjectFieldInput!]!) {
    metaobjectUpsert(handle: { type: "receipt", handle: $handle }, metaobject: { fields: $fields }) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

export async function getReceipt(graphql: AdminGraphql, handle: string): Promise<StoredReceipt | null> {
  const node: any = (await graphql(BY_HANDLE, { handle })).metaobjectByHandle;
  return node ? receiptFromFields(node.id, node.handle, node.fields) : null;
}

/** Receipts with this status, most recently changed first. */
export async function listReceipts(graphql: AdminGraphql, status: Receipt["status"], limit = 250): Promise<StoredReceipt[]> {
  const out: StoredReceipt[] = [];
  // Without a working filter every receipt comes back; read at most 5 pages so a page load stays quick.
  for (let after: string | null = null, pages = 0; out.length < limit && pages < 5; pages++) {
    const page: any = (await graphql(LIST, { query: `fields.status:${status}`, after })).metaobjects;
    for (const n of page.nodes) {
      const r = receiptFromFields(n.id, n.handle, n.fields);
      // Checked here too: if the store's status field isn't filterable yet, Shopify ignores the filter.
      if (r.status === status) out.push(r);
    }
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return out.slice(0, limit);
}

export async function upsertReceipt(graphql: AdminGraphql, receipt: Receipt, distributor: DistributorRecord): Promise<string> {
  const r: any = (await graphql(UPSERT, { handle: receipt.handle, fields: receiptFields(receipt, distributor) })).metaobjectUpsert;
  if (r.userErrors.length) throw new Error(r.userErrors.map((e: { message: string }) => e.message).join("; "));
  return r.metaobject.id;
}

/** The receipt side of RecordStore, for one distributor. */
export function receiptStore(graphql: AdminGraphql, distributor: DistributorRecord): Pick<RecordStore, "getReceipt" | "upsertReceipt"> {
  return {
    getReceipt: (handle) => getReceipt(graphql, handle),
    upsertReceipt: async (r) => void (await upsertReceipt(graphql, r, distributor)),
  };
}

const LOTS = `#graphql
  query LotsForInvoice($query: String!, $after: String) {
    metaobjects(type: "receiving_lot", first: 250, after: $after, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes { handle quantity: field(key: "quantity_received") { value } }
    }
  }`;

/** Products received on the invoice so far and their units, from its lots (for the open-invoices list). */
export async function receivedSoFar(
  graphql: AdminGraphql,
  receipt: Pick<Receipt, "handle" | "invoiceNumber">,
): Promise<{ products: number; units: number }> {
  // Every lot of the receipt has the handle `lot-{distributor}-{invoice}-v{variant id}`.
  const prefix = `lot-${receipt.handle.slice("receipt-".length)}-v`;
  const query = `fields.invoice_number:"${receipt.invoiceNumber.replace(/["\\]/g, "\\$&")}"`;
  let products = 0;
  let units = 0;
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(LOTS, { query, after })).metaobjects;
    for (const n of page.nodes) {
      if (!n.handle.startsWith(prefix) || !/^\d+$/.test(n.handle.slice(prefix.length))) continue;
      products++;
      units += Number(n.quantity?.value ?? 0);
    }
    if (!page.pageInfo.hasNextPage) return { products, units };
    after = page.pageInfo.endCursor;
  }
}

const TITLES = `#graphql
  query VariantTitles($ids: [ID!]!) {
    nodes(ids: $ids) { ... on ProductVariant { legacyResourceId title product { title } } }
  }`;

/** Product names for matched lines, by item id. */
export async function variantTitles(graphql: AdminGraphql, itemIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = [...new Set(itemIds)];
  for (let i = 0; i < ids.length; i += 100) {
    const nodes: any[] = (await graphql(TITLES, { ids: ids.slice(i, i + 100).map(variantGid) })).nodes;
    for (const n of nodes) {
      if (!n?.legacyResourceId) continue;
      out.set(String(n.legacyResourceId), [n.product?.title, n.title && n.title !== "Default Title" ? n.title : null].filter(Boolean).join(" · "));
    }
  }
  return out;
}

export interface ReceiptBill extends Pick<Receipt, "handle" | "distributorHandle" | "invoiceNumber" | "invoiceDate" | "freight" | "invoiceDiscount" | "status"> {
  paidAt?: string;
  paidBy?: string;
}

const BILLS = `#graphql
  query ReceiptBills($after: String) {
    metaobjects(type: "receipt", first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        handle
        distributor: field(key: "distributor") { reference { ... on Metaobject { handle } } }
        number: field(key: "invoice_number") { value }
        date: field(key: "invoice_date") { value }
        freight: field(key: "freight") { value }
        discount: field(key: "invoice_discount") { value }
        status: field(key: "status") { value }
        paidAt: field(key: "paid_at") { value }
        paidBy: field(key: "paid_by") { value }
      }
    }
  }`;

/** Every invoice received in the app as a bill, paid or not. Shopify can't search for an empty field, so all are read, in the default order: one changed during the read can't be skipped. */
export async function receiptBills(graphql: AdminGraphql): Promise<ReceiptBill[]> {
  const out: ReceiptBill[] = [];
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(BILLS, { after })).metaobjects;
    for (const n of page.nodes) {
      out.push({
        handle: n.handle,
        distributorHandle: n.distributor?.reference?.handle ?? "",
        invoiceNumber: n.number?.value ?? "",
        invoiceDate: n.date?.value ?? "",
        freight: readMoney(n.freight?.value ?? undefined),
        invoiceDiscount: readMoney(n.discount?.value ?? undefined),
        status: n.status?.value === "closed" ? "closed" : "open",
        ...(n.paidAt?.value ? { paidAt: n.paidAt.value } : {}),
        ...(n.paidBy?.value ? { paidBy: n.paidBy.value } : {}),
      });
    }
    if (!page.pageInfo.hasNextPage) return out;
    after = page.pageInfo.endCursor;
  }
}

const PAID = `#graphql
  query ReceiptPaid($handle: String!) {
    metaobjectByHandle(handle: { type: "receipt", handle: $handle }) { id paidAt: field(key: "paid_at") { value } }
  }`;

/**
 * Marks an invoice's bill paid, or not paid (null). Writes only the two paid
 * fields, so someone receiving on the same invoice loses nothing. A repeated
 * tap changes nothing, and it never makes a receipt (R6).
 */
export async function setReceiptPaid(graphql: AdminGraphql, handle: string, paid: { at: string; by: string } | null): Promise<void> {
  const node: any = (await graphql(PAID, { handle })).metaobjectByHandle;
  if (!node) throw new Error("This invoice no longer exists.");
  if (!!node.paidAt?.value === !!paid) return;
  const fields = [{ key: "paid_at", value: paid?.at ?? "" }, { key: "paid_by", value: paid?.by ?? "" }];
  const r: any = (await graphql(UPSERT, { handle, fields })).metaobjectUpsert;
  if (r.userErrors.length) throw new Error(r.userErrors.map((e: { message: string }) => e.message).join("; "));
}
