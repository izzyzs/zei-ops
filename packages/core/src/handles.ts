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

/** `lot-{receipt id}-{line number}`. Generated before the first save attempt. */
export function lotHandle(receiptId: string, lineNumber: number): string {
  if (!Number.isInteger(lineNumber) || lineNumber < 1) {
    throw new Error(`Line number must be a positive integer: ${lineNumber}`);
  }
  const receipt = slugify(receiptId);
  if (!receipt) throw new Error("Receipt id is empty");
  return `lot-${receipt}-${lineNumber}`;
}
