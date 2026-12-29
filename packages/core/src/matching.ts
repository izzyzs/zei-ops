/**
 * Match invoice lines to store items (function A, step 3 in docs/architecture.md).
 *
 * Order: barcode, then SKU, then an existing offer's vendor item ID from the
 * same distributor. Those are sure matches. After that, title matches are only
 * suggestions a person must confirm: first a title that contains the vendor
 * item ID as a whole word, then one that contains it with one character off
 * (OCR slips such as DBB0023 for DBB023), then shared words.
 */

import type { CatalogItem } from "./ports";

export interface KnownOffer {
  itemId: string;
  distributorHandle: string;
  vendorItemId: string;
}

export interface LineToMatch {
  vendorItemId?: string | null;
  barcode?: string | null;
  description?: string | null;
}

export type MatchKind = "barcode" | "sku" | "offer" | "title_code" | "title_code_near" | "title_words" | "none";

export interface MatchResult {
  kind: MatchKind;
  /** Best first. Sure matches have exactly one candidate. */
  candidates: { itemId: string; title: string; score: number }[];
  /** True for every title match: a person confirms it before an offer is written. */
  needsConfirmation: boolean;
  /** Set when a sure key matched more than one item, so nothing is picked. */
  ambiguous?: boolean;
}

const norm = (s: string) => s.trim().toUpperCase();
const digits = (s: string) => s.replace(/\D/g, "");

export function titleTokens(title: string): string[] {
  return norm(title)
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
}

/** Levenshtein distance, stopping early once it passes `max`. */
export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur: number[] = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const value = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(value);
      best = Math.min(best, value);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

export class Matcher {
  private byBarcode = new Map<string, CatalogItem[]>();
  private bySku = new Map<string, CatalogItem[]>();
  private byToken = new Map<string, CatalogItem[]>();
  private byOffer = new Map<string, string[]>();
  private items = new Map<string, CatalogItem>();

  /** `others` are found by code only; their titles are never suggested. */
  constructor(catalog: CatalogItem[], offers: KnownOffer[] = [], others: CatalogItem[] = []) {
    const add = (map: Map<string, CatalogItem[]>, key: string, item: CatalogItem) => {
      if (!key) return;
      const list = map.get(key) ?? [];
      if (!list.includes(item)) list.push(item);
      map.set(key, list);
    };
    const own = new Set(catalog);
    for (const item of [...catalog, ...others]) {
      this.items.set(item.itemId, item);
      for (const b of item.barcodes) add(this.byBarcode, digits(b), item);
      if (item.sku) add(this.bySku, norm(item.sku), item);
      if (own.has(item)) for (const t of new Set(titleTokens(item.title))) add(this.byToken, t, item);
    }
    for (const o of offers) {
      const key = `${o.distributorHandle}|${norm(o.vendorItemId)}`;
      this.byOffer.set(key, [...new Set([...(this.byOffer.get(key) ?? []), o.itemId])]);
    }
  }

  match(line: LineToMatch, distributorHandle: string): MatchResult {
    const sure = (kind: MatchKind, found: CatalogItem[] | undefined): MatchResult | null => {
      if (!found?.length) return null;
      const candidates = found.map((i) => ({ itemId: i.itemId, title: i.title, score: 1 }));
      return found.length === 1
        ? { kind, candidates, needsConfirmation: false }
        : { kind, candidates, needsConfirmation: true, ambiguous: true };
    };

    const barcode = line.barcode ? digits(line.barcode) : "";
    const code = line.vendorItemId ? norm(line.vendorItemId) : "";

    const viaBarcode = barcode && sure("barcode", this.byBarcode.get(barcode));
    if (viaBarcode) return viaBarcode;
    const viaSku = sure("sku", [...(barcode ? this.bySku.get(barcode) ?? [] : []), ...(code ? this.bySku.get(code) ?? [] : [])]);
    if (viaSku) return viaSku;
    if (code) {
      const ids = this.byOffer.get(`${distributorHandle}|${code}`);
      const viaOffer = sure("offer", ids?.map((id) => this.items.get(id)).filter((i): i is CatalogItem => !!i));
      if (viaOffer) return viaOffer;

      const exact = this.byToken.get(code);
      if (exact?.length) return this.suggest("title_code", exact, 0.9);

      if (code.length >= 4) {
        const near: CatalogItem[] = [];
        for (const [token, items] of this.byToken) {
          if (token.length >= 4 && /\d/.test(token) && editDistance(token, code, 1) <= 1) near.push(...items);
        }
        if (near.length) return this.suggest("title_code_near", [...new Set(near)], 0.7);
      }
    }

    const words = titleTokens(line.description ?? "").filter((w) => w.length >= 3 && /[A-Z]/.test(w));
    if (words.length) {
      const scores = new Map<CatalogItem, number>();
      for (const w of new Set(words)) for (const item of this.byToken.get(w) ?? []) scores.set(item, (scores.get(item) ?? 0) + 1);
      const ranked = [...scores]
        .map(([item, hits]) => ({ item, score: hits / new Set([...words, ...titleTokens(item.title)]).size }))
        .filter((r) => r.score >= 0.25)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
      if (ranked.length) {
        return {
          kind: "title_words",
          candidates: ranked.map((r) => ({ itemId: r.item.itemId, title: r.item.title, score: Number(r.score.toFixed(2)) })),
          needsConfirmation: true,
        };
      }
    }
    return { kind: "none", candidates: [], needsConfirmation: true };
  }

  private suggest(kind: MatchKind, items: CatalogItem[], score: number): MatchResult {
    return {
      kind,
      candidates: items.slice(0, 5).map((i) => ({ itemId: i.itemId, title: i.title, score })),
      needsConfirmation: true,
      ...(items.length > 1 ? { ambiguous: true } : {}),
    };
  }
}
