/**
 * Quick add (docs/architecture.md, Receive stock screen, flow step 4; added
 * Dec 16): a product not in the store yet is created at receiving, with no
 * stock, and then received on the open invoice like any scanned product.
 *
 * N1: at most one product per barcode however often it is retried (the
 * barcode is looked up again before every create), no stock at creation
 * (stock comes only from the count that follows, R2), and a tag is created
 * only when "Create tag" was chosen.
 */

import type { CatalogItem, ProductStore } from "./ports";
import { checkPrice, ReceivingError } from "./receiving";
import { saveCount, type CountResult, type ReceivingDeps } from "./receivingSave";

// ---------------------------------------------------------------- tags

/** Tags compared the way people misspell them: case, spaces, hyphens and underscores ignored. */
export function tagKey(tag: string): string {
  return tag.toLowerCase().replace(/[\s_-]+/g, "");
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

/**
 * What the tag picker shows for what was typed: existing tags that are the
 * same but for case or spaces first, then ones close in spelling, then ones
 * that contain it. So a misspelling finds the tag it meant before anyone
 * presses "Create tag".
 */
export function similarTags(typed: string, existing: string[], limit = 8): string[] {
  const key = tagKey(typed);
  if (!key) return [];
  const allowed = key.length <= 4 ? 1 : 2;
  const scored: { tag: string; score: number }[] = [];
  for (const tag of new Set(existing)) {
    const k = tagKey(tag);
    let score: number | null = null;
    if (k === key) score = 0;
    else if (k.startsWith(key)) score = 1;
    else if (editDistance(k, key) <= allowed) score = 2;
    else if (k.includes(key)) score = 3;
    if (score !== null) scored.push({ tag, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.tag.length - b.tag.length || a.tag.localeCompare(b.tag))
    .slice(0, limit)
    .map((s) => s.tag);
}

/** A tag as picked: an existing one, or a new one only with "Create tag". */
export interface TagPick {
  name: string;
  create?: boolean;
}

/**
 * N1: the tags to send. An existing tag keeps the store's own spelling. A tag
 * the store doesn't have is refused unless "Create tag" was chosen, and a
 * "new" tag that matches an existing one but for case or spaces uses the
 * existing one instead, so no duplicate is made.
 */
export function resolveTags(picks: TagPick[], existing: string[]): string[] {
  const byKey = new Map<string, string>();
  for (const tag of existing) if (!byKey.has(tagKey(tag))) byKey.set(tagKey(tag), tag);
  const out = new Map<string, string>();
  for (const pick of picks) {
    const name = pick.name.trim().replace(/\s+/g, " ");
    const key = tagKey(name);
    if (!key) continue;
    if (name.includes(",")) throw new ReceivingError(`A tag can't contain a comma: ${name}`);
    const known = byKey.get(key);
    if (known) out.set(key, known);
    else if (pick.create) out.set(key, name);
    else throw new ReceivingError(`"${name}" isn't one of the store's tags. Pick it from the list, or choose Create tag.`);
  }
  return [...out.values()];
}

// ---------------------------------------------------------------- Quick add

export interface QuickAddInput {
  receiptHandle: string;
  /** The vendor on the new product: the invoice's distributor name. */
  vendorName: string;
  barcode: string;
  title: string;
  /** Retail price. */
  price: string;
  /** Cost per unit from the invoice line. */
  cost: string;
  quantity: number;
  tags: TagPick[];
  /** The store's product tags, as the picker loaded them. */
  existingTags: string[];
  /** Made on screen before the first attempt and reused by every retry. */
  countHandle: string;
  enteredBy: string;
  enteredAt: string;
  today: string;
}

export interface QuickAddResult extends CountResult {
  item: CatalogItem;
  /** False when a product with this barcode already existed (or a previous try made it). */
  created: boolean;
}

function withBarcode(items: CatalogItem[], barcode: string): CatalogItem | undefined {
  return items.find((i) => i.barcodes.includes(barcode)) ?? items.find((i) => i.sku === barcode);
}

/**
 * Creates the product unless one already has the barcode, then saves its
 * count on the open invoice. Call again with the same input to retry: the
 * barcode is looked up first, so a product made by an earlier try is reused.
 */
export async function quickAdd(deps: ReceivingDeps & { products: ProductStore }, input: QuickAddInput): Promise<QuickAddResult> {
  const receipt = await deps.records.getReceipt(input.receiptHandle);
  if (!receipt) throw new ReceivingError(`No invoice ${input.receiptHandle}`);
  // A closed invoice is completed, not locked: the count is saved and logged (C5).
  const barcode = input.barcode.trim();
  const title = input.title.trim();
  if (!barcode) throw new ReceivingError("Scan or type the barcode.");
  if (!title) throw new ReceivingError("Type the product's title.");
  if (!input.vendorName.trim()) throw new ReceivingError("The invoice's distributor has no name.");
  const price = checkPrice(input.price);
  const cost = checkPrice(input.cost);
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) throw new ReceivingError("A count is a whole number above 0.");
  const tags = resolveTags(input.tags, input.existingTags);

  let item = withBarcode(await deps.products.findByCode(barcode), barcode);
  let created = false;
  if (item) {
    // Maybe made by an earlier try that failed before it was done.
    await deps.products.finishProduct({ title, barcode });
  } else {
    item = await deps.products.createProduct({ title, vendor: input.vendorName.trim(), barcode, sku: barcode, price, cost, tags });
    created = true;
  }
  const result = await saveCount(deps, {
    receiptHandle: receipt.handle,
    itemId: item.itemId,
    countHandle: input.countHandle,
    kind: "count",
    quantity: input.quantity,
    cost,
    enteredBy: input.enteredBy,
    enteredAt: input.enteredAt,
    today: input.today,
  });
  return { ...result, item, created };
}
