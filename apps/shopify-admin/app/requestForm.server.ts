import {
  catalogExportState,
  productIdFromDeleteWebhook,
  readCatalogExport,
  startCatalogExport,
  variantsFromProductWebhook,
  type AdminGraphql,
} from "@zei-ops/adapter-shopify";
import { catalogCopy, cookieKey, formLink, formLinks, staffList } from "@zei-ops/request-form";
import { appSql } from "./ledger.server";

/**
 * The request form's side of the app's database (build step 4a): its link
 * (QR code), the staff list, and the catalog search copy, kept current by
 * products webhooks and a full refresh each night.
 */

export const linkFor = (shop: string) => formLink(appSql(), shop);
export const links = () => formLinks(appSql());
export const staffFor = (shop: string) => staffList(appSql(), shop);
export const catalogFor = (shop: string) => catalogCopy(appSql(), shop);

/** The key phone cookies are signed with, derived from the app's API secret. */
export const phoneCookieKey = () => cookieKey(process.env.SHOPIFY_API_SECRET ?? "");

/** The form's address for a secret, on this deployment. */
export function formUrl(secret: string): string {
  const base = (process.env.SHOPIFY_APP_URL ?? "").replace(/\/+$/, "");
  return `${base}/r/${secret}`;
}

/** A products webhook: the product's variants as they are now, or its removal. */
export async function applyProductWebhook(shop: string, topic: string, body: unknown): Promise<void> {
  const catalog = catalogFor(shop);
  if (/delete/i.test(topic)) {
    await catalog.removeProduct(productIdFromDeleteWebhook(body));
    return;
  }
  const { productId, variants } = variantsFromProductWebhook(body);
  await catalog.replaceProduct(productId, variants);
}

const refreshing = new Map<string, Promise<{ variants: number; removed: number }>>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The full refresh: a bulk export of every variant, read into the copy, then
 * rows the export didn't include are removed. One at a time per shop.
 */
export function refreshCatalog(shop: string, graphql: AdminGraphql, maxWaitMs = 30 * 60_000): Promise<{ variants: number; removed: number }> {
  const running = refreshing.get(shop);
  if (running) return running;
  const run = (async () => {
    const startedAt = new Date().toISOString();
    const id = await startCatalogExport(graphql);
    let url: string | null = null;
    for (let waited = 0, step = 2000; ; waited += step, step = Math.min(step * 2, 30_000)) {
      const state = await catalogExportState(graphql, id);
      if (state.done) {
        url = state.url;
        break;
      }
      if (waited > maxWaitMs) throw new Error("The catalog export took too long; the next run tries again.");
      await sleep(step);
    }
    const catalog = catalogFor(shop);
    let variants = 0;
    if (url) {
      for await (const batch of readCatalogExport(url)) {
        await catalog.upsert(batch);
        variants += batch.length;
      }
    }
    // An empty export from a store that had products is more likely a fault than an empty store; keep the copy.
    const removed = variants > 0 || (await catalog.size()) === 0 ? await catalog.removeNotRefreshedSince(startedAt) : 0;
    return { variants, removed };
  })().finally(() => refreshing.delete(shop));
  refreshing.set(shop, run);
  return run;
}

export const catalogRefreshRunning = (shop: string) => refreshing.has(shop);
