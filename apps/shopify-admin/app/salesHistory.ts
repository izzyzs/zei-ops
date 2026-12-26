import type { DailySales } from "@zei-ops/core";
import type { Sql } from "@zei-ops/ledger-postgres";

/**
 * The app's copy of units sold per product per day (tables `item_sales` and
 * `sales_refresh`, made by the Prisma migration), so Build order doesn't read
 * a year of orders each time it opens. Kept free of the app's other modules,
 * so tests can run it on their own database.
 */

export interface SalesCoverage {
  finishedAt: string;
  /** The last full day the numbers include. */
  throughDay: string;
  /** The day of the oldest order read. */
  firstDay: string | null;
  orders: number;
}

type Row = { item_id: string; daily: string };
const read = (rows: Row[]) => new Map(rows.map((r) => [r.item_id, JSON.parse(r.daily) as DailySales]));

export function salesHistory(sql: Sql, shop: string) {
  return {
    /**
     * Replaces the whole copy. Rows are written in batches and old ones removed
     * last, so a refresh cut off half way leaves every product with either its
     * new or its old numbers.
     */
    async replace(items: Map<string, DailySales>, coverage: SalesCoverage, startedAt: string): Promise<void> {
      const rows = [...items];
      for (let i = 0; i < rows.length; i += 200) {
        const batch = rows.slice(i, i + 200);
        await sql.run(
          `INSERT INTO item_sales (shop, item_id, daily, refreshed_at) VALUES ${batch.map(() => "(?, ?, ?, ?)").join(", ")}
           ON CONFLICT (shop, item_id) DO UPDATE SET daily = excluded.daily, refreshed_at = excluded.refreshed_at`,
          batch.flatMap(([itemId, daily]) => [shop, itemId, JSON.stringify(daily), startedAt]),
        );
      }
      await sql.run(`DELETE FROM item_sales WHERE shop = ? AND refreshed_at < ?`, [shop, startedAt]);
      await sql.run(
        `INSERT INTO sales_refresh (shop, finished_at, through_day, first_day, orders) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (shop) DO UPDATE SET finished_at = excluded.finished_at, through_day = excluded.through_day, first_day = excluded.first_day, orders = excluded.orders`,
        [shop, coverage.finishedAt, coverage.throughDay, coverage.firstDay, coverage.orders],
      );
    },

    /** Null when sales were never read. */
    async coverage(): Promise<SalesCoverage | null> {
      const [r] = await sql.all<{ finished_at: string; through_day: string; first_day: string | null; orders: number }>(
        `SELECT finished_at, through_day, first_day, orders FROM sales_refresh WHERE shop = ?`,
        [shop],
      );
      return r ? { finishedAt: r.finished_at, throughDay: r.through_day, firstDay: r.first_day, orders: Number(r.orders) } : null;
    },

    /** Sales of these products. One that sold nothing is left out. */
    async forItems(itemIds: string[]): Promise<Map<string, DailySales>> {
      const out = new Map<string, DailySales>();
      const unique = [...new Set(itemIds)];
      for (let i = 0; i < unique.length; i += 500) {
        const batch = unique.slice(i, i + 500);
        const rows = await sql.all<Row>(`SELECT item_id, daily FROM item_sales WHERE shop = ? AND item_id IN (${batch.map(() => "?").join(", ")})`, [shop, ...batch]);
        for (const [k, v] of read(rows)) out.set(k, v);
      }
      return out;
    },

    /** Which of these products carry this Vendor, from the app's catalog copy. */
    async withVendor(itemIds: string[], vendor: string): Promise<Set<string>> {
      if (!itemIds.length) return new Set();
      const unique = [...new Set(itemIds)];
      const rows = await sql.all<{ item_id: string }>(
        `SELECT item_id FROM catalog_item WHERE shop = ? AND vendor = ? AND item_id IN (${unique.map(() => "?").join(", ")})`,
        [shop, vendor, ...unique],
      );
      return new Set(rows.map((r) => r.item_id));
    },

    /** Sales of every product that carries this Vendor, from the app's catalog copy. */
    async forVendor(vendor: string): Promise<Map<string, DailySales>> {
      return read(
        await sql.all<Row>(
          `SELECT s.item_id, s.daily FROM item_sales s JOIN catalog_item c ON c.shop = s.shop AND c.item_id = s.item_id WHERE s.shop = ? AND c.vendor = ?`,
          [shop, vendor],
        ),
      );
    },
  };
}
