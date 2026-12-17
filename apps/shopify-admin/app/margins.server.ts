import { DAY, margins, nextDay, todayIn, zonedMidnight, type MarginLine } from "@zei-ops/core";
import { variantTitles, type AdminGraphql } from "@zei-ops/adapter-shopify";
import { ledgerFor, syncFor } from "./ledger.server";

/**
 * The Margins page's data (build step 5a): FIFO margins from the cost
 * ledger for a date range in the store's time zone, the damaged/stolen
 * catch-all, units with no cost, and the last nightly check. Reads only.
 */

async function shopTimeZone(graphql: AdminGraphql): Promise<string> {
  const r: any = await graphql(`#graphql
    query MarginsShop { shop { ianaTimezone } }`);
  return r.shop?.ianaTimezone || "UTC";
}

export interface MarginsData {
  timeZone: string;
  from: string;
  to: string;
  startedAt: string | null;
  lines: (MarginLine & { title: string })[];
  total: Omit<MarginLine, "itemId">;
  shownLines: number;
  losses: { itemId: string; title: string; units: number; value: string | null; reason: string }[];
  uncosted: { itemId: string; title: string; units: number }[];
  lastCheck: Awaited<ReturnType<ReturnType<typeof syncFor>["lastCheck"]>>;
}

/** The page shows the top lines by revenue; totals always cover every product. */
const MAX_LINES = 300;

export async function loadMargins(shop: string, graphql: AdminGraphql, range: { from?: string | null; to?: string | null }): Promise<MarginsData> {
  const timeZone = await shopTimeZone(graphql);
  const today = todayIn(timeZone);
  const to = range.to && DAY.test(range.to) ? range.to : today;
  const from = range.from && DAY.test(range.from) && range.from <= to ? range.from : nextDay(new Date(Date.parse(`${to}T00:00:00Z`) - 30 * 86400000).toISOString().slice(0, 10));
  const fromAt = zonedMidnight(from, timeZone);
  const toAt = zonedMidnight(nextDay(to), timeZone);

  const ledger = ledgerFor(shop);
  const sync = syncFor(shop);
  const [moves, losses, uncosted, state, lastCheck] = await Promise.all([
    ledger.salesMoves(fromAt, toAt),
    ledger.losses(fromAt, toAt),
    ledger.uncosted(),
    sync.get("orders"),
    sync.lastCheck(),
  ]);
  const m = margins(moves);
  const shown = m.lines.slice(0, MAX_LINES);
  const ids = [...new Set([...shown.map((l) => l.itemId), ...losses.map((l) => l.itemId), ...uncosted.map((u) => u.itemId)])];
  const titles = await variantTitles(graphql, ids);
  const title = (id: string) => titles.get(id) ?? `Variant ${id}`;
  return {
    timeZone,
    from,
    to,
    startedAt: state?.startedAt ?? null,
    lines: shown.map((l) => ({ ...l, title: title(l.itemId) })),
    total: m.total,
    shownLines: m.lines.length,
    losses: losses.map((l) => ({ ...l, title: title(l.itemId) })),
    uncosted: uncosted.sort((a, b) => b.units - a.units).slice(0, 100).map((u) => ({ ...u, title: title(u.itemId) })),
    lastCheck,
  };
}
