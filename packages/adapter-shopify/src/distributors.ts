/**
 * The Distributors page on Shopify: reading, adding, editing and deleting
 * `distributor` metaobjects, and the store's Vendor names for the Add picker.
 *
 * Every write is an upsert by handle. Add first checks that the handle is
 * free, so it never overwrites a distributor; Edit upserts the existing
 * handle and never changes it (receipt, lot and offer handles start with it).
 * Delete is refused while anything still references the distributor
 * (receipts, lots, offers, order plans), so no record is left pointing at
 * nothing. Nothing here touches products, stock or costs.
 */

import { fromMicros, OPENING_STOCK_DISTRIBUTOR, toMicros, type DistributorDetails, type OrderingPattern } from "@zei-ops/core";
import type { AdminGraphql } from "./setup/runSetup";

export interface DistributorEntry extends DistributorDetails {
  id: string;
  handle: string;
  /** The reserved opening-stock distributor: shown, never edited or deleted. */
  reserved: boolean;
  /** Whether anything (receipts, lots, offers, order plans) points to it. Only unused ones can be deleted. */
  inUse: boolean;
}

const errors = (list: { message: string }[]) => list.map((e) => e.message).join("; ");

const LIST = `#graphql
  query DistributorsPage($after: String) {
    metaobjects(type: "distributor", first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id handle fields { key value } referencedBy(first: 1) { nodes { key } } }
    }
  }`;

type Node = { id: string; handle: string; fields: { key: string; value: string | null }[]; referencedBy: { nodes: unknown[] } };

function entry(n: Node): DistributorEntry {
  const f = new Map(n.fields.map((x) => [x.key, x.value ?? ""]));
  const out: DistributorEntry = { id: n.id, handle: n.handle, name: f.get("name") || n.handle, reserved: n.handle === OPENING_STOCK_DISTRIBUTOR, inUse: n.referencedBy.nodes.length > 0 };
  const min = f.get("order_minimum");
  if (min) {
    try {
      out.orderMinimum = fromMicros(toMicros(String(JSON.parse(min).amount)), 2);
    } catch {
      /* a hand-edited value Shopify accepted but we can't read: leave it out */
    }
  }
  if (f.get("ordering_pattern")) out.orderingPattern = f.get("ordering_pattern") as OrderingPattern;
  if (f.get("order_interval_days")) out.orderIntervalDays = Number(f.get("order_interval_days"));
  if (f.get("days_to_pay")) out.daysToPay = Number(f.get("days_to_pay"));
  if (f.get("no_payback_target") === "true") out.noPaybackTarget = true;
  if (f.get("website")) out.website = f.get("website");
  if (f.get("notes")) out.notes = f.get("notes");
  return out;
}

/** Every distributor with all its details, sorted by name. */
export async function listDistributors(graphql: AdminGraphql): Promise<DistributorEntry[]> {
  const out: DistributorEntry[] = [];
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(LIST, { after })).metaobjects;
    out.push(...page.nodes.map(entry));
    if (!page.pageInfo.hasNextPage) return out.sort((a, b) => a.name.localeCompare(b.name));
    after = page.pageInfo.endCursor;
  }
}

function values(d: DistributorDetails): Record<string, string> {
  return {
    name: d.name,
    order_minimum: d.orderMinimum ? JSON.stringify({ amount: d.orderMinimum, currency_code: "USD" }) : "",
    ordering_pattern: d.orderingPattern ?? "",
    order_interval_days: d.orderIntervalDays ? String(d.orderIntervalDays) : "",
    days_to_pay: d.daysToPay === undefined ? "" : String(d.daysToPay),
    no_payback_target: d.noPaybackTarget ? "true" : "",
    website: d.website ?? "",
    notes: d.notes ?? "",
  };
}

/**
 * The field values to write. With `before` (the values the person's form
 * was loaded with), only the fields they changed, so a save never undoes
 * someone else's edit to another field; a field they emptied is sent empty,
 * which removes it. Without, every field that has a value.
 */
export function distributorFields(d: DistributorDetails, before?: DistributorDetails): { key: string; value: string }[] {
  const next = values(d);
  const prev = before ? values(before) : undefined;
  return Object.entries(next)
    .filter(([key, value]) => (prev ? prev[key] !== value : value !== ""))
    // Shopify clears a field sent empty, but a true-or-false field has to be sent as one of the two.
    .map(([key, value]) => ({ key, value: key === "no_payback_target" && !value ? "false" : value }));
}

const BY_HANDLE = `#graphql
  query DistributorByHandle($handle: String!) {
    metaobjectByHandle(handle: { type: "distributor", handle: $handle }) {
      id
      handle
      fields { key value }
      referencedBy(first: 1) { nodes { key } }
    }
  }`;

const UPSERT = `#graphql
  mutation DistributorUpsert($handle: String!, $fields: [MetaobjectFieldInput!]!) {
    metaobjectUpsert(handle: { type: "distributor", handle: $handle }, metaobject: { fields: $fields }) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

const DELETE = `#graphql
  mutation DistributorDelete($id: ID!) {
    metaobjectDelete(id: $id) { deletedId userErrors { field message } }
  }`;

async function upsert(graphql: AdminGraphql, handle: string, fields: { key: string; value: string }[]): Promise<string> {
  const r: any = (await graphql(UPSERT, { handle, fields })).metaobjectUpsert;
  if (r.userErrors.length) throw new Error(errors(r.userErrors));
  return r.metaobject.id;
}

/**
 * Adds a distributor under a new handle. Refuses if the handle is taken.
 * (Two Adds of the same new name in the same moment could both pass the
 * check; the second then saves over the first. Accepted: it needs two people
 * adding the same distributor at once, and the result is still one record.)
 */
export async function addDistributor(graphql: AdminGraphql, handle: string, d: DistributorDetails): Promise<string> {
  if (handle === OPENING_STOCK_DISTRIBUTOR) throw new Error("That distributor is reserved for opening stock.");
  if ((await graphql(BY_HANDLE, { handle })).metaobjectByHandle) throw new Error("A distributor with this name already exists.");
  return upsert(graphql, handle, distributorFields(d));
}

/**
 * Saves an edit to an existing distributor: only the fields changed from
 * `before`, the values the form was loaded with. Its handle never changes.
 */
export async function editDistributor(graphql: AdminGraphql, handle: string, d: DistributorDetails, before: DistributorDetails): Promise<string> {
  if (handle === OPENING_STOCK_DISTRIBUTOR) throw new Error("The opening-stock distributor can't be edited here.");
  if (!(await graphql(BY_HANDLE, { handle })).metaobjectByHandle) throw new Error("This distributor no longer exists.");
  const fields = distributorFields(d, before);
  if (!fields.length) return (await graphql(BY_HANDLE, { handle })).metaobjectByHandle.id;
  return upsert(graphql, handle, fields);
}

/** Deletes a distributor nothing references. Refused otherwise; looked up again just before deleting. */
export async function deleteDistributor(graphql: AdminGraphql, handle: string): Promise<void> {
  if (handle === OPENING_STOCK_DISTRIBUTOR) throw new Error("The opening-stock distributor can't be deleted.");
  const node = (await graphql(BY_HANDLE, { handle })).metaobjectByHandle;
  if (!node) return; // already gone: a retried delete is done
  if (node.referencedBy.nodes.length) throw new Error("This distributor has invoices, costs or orders, so it can't be deleted.");
  const r: any = (await graphql(DELETE, { id: node.id })).metaobjectDelete;
  if (r.userErrors.length) throw new Error(errors(r.userErrors));
}

const VENDORS = `#graphql
  query ProductVendors($after: String) {
    productVendors(first: 1000, after: $after) { pageInfo { hasNextPage endCursor } nodes }
  }`;

/** Every Vendor value on the store's products, for the Add picker. */
export async function loadProductVendors(graphql: AdminGraphql): Promise<string[]> {
  const out: string[] = [];
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(VENDORS, { after })).productVendors;
    out.push(...(page.nodes as string[]));
    if (!page.pageInfo.hasNextPage) return out;
    after = page.pageInfo.endCursor;
  }
}
