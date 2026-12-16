/**
 * Record handles. Every write is an upsert by handle, so the handle is what
 * guarantees one offer per distributor and item (O1) and one lot per receipt
 * line (R1).
 */

export function slugify(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function distributorHandle(name: string): string {
  const handle = slugify(name);
  if (!handle) throw new Error("Distributor name has no letters or digits");
  return handle;
}

/**
 * `{distributor}--{vendor item id}`, or `{distributor}--v{item id}` when the
 * distributor has no item code for this product.
 */
export function offerHandle(
  distributor: string,
  ref: { vendorItemId?: string; itemId: string },
): string {
  const code = ref.vendorItemId?.trim();
  if (code) return `${distributor}--${slugify(code)}`;
  const id = ref.itemId.trim();
  if (!/^\d+$/.test(id)) throw new Error(`Item id must be numeric: ${ref.itemId}`);
  return `${distributor}--v${id}`;
}

function invoicePart(distributor: string, invoiceNumber: string): string {
  const dist = slugify(distributor);
  const invoice = slugify(invoiceNumber);
  if (!dist) throw new Error("Distributor handle is empty");
  if (!invoice) throw new Error("Invoice number is empty");
  return `${dist}-${invoice}`;
}

/** `receipt-{distributor}-{invoice number}`: the same invoice can only ever have one receipt. */
export function receiptHandle(distributor: string, invoiceNumber: string): string {
  return `receipt-${invoicePart(distributor, invoiceNumber)}`;
}

/** `lot-{distributor}-{invoice number}-{line}`: one lot per invoice line, so a retry upserts the same lot. */
export function lotHandle(distributor: string, invoiceNumber: string, lineNumber: number): string {
  if (!Number.isInteger(lineNumber) || lineNumber < 1) {
    throw new Error(`Line number must be a positive integer: ${lineNumber}`);
  }
  return `lot-${invoicePart(distributor, invoiceNumber)}-${lineNumber}`;
}

/** `lot-{distributor}-{invoice number}-x{item id}`, for a product found that isn't on the invoice. */
export function notOnInvoiceLotHandle(distributor: string, invoiceNumber: string, itemId: string): string {
  const id = itemId.trim();
  if (!/^\d+$/.test(id)) throw new Error(`Item id must be numeric: ${itemId}`);
  return `lot-${invoicePart(distributor, invoiceNumber)}-x${id}`;
}

/** `rc-{id}`. The id is made on screen before the first save attempt and reused by every retry. */
export function countHandle(id: string): string {
  const slug = slugify(id);
  if (!slug) throw new Error("Count id is empty");
  return `rc-${slug}`;
}

/** Idempotency key for a lot's shelf-count correction (R8). */
export function shelfCountKey(lotHandle: string): string {
  return `count-${lotHandle}`;
}
