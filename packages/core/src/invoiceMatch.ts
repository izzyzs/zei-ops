/**
 * Look-alike invoice numbers, so a typo at Open invoice doesn't quietly start
 * a second invoice for a delivery that is already open (decided Dec 18).
 * Only warns: the person can still say it's a different invoice.
 */

import { slugify } from "./handles";

/** Letters and digits only, lower case, without a leading "inv" or leading zeros. */
export function invoiceKey(invoiceNumber: string): string {
  return slugify(invoiceNumber)
    .replace(/-/g, "")
    .replace(/^inv(?:oice)?(?=\d)/, "")
    .replace(/^0+(?=.)/, "");
}

/** Edits (one change, add, drop, or swap of two neighbours) to turn a into b, up to 2. */
function editsUpTo2(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const w = b.length + 1;
  const d = new Array<number>((a.length + 1) * w).fill(0);
  const at = (i: number, j: number) => d[i * w + j] ?? 0;
  for (let i = 0; i <= a.length; i++) d[i * w] = i;
  for (let j = 0; j <= b.length; j++) d[j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, at(i - 2, j - 2) + 1);
      d[i * w + j] = best;
    }
  }
  return Math.min(at(a.length, b.length), 2);
}

/**
 * True when two invoice numbers of the same distributor are probably the same
 * invoice typed two ways: the same once spaces, dashes, "INV" and leading
 * zeros are dropped, or one keystroke apart (4+ characters, so short numbers
 * don't match everything).
 */
export function looksLikeSameInvoice(a: string, b: string): boolean {
  const x = invoiceKey(a);
  const y = invoiceKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return Math.min(x.length, y.length) >= 4 && editsUpTo2(x, y) === 1;
}

/**
 * The distributor's existing invoices that look like the one being typed,
 * leaving out the exact same invoice (that one simply opens again). Open
 * invoices count when one keystroke apart; closed ones only when the same
 * number typed differently, because consecutive invoices (last week's
 * 1009334, this week's 1009335) are one keystroke apart by nature.
 */
export function similarInvoices<T extends { handle: string; distributorHandle: string; invoiceNumber: string; status: "open" | "closed" }>(
  typed: { handle: string; distributorHandle: string; invoiceNumber: string },
  existing: T[],
): T[] {
  const key = invoiceKey(typed.invoiceNumber);
  return existing.filter(
    (r) =>
      r.distributorHandle === typed.distributorHandle &&
      r.handle !== typed.handle &&
      (r.status === "open" ? looksLikeSameInvoice(r.invoiceNumber, typed.invoiceNumber) : !!key && invoiceKey(r.invoiceNumber) === key),
  );
}
