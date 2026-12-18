/**
 * The search copy of the catalog in the app's database, so the request form
 * searches without calling the store on every keystroke. Kept current by
 * product webhooks and a nightly full refresh, which also removes rows for
 * products that are gone. Holds no costs, prices or stock.
 */

import type { Sql } from "@zei-ops/ledger-postgres";

export interface CatalogRow {
  itemId: string;
  productId: string;
  title: string;
  variantTitle?: string;
  vendor?: string;
  barcode?: string;
  sku?: string;
  imageUrl?: string;
}

/** What the form shows for a match: enough to recognise the product. */
export interface CatalogMatch {
  itemId: string;
  title: string;
  variantTitle?: string;
  vendor?: string;
  barcode?: string;
  imageUrl?: string;
}

const normalize = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Words of the query, with LIKE's special characters made literal. */
const words = (text: string) =>
  normalize(text)
    .split(" ")
    .filter(Boolean)
    .slice(0, 6);

const like = (word: string) => `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const searchText = (r: CatalogRow) => normalize([r.title, r.variantTitle, r.vendor, r.barcode, r.sku].filter(Boolean).join(" "));

const blank = (v: string | undefined) => (v && v.trim() ? v.trim() : null);

type Row = { item_id: string; title: string; variant_title: string | null; vendor: string | null; barcode: string | null; image_url: string | null };
const match = (r: Row): CatalogMatch => ({
  itemId: r.item_id,
  title: r.title,
  ...(r.variant_title ? { variantTitle: r.variant_title } : {}),
  ...(r.vendor ? { vendor: r.vendor } : {}),
  ...(r.barcode ? { barcode: r.barcode } : {}),
  ...(r.image_url ? { imageUrl: r.image_url } : {}),
});
const COLS = `item_id, title, variant_title, vendor, barcode, image_url`;

export function catalogCopy(sql: Sql, shop: string) {
  const upsertOne = (tx: Sql, r: CatalogRow, at: string) =>
    tx.run(
      `INSERT INTO catalog_item (shop, item_id, product_id, title, variant_title, vendor, barcode, sku, image_url, search_text, refreshed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (shop, item_id) DO UPDATE SET product_id = excluded.product_id, title = excluded.title,
         variant_title = excluded.variant_title, vendor = excluded.vendor, barcode = excluded.barcode, sku = excluded.sku,
         image_url = excluded.image_url, search_text = excluded.search_text, refreshed_at = excluded.refreshed_at`,
      [shop, r.itemId, r.productId, r.title, blank(r.variantTitle), blank(r.vendor), blank(r.barcode), blank(r.sku), blank(r.imageUrl), searchText(r), at],
    );

  return {
    /** Adds or updates rows (a refresh page, or one product from a webhook). */
    async upsert(rows: CatalogRow[], at = new Date().toISOString()): Promise<void> {
      if (!rows.length) return;
      await sql.transaction(async (tx) => {
        for (const r of rows) await upsertOne(tx, r, at);
      });
    },

    /**
     * One product from a webhook: its variants as they are now. Variants the
     * product no longer has are removed.
     */
    async replaceProduct(productId: string, rows: CatalogRow[], at = new Date().toISOString()): Promise<void> {
      await sql.transaction(async (tx) => {
        const keep = new Set(rows.map((r) => r.itemId));
        const have = await tx.all<{ item_id: string }>(`SELECT item_id FROM catalog_item WHERE shop = ? AND product_id = ?`, [shop, productId]);
        for (const h of have) if (!keep.has(h.item_id)) await tx.run(`DELETE FROM catalog_item WHERE shop = ? AND item_id = ?`, [shop, h.item_id]);
        for (const r of rows) await upsertOne(tx, r, at);
      });
    },

    async removeProduct(productId: string): Promise<void> {
      await sql.run(`DELETE FROM catalog_item WHERE shop = ? AND product_id = ?`, [shop, productId]);
    },

    /** After a full refresh that started at `startedAt`: removes rows the refresh didn't see. */
    async removeNotRefreshedSince(startedAt: string): Promise<number> {
      return sql.run(`DELETE FROM catalog_item WHERE shop = ? AND refreshed_at < ?`, [shop, startedAt]);
    },

    async size(): Promise<number> {
      const rows = await sql.all<{ n: number | string }>(`SELECT COUNT(*) AS n FROM catalog_item WHERE shop = ?`, [shop]);
      return Number(rows[0]?.n ?? 0);
    },

    /** Products whose barcode or SKU is exactly this code (a scan). */
    async byCode(code: string, limit = 10): Promise<CatalogMatch[]> {
      const c = code.trim();
      if (!c) return [];
      const rows = await sql.all<Row>(`SELECT ${COLS} FROM catalog_item WHERE shop = ? AND (barcode = ? OR sku = ?) ORDER BY title LIMIT ?`, [shop, c, c, limit]);
      return rows.map(match);
    },

    /**
     * Typed search: every word must appear in the name, variant, brand,
     * barcode or SKU. Exact barcode or SKU matches come first.
     */
    async search(text: string, limit = 20): Promise<CatalogMatch[]> {
      const ws = words(text);
      if (!ws.length) return [];
      const exact = await this.byCode(text, limit);
      const where = ws.map(() => `search_text LIKE ? ESCAPE '\\'`).join(" AND ");
      const rows = await sql.all<Row>(`SELECT ${COLS} FROM catalog_item WHERE shop = ? AND ${where} ORDER BY title LIMIT ?`, [shop, ...ws.map(like), limit]);
      const seen = new Set(exact.map((m) => m.itemId));
      return [...exact, ...rows.map(match).filter((m) => !seen.has(m.itemId))].slice(0, limit);
    },
  };
}
