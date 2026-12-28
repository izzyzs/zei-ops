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
  /** The numbers came from a file (see `loadFile`), not from this store's orders. A refresh leaves them alone. */
  fromFile?: true;
}

/** Past sales from outside the store, by each product's barcode or SKU. */
export interface SalesFile {
  firstDay: string;
  throughDay: string;
  sales: Record<string, DailySales>;
}

const isDay = (d: unknown): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);

/** Refuses a file that isn't whole numbers of units on real days inside its own range. */
export function checkSalesFile(body: Record<string, unknown>): SalesFile {
  const { firstDay, throughDay, sales } = body;
  if (!isDay(firstDay) || !isDay(throughDay) || firstDay > throughDay) throw new Error("The file needs a firstDay and a throughDay.");
  if (!sales || typeof sales !== "object" || Array.isArray(sales)) throw new Error("The file has no sales.");
  for (const [code, daily] of Object.entries(sales as Record<string, unknown>)) {
    if (!daily || typeof daily !== "object" || Array.isArray(daily)) throw new Error(`Bad sales for ${code}.`);
    for (const [day, units] of Object.entries(daily)) if (!isDay(day) || day < firstDay || day > throughDay || !Number.isSafeInteger(units)) throw new Error(`Bad sales for ${code} on ${day}.`);
  }
  return { firstDay, throughDay, sales: sales as SalesFile["sales"] };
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
        `INSERT INTO sales_refresh (shop, finished_at, through_day, first_day, orders, from_file) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (shop) DO UPDATE SET finished_at = excluded.finished_at, through_day = excluded.through_day, first_day = excluded.first_day, orders = excluded.orders, from_file = excluded.from_file`,
        [shop, coverage.finishedAt, coverage.throughDay, coverage.firstDay, coverage.orders, coverage.fromFile ? 1 : 0],
      );
    },

    /**
     * Replaces the copy with sales from a file, matched to the catalog copy by
     * barcode or SKU. A code that fits no product, or several, is left out and
     * counted. Loading again after products were added picks those up.
     */
    async loadFile(file: SalesFile, now = new Date()): Promise<{ codes: number; products: number; notFound: number; unclear: number }> {
      const codes = Object.keys(file.sales).filter((c) => c.trim());
      const found = new Map<string, Set<string>>();
      const wanted = new Set(codes.map((c) => c.trim()));
      for (let i = 0; i < codes.length; i += 400) {
        const batch = codes.slice(i, i + 400).map((c) => c.trim());
        const marks = batch.map(() => "?").join(", ");
        const rows = await sql.all<{ item_id: string; barcode: string | null; sku: string | null }>(
          `SELECT item_id, barcode, sku FROM catalog_item WHERE shop = ? AND (barcode IN (${marks}) OR sku IN (${marks}))`,
          [shop, ...batch, ...batch],
        );
        for (const r of rows) for (const c of [r.barcode, r.sku]) if (c && wanted.has(c)) found.set(c, (found.get(c) ?? new Set()).add(r.item_id));
      }
      const items = new Map<string, DailySales>();
      let notFound = 0;
      let unclear = 0;
      for (const code of codes) {
        const ids = [...(found.get(code.trim()) ?? [])];
        if (ids.length !== 1) {
          if (ids.length) unclear++;
          else notFound++;
          continue;
        }
        const daily = items.get(ids[0]!) ?? {};
        for (const [day, units] of Object.entries(file.sales[code]!)) daily[day] = (daily[day] ?? 0) + units;
        items.set(ids[0]!, daily);
      }
      if (!items.size) throw new Error("None of the file's products are in the app's catalog copy, so nothing was changed.");
      await this.replace(items, { finishedAt: now.toISOString(), throughDay: file.throughDay, firstDay: file.firstDay, orders: 0, fromFile: true }, now.toISOString());
      return { codes: codes.length, products: items.size, notFound, unclear };
    },

    /** Lets the next refresh read the store's own orders again. */
    async forgetFile(): Promise<void> {
      await sql.run(`UPDATE sales_refresh SET from_file = 0 WHERE shop = ?`, [shop]);
    },

    /** Null when sales were never read. */
    async coverage(): Promise<SalesCoverage | null> {
      const [r] = await sql.all<{ finished_at: string; through_day: string; first_day: string | null; orders: number; from_file: number }>(
        `SELECT finished_at, through_day, first_day, orders, from_file FROM sales_refresh WHERE shop = ?`,
        [shop],
      );
      return r ? { finishedAt: r.finished_at, throughDay: r.through_day, firstDay: r.first_day, orders: Number(r.orders), ...(Number(r.from_file) ? { fromFile: true as const } : {}) } : null;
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
