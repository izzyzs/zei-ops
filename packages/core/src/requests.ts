/**
 * Customer requests, from the staff request form (docs/architecture.md, Staff
 * request form). The form is add-only (Q1, Q3): it builds one new request per
 * save and never reads a saved one back. A request with only a description is
 * unconfirmed: it never counts for ordering and closes on its own (Q2).
 */

export type RequestStatus = "open" | "ordered" | "closed";

export interface CustomerRequest {
  handle: string;
  /** The catalog item, when the request is for one. */
  itemId?: string;
  /** A scanned barcode that matched no item. */
  barcode?: string;
  /** The photo file, as the adapter names it. Opaque to core. */
  photoFile?: string;
  link?: string;
  /** The description. A request with only this is unconfirmed. */
  freeText?: string;
  quantity: number;
  customerContact?: string;
  /** The name picked at sign-in. */
  requestedBy: string;
  requestedAt: string; // ISO date-time
  status: RequestStatus;
}

/** What the form sends. Every field is untrusted text from a phone. */
export interface RequestDraft {
  itemId?: string;
  barcode?: string;
  photoFile?: string;
  link?: string;
  freeText?: string;
  quantity?: number | string;
  customerContact?: string;
}

/** Longest description and contact kept, so a pasted paragraph can't fill a record. */
export const REQUEST_TEXT_LIMIT = 200;
export const REQUEST_QUANTITY_LIMIT = 999;

export class RequestInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestInvalid";
  }
}

/**
 * `req-{id}`. The id is a random token made on the phone before the first save
 * and reused by every retry: 16 to 64 lowercase letters, digits or dashes, so
 * two phones never pick the same one. Taken as it is, never reshaped, so two
 * different ids can't become the same handle.
 */
export function requestHandle(id: string): string {
  if (!/^[a-z0-9-]{16,64}$/.test(id)) throw new RequestInvalid("Reload the form and try again (bad request id).");
  return `req-${id}`;
}

const oneLine = (text: string | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

function cleanLink(text: string | undefined): string | undefined {
  const link = oneLine(text);
  if (!link) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(link) ? link : `https://${link}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new RequestInvalid("That link doesn't look like a web address.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new RequestInvalid("Only web links (http or https) can be saved.");
  if (!url.hostname.includes(".")) throw new RequestInvalid("That link doesn't look like a web address.");
  return url.toString();
}

/**
 * The request to save, from what the form sent, the signed-in name and the
 * handle made on the phone. Refuses a request with nothing to identify the
 * item, a quantity below 1, or a link that isn't a web address.
 */
export function buildRequest(
  draft: RequestDraft,
  who: { handle: string; requestedBy: string; requestedAt: string },
): CustomerRequest {
  const requestedBy = oneLine(who.requestedBy);
  if (!requestedBy) throw new RequestInvalid("Sign in again: no name is attached to this phone.");
  const itemId = oneLine(draft.itemId) || undefined;
  if (itemId && !/^\d+$/.test(itemId)) throw new RequestInvalid("Pick the product again.");
  const barcode = oneLine(draft.barcode).replace(/\s/g, "") || undefined;
  if (barcode && !/^[A-Za-z0-9-]{1,64}$/.test(barcode)) throw new RequestInvalid("That barcode has characters a barcode can't have.");
  const freeText = oneLine(draft.freeText).slice(0, REQUEST_TEXT_LIMIT) || undefined;
  const customerContact = oneLine(draft.customerContact).slice(0, REQUEST_TEXT_LIMIT) || undefined;
  const photoFile = oneLine(draft.photoFile) || undefined;
  const link = cleanLink(draft.link);

  const raw = typeof draft.quantity === "string" ? draft.quantity.trim() : draft.quantity;
  const quantity = raw === undefined || raw === "" ? 1 : Number(raw);
  if (!Number.isInteger(quantity) || quantity < 1) throw new RequestInvalid("How many: enter a whole number, 1 or more.");
  if (quantity > REQUEST_QUANTITY_LIMIT) throw new RequestInvalid(`How many: ${REQUEST_QUANTITY_LIMIT} at most.`);

  if (!itemId && !barcode && !photoFile && !link && !freeText) {
    throw new RequestInvalid("Pick a product, or add a photo, a link or a few words about the item.");
  }
  if (Number.isNaN(Date.parse(who.requestedAt))) throw new Error(`Not a date-time: ${who.requestedAt}`);

  return {
    handle: who.handle,
    ...(itemId ? { itemId } : {}),
    ...(barcode ? { barcode } : {}),
    ...(photoFile ? { photoFile } : {}),
    ...(link ? { link } : {}),
    ...(freeText ? { freeText } : {}),
    quantity,
    ...(customerContact ? { customerContact } : {}),
    requestedBy,
    requestedAt: who.requestedAt,
    status: "open",
  };
}

/**
 * Confirmed: the request names the item by a catalog product, a barcode, a
 * photo or a link. Decided from what was saved; staff tick nothing.
 */
export function isConfirmed(r: Pick<CustomerRequest, "itemId" | "barcode" | "photoFile" | "link">): boolean {
  return Boolean(r.itemId || r.barcode || r.photoFile || r.link);
}

/** Q2: only open, confirmed requests count for ordering (suggested quantities and not-in-catalog counts). */
export function countsForOrdering(r: CustomerRequest): boolean {
  return r.status === "open" && isConfirmed(r);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Q2: open unconfirmed requests whose age has reached `days` (deployment
 * config, default 45), for the nightly job to set to closed. Confirmed
 * requests are never closed here.
 */
export function unconfirmedToClose(requests: CustomerRequest[], now: Date, days: number): CustomerRequest[] {
  if (!Number.isInteger(days) || days < 1) throw new Error(`Close-after days must be a whole number, 1 or more: ${days}`);
  return requests.filter((r) => {
    if (r.status !== "open" || isConfirmed(r)) return false;
    const at = Date.parse(r.requestedAt);
    return !Number.isNaN(at) && now.getTime() - at >= days * DAY_MS;
  });
}

/** Where requests are saved. The request form only ever calls `add` (Q1, Q3). */
export interface RequestStore {
  add(r: CustomerRequest): Promise<void>;
}
