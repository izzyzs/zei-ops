/**
 * The `customer_request` metaobject, written by the staff request form. The
 * only place that knows its field keys. Every write is an upsert by the handle
 * the phone made before saving (`req-{id}`), so a retry can't save twice.
 *
 * The form gets `requestFormWriter`, which can do exactly two things: upload
 * one photo and add one request (Q1). It has no way to read a saved request
 * back (Q3). The nightly job uses `openRequests` and `closeRequests` (Q2).
 */

import type { CustomerRequest, RequestStatus } from "@zei-ops/core";
import { uploadFile, type Fetcher } from "./files";
import { variantGid } from "./offers";
import type { AdminGraphql } from "./setup/runSetup";

export const REQUEST_PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
/** The phone shrinks photos before sending; anything bigger than this wasn't shrunk. */
export const REQUEST_PHOTO_MAX_BYTES = 5 * 1024 * 1024;

export function requestFields(r: CustomerRequest) {
  const fields: { key: string; value: string }[] = [
    { key: "quantity", value: String(r.quantity) },
    { key: "requested_by", value: r.requestedBy },
    { key: "requested_at", value: r.requestedAt },
    { key: "status", value: r.status },
  ];
  const add = (key: string, value: string | undefined) => {
    if (value !== undefined && value !== "") fields.push({ key, value });
  };
  if (r.itemId) add("variant", variantGid(r.itemId));
  add("barcode", r.barcode);
  add("photo", r.photoFile);
  add("link", r.link);
  add("free_text", r.freeText);
  add("customer_contact", r.customerContact);
  return fields;
}

type FieldNode = { key: string; value: string | null };

export function requestFromFields(handle: string, fields: FieldNode[]): CustomerRequest {
  const f = new Map(fields.map((x) => [x.key, x.value ?? undefined]));
  const status = f.get("status");
  const variant = f.get("variant");
  return {
    handle,
    ...(variant ? { itemId: variant.split("/").pop()! } : {}),
    ...(f.get("barcode") ? { barcode: f.get("barcode") } : {}),
    ...(f.get("photo") ? { photoFile: f.get("photo") } : {}),
    ...(f.get("link") ? { link: f.get("link") } : {}),
    ...(f.get("free_text") ? { freeText: f.get("free_text") } : {}),
    quantity: Number(f.get("quantity") ?? 1),
    requestedBy: f.get("requested_by") ?? "",
    requestedAt: f.get("requested_at") ?? "",
    status: status === "ordered" || status === "closed" ? (status as RequestStatus) : "open",
  };
}

const UPSERT = `#graphql
  mutation UpsertCustomerRequest($handle: String!, $fields: [MetaobjectFieldInput!]!) {
    metaobjectUpsert(handle: { type: "customer_request", handle: $handle }, metaobject: { fields: $fields }) {
      metaobject { id }
      userErrors { field message }
    }
  }`;

const errors = (list: { message: string }[]) => list.map((e) => e.message).join("; ");

async function upsert(graphql: AdminGraphql, handle: string, fields: { key: string; value: string }[]): Promise<void> {
  const res: any = (await graphql(UPSERT, { handle, fields })).metaobjectUpsert;
  if (res.userErrors.length) throw new Error(`Request not saved: ${errors(res.userErrors)}`);
}

export class PhotoRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhotoRefused";
  }
}

/** What the request form may write (Q1): one photo, then one request. Nothing reads back (Q3). */
export interface RequestFormWriter {
  uploadPhoto(photo: { filename: string; mimeType: string; data: Blob }): Promise<string>;
  add(r: CustomerRequest): Promise<void>;
}

export function requestFormWriter(graphql: AdminGraphql, fetcher?: Fetcher): RequestFormWriter {
  return {
    async uploadPhoto(photo) {
      if (!(REQUEST_PHOTO_TYPES as readonly string[]).includes(photo.mimeType)) throw new PhotoRefused("Only photos (JPEG, PNG or WebP) can be attached.");
      if (photo.data.size === 0) throw new PhotoRefused("The photo is empty. Take it again.");
      if (photo.data.size > REQUEST_PHOTO_MAX_BYTES) throw new PhotoRefused("The photo is too big. Take it again.");
      const ext = photo.mimeType.split("/")[1]!.replace("jpeg", "jpg");
      const filename = `request-${(photo.filename.replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9-]+/g, "-").slice(0, 40) || "photo")}.${ext}`;
      return uploadFile(graphql, { filename, mimeType: photo.mimeType, data: photo.data, kind: "IMAGE" }, fetcher);
    },
    async add(r) {
      if (r.status !== "open") throw new Error("The request form only adds open requests");
      await upsert(graphql, r.handle, requestFields(r));
    },
  };
}

const OPEN = `#graphql
  query OpenCustomerRequests($after: String) {
    metaobjects(type: "customer_request", first: 250, after: $after, query: "fields.status:open") {
      pageInfo { hasNextPage endCursor }
      nodes { handle fields { key value } }
    }
  }`;

/** Open requests, for the nightly close (Q2) and, later, Build order. */
export async function openRequests(graphql: AdminGraphql): Promise<CustomerRequest[]> {
  const out: CustomerRequest[] = [];
  for (let after: string | null = null; ; ) {
    const page: any = (await graphql(OPEN, { after })).metaobjects;
    for (const n of page.nodes) out.push(requestFromFields(n.handle, n.fields));
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  // The filter needs the status field to be filterable; check again in case it isn't yet.
  return out.filter((r) => r.status === "open");
}

/**
 * Sets requests to closed (Q2). Writes only the status, so nothing else on the
 * record changes. One refusal doesn't stop the rest; the handles not closed
 * are returned, and the next night tries them again.
 */
export async function closeRequests(graphql: AdminGraphql, handles: string[]): Promise<{ closed: string[]; failed: { handle: string; error: string }[] }> {
  const closed: string[] = [];
  const failed: { handle: string; error: string }[] = [];
  for (const handle of handles) {
    try {
      await upsert(graphql, handle, [{ key: "status", value: "closed" }]);
      closed.push(handle);
    } catch (e) {
      failed.push({ handle, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { closed, failed };
}
