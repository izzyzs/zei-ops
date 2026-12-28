import { todayIn } from "@zei-ops/core";
import { bulkJob, bulkDone, bulkFailed, readSalesExport, startSalesExport, type AdminGraphql } from "@zei-ops/adapter-shopify";
import { appSql } from "./ledger.server";
import { salesHistory, type SalesFile } from "./salesHistory";

/** Build order's year of sales: read from the store's orders every night, or when someone asks. Read-only on Shopify. */

export const salesFor = (shop: string) => salesHistory(appSql(), shop);

/** `kept`: the numbers came from a file, so nothing was read. */
export type SalesRead = { orders: number; items: number; kept?: true };

const DAY_MS = 86_400_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refreshing = new Map<string, Promise<SalesRead>>();

export const salesRefreshRunning = (shop: string) => refreshing.has(shop);

/**
 * Reads the last 12 months of orders again and replaces the copy. Without the
 * `read_all_orders` scope Shopify returns only the last 60 days; the copy keeps
 * the first day it covers, so the screen can say so. One at a time per shop.
 * Sales loaded from a file are kept: this store's orders aren't read then.
 */
export function refreshSales(shop: string, graphql: AdminGraphql, maxWaitMs = 30 * 60_000): Promise<SalesRead> {
  const running = refreshing.get(shop);
  if (running) return running;
  const run = (async (): Promise<SalesRead> => {
    if ((await salesFor(shop).coverage())?.fromFile) return { orders: 0, items: 0, kept: true };
    const started = new Date();
    const timeZone = (await graphql(`#graphql
      query StoreTimeZone { shop { ianaTimezone } }`)).shop?.ianaTimezone || "UTC";
    const today = todayIn(timeZone, started);
    const back = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
    // Two days more than the year used, so no time zone cuts into the first one.
    const id = await startSalesExport(graphql, back(368));
    let url: string | null = null;
    let expected: number | null = null;
    for (let waited = 0, step = 2000; ; waited += step, step = Math.min(step * 2, 30_000)) {
      const job = await bulkJob(graphql, id);
      if (bulkDone(job.status)) {
        url = job.url;
        expected = job.rootObjectCount;
        break;
      }
      if (bulkFailed(job.status)) throw new Error(`Reading sales ${job.status.toLowerCase()}${job.errorCode ? ` (${job.errorCode})` : ""}`);
      if (waited > maxWaitMs) throw new Error("Reading sales took too long; the next run tries again.");
      await sleep(step);
    }
    const sales = url ? await readSalesExport(url, timeZone) : { items: new Map(), orders: 0, read: 0, firstDay: null };
    if (sales.read !== expected) throw new Error(`The sales file is incomplete: ${sales.read} of ${expected ?? "an unknown number of"} orders. The last sales numbers were kept.`);
    const copy = salesFor(shop);
    // No orders from a store that had some is more likely a fault than a year without a sale; keep the copy.
    if (!sales.orders && ((await copy.coverage())?.orders ?? 0) > 0) throw new Error("Shopify returned no orders, so the last sales numbers were kept.");
    await copy.replace(sales.items, { finishedAt: new Date().toISOString(), throughDay: back(1), firstDay: sales.firstDay, orders: sales.orders }, started.toISOString());
    return { orders: sales.orders, items: sales.items.size };
  })().finally(() => refreshing.delete(shop));
  refreshing.set(shop, run);
  return run;
}

/** Loads sales from a file. It holds the shop's place like a refresh does, so neither can overwrite the other half way. */
export async function loadSalesFile(shop: string, file: SalesFile) {
  if (refreshing.has(shop)) throw new Error("Sales are being read right now. Try again in a few minutes.");
  const load = salesFor(shop).loadFile(file);
  refreshing.set(shop, load.then((r): SalesRead => ({ orders: 0, items: r.products, kept: true })).finally(() => refreshing.delete(shop)));
  refreshing.get(shop)!.catch(() => {});
  return load;
}
