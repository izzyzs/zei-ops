/**
 * Units sold per product per day, read from the store's orders through a bulk
 * query (a year of orders is too many to page through). Read-only. Orders are
 * dated by `processedAt`, which imported orders carry as their real date.
 */

import { todayIn, type DailySales } from "@zei-ops/core";
import { bulkLines, startBulkQuery, type StreamFetcher } from "./bulk";
import type { AdminGraphql } from "./setup/runSetup";

const numericId = (gid: string) => gid.slice(gid.lastIndexOf("/") + 1);

/** Orders processed from this day on. `currentQuantity` leaves out refunded and removed units. */
export const salesQuery = (fromDay: string) => `{
  orders(query: "processed_at:>=${fromDay}") {
    edges { node {
      id processedAt cancelledAt test
      lineItems { edges { node { id currentQuantity variant { id } } } }
    } }
  }
}`;

export async function startSalesExport(graphql: AdminGraphql, fromDay: string): Promise<string> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDay)) throw new Error(`Bad day ${fromDay}`);
  return startBulkQuery(graphql, salesQuery(fromDay));
}

export interface SalesHistory {
  items: Map<string, DailySales>;
  orders: number;
  /** Every order in the file, also the ones that don't count, to check that the file is whole. */
  read: number;
  /** The day of the oldest order read, in the store's time zone. */
  firstDay: string | null;
}

/** Adds up an export's lines. A line item can come before its order in the file. */
export async function addUpSales(lines: AsyncIterable<string> | Iterable<string>, timeZone: string): Promise<SalesHistory> {
  /** Each order's day; null for an order that doesn't count (cancelled or a test). */
  const dayOf = new Map<string, string | null>();
  const items = new Map<string, DailySales>();
  const early: { order: string; itemId: string; units: number }[] = [];
  let orders = 0;
  let firstDay: string | null = null;
  const add = (day: string, itemId: string, units: number) => {
    const daily = items.get(itemId) ?? {};
    daily[day] = (daily[day] ?? 0) + units;
    items.set(itemId, daily);
  };
  for await (const line of lines) {
    const n = JSON.parse(line);
    if (n.__parentId) {
      if (!n.variant?.id || !(n.currentQuantity > 0)) continue;
      const row = { order: String(n.__parentId), itemId: numericId(n.variant.id), units: Number(n.currentQuantity) };
      const day = dayOf.get(row.order);
      if (day) add(day, row.itemId, row.units);
      else if (day === undefined) early.push(row);
      continue;
    }
    const counts = !n.cancelledAt && !n.test && n.processedAt;
    const day = counts ? todayIn(timeZone, new Date(n.processedAt)) : null;
    dayOf.set(String(n.id), day);
    if (!day) continue;
    orders++;
    if (!firstDay || day < firstDay) firstDay = day;
  }
  for (const row of early) {
    const day = dayOf.get(row.order);
    if (day) add(day, row.itemId, row.units);
  }
  return { items, orders, read: dayOf.size, firstDay };
}

export const readSalesExport = (url: string, timeZone: string, fetcher?: StreamFetcher): Promise<SalesHistory> => addUpSales(bulkLines(url, fetcher), timeZone);
