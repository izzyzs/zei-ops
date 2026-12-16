/**
 * The `receipt` metaobject: one per invoice received. The only place that
 * knows its field keys and the shape of its `lines` json. Every write is an
 * upsert by handle (`receipt-{distributor}-{invoice number}`), so the same
 * invoice can only ever have one receipt.
 */

import type { Receipt, ReceiptLine, RecordStore } from "@zei-ops/core";
import { variantGid, type DistributorRecord } from "./offers";
import type { AdminGraphql } from "./setup/runSetup";

const numericId = (gid: string) => gid.slice(gid.lastIndexOf("/") + 1);

/** Shopify's limit on a json field. */
const JSON_LIMIT = 128 * 1024;

/** The `lines` field: the cost factor with the invoice's lines as read and reviewed. */
interface LinesJson {
  version: 1;
  cost_factor: string;
  lines: {
    line_number: number;
    page: number | null;
    vendor_item_id: string | null;
    description: string;
    quantity_invoiced: number;
    price: string | null;
    line_total: string | null;
    variant: string | null;
  }[];
}

export function receiptLabel(r: Pick<Receipt, "invoiceNumber" | "invoiceDate" | "startedAt">, distributorName: string): string {
  return `${distributorName} · INV ${r.invoiceNumber} · ${r.invoiceDate ?? r.startedAt.slice(0, 10)}`;
}

const money = (amount: string) => JSON.stringify({ amount, currency_code: "USD" });

export function receiptFields(r: Receipt, distributor: DistributorRecord) {
  if (r.distributorHandle !== distributor.handle) throw new Error(`Receipt ${r.handle} is not from ${distributor.handle}`);
  const lines: LinesJson = {
    version: 1,
    cost_factor: r.costFactor,
    lines: r.lines.map((l) => ({
      line_number: l.lineNumber,
      page: l.page ?? null,
      vendor_item_id: l.vendorItemId ?? null,
      description: l.description,
      quantity_invoiced: l.quantityInvoiced,
      price: l.price,
      line_total: l.lineTotal ?? null,
      variant: l.itemId ? variantGid(l.itemId) : null,
    })),
  };
  const linesValue = JSON.stringify(lines);
  if (new TextEncoder().encode(linesValue).length > JSON_LIMIT) {
    throw new Error(`This invoice has too many lines to keep on one receipt (${r.lines.length}).`);
  }

  const fields: { key: string; value: string }[] = [
    { key: "label", value: receiptLabel(r, distributor.name) },
    { key: "distributor", value: distributor.id },
    { key: "invoice_number", value: r.invoiceNumber },
    { key: "started_by", value: r.startedBy },
    { key: "started_at", value: r.startedAt },
    { key: "lines", value: linesValue },
    { key: "pages_done", value: JSON.stringify(r.pagesDone) },
    { key: "status", value: r.status },
  ];
  const add = (key: string, value: string | number | undefined) => {
    if (value !== undefined && value !== "") fields.push({ key, value: String(value) });
  };
  add("invoice_date", r.invoiceDate);
  if (r.invoiceTotal) add("invoice_total", money(r.invoiceTotal.amount));
  add("boxes", r.stamp?.boxes);
  add("delivery_service", r.stamp?.deliveryService);
  add("stamp_received_by", r.stamp?.receivedBy);
  add("stamp_date", r.stamp?.date);
  add("first_scan", r.firstScanFile);
  add("finished_by", r.finishedBy);
  add("finished_at", r.finishedAt);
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
  const lines: LinesJson = JSON.parse(v("lines") ?? '{"version":1,"cost_factor":"1.000000","lines":[]}');
  const total = v("invoice_total") ? JSON.parse(v("invoice_total")!) : null;
  const stamp = {
    boxes: v("boxes") !== undefined ? Number(v("boxes")) : undefined,
    deliveryService: v("delivery_service"),
    receivedBy: v("stamp_received_by"),
    date: v("stamp_date"),
  };
  return {
    id,
    handle,
    distributorHandle: f.get("distributor")?.reference?.handle ?? "",
    invoiceNumber: v("invoice_number") ?? "",
    invoiceDate: v("invoice_date"),
    invoiceTotal: total ? { amount: Number(total.amount).toFixed(2), currencyCode: "USD" } : undefined,
    costFactor: lines.cost_factor,
    lines: lines.lines.map(
      (l): ReceiptLine => ({
        lineNumber: l.line_number,
        page: l.page ?? undefined,
        vendorItemId: l.vendor_item_id ?? undefined,
        description: l.description,
        quantityInvoiced: l.quantity_invoiced,
        price: l.price,
        lineTotal: l.line_total,
        itemId: l.variant ? numericId(l.variant) : null,
      }),
    ),
    pagesDone: v("pages_done") ? JSON.parse(v("pages_done")!) : [],
    stamp: Object.values(stamp).some((x) => x !== undefined) ? stamp : undefined,
    firstScanFile: v("first_scan"),
    firstScanUrl: f.get("first_scan")?.reference?.url ?? undefined,
    status: (v("status") ?? "open") as Receipt["status"],
    startedBy: v("started_by") ?? "",
    startedAt: v("started_at") ?? "",
    finishedBy: v("finished_by"),
    finishedAt: v("finished_at"),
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
  for (let after: string | null = null; out.length < limit; ) {
    const page: any = (await graphql(LIST, { query: `fields.status:${status}`, after })).metaobjects;
    for (const n of page.nodes) out.push(receiptFromFields(n.id, n.handle, n.fields));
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
      nodes { handle status: field(key: "status") { value } }
    }
  }`;

/** How many of the receipt's invoice lines are checked (C1), from its lots. */
export async function checkedLineCount(graphql: AdminGraphql, receipt: Pick<Receipt, "handle" | "invoiceNumber">): Promise<number> {
  const prefix = `lot-${receipt.handle.slice("receipt-".length)}-`;
  const query = `fields.invoice_number:"${receipt.invoiceNumber.replace(/["\\]/g, "\\$&")}"`;
  let checked = 0;
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(LOTS, { query, after })).metaobjects;
    for (const n of page.nodes) {
      const rest = n.handle.startsWith(prefix) ? n.handle.slice(prefix.length) : "";
      if (/^\d+$/.test(rest) && n.status?.value === "checked") checked++;
    }
    if (!page.pageInfo.hasNextPage) return checked;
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
