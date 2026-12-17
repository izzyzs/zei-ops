import {
  checkEvent,
  eventForEntry,
  recordEvent,
  syncCostPerItem,
  type CostWriter,
  type LedgerEntry,
  type LedgerStore,
  type ReceivingLot,
} from "@zei-ops/core";
import { sqlLedger, sqlSync, type Sql } from "@zei-ops/ledger-postgres";
import {
  orderEvents,
  ordersUpdatedSince,
  receivingLocation,
  shopifyCostWriter,
  stockLevels,
  type AdminGraphql,
} from "@zei-ops/adapter-shopify";
import prisma from "./db.server";
import { assertWritableStore, receivingConfig } from "./zei.server";

/**
 * The cost ledger in the app's database (build step 5a): the
 * pending-then-confirm entries of every Receive stock and Adjust stock change
 * (L2), the FIFO ledger they feed (packages/ledger-postgres), the sales pull,
 * the nightly check and Cost per item (L6). Plain SQL that SQLite (local) and
 * Postgres (hosted) both accept.
 */

type Raw = {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
};

/** `?` placeholders → `$1…` on Postgres; SQLite takes `?` as it is. */
const postgres = () => /^postgres(ql)?:/.test(process.env.DATABASE_URL ?? "");
const placeholders = (text: string) => {
  if (!postgres()) return text;
  let n = 0;
  return text.replace(/\?/g, () => `$${++n}`);
};

function sqlOn(db: Raw, inTransaction: boolean): Sql {
  const sql: Sql = {
    async all(text, params = []) {
      return (await db.$queryRawUnsafe(placeholders(text), ...params)) as never[];
    },
    async run(text, params = []) {
      return db.$executeRawUnsafe(placeholders(text), ...params);
    },
    async transaction(fn) {
      if (inTransaction) return fn(sql);
      return prisma.$transaction((tx: unknown) => fn(sqlOn(tx as unknown as Raw, true)), { timeout: 20_000 });
    },
  };
  return sql;
}

export const appSql = (): Sql => sqlOn(prisma as unknown as Raw, false);
export const ledgerFor = (shop: string) => sqlLedger(appSql(), shop);
export const syncFor = (shop: string) => sqlSync(appSql(), shop);

/**
 * Only one ledger job per shop runs at a time in this app (the pull and the
 * nightly check). The ledger itself is safe either way (each product's
 * ledger is versioned), but two pulls at once would only do the work twice.
 */
const running = new Map<string, Promise<unknown>>();
function once<T>(key: string, job: () => Promise<T>): Promise<T> {
  const current = running.get(key);
  if (current) return current as Promise<T>;
  const p = job().finally(() => running.delete(key));
  running.set(key, p);
  return p;
}

/** Cost per item writes go to allowlisted stores only (B2). */
function costWriter(shop: string, graphql: AdminGraphql): CostWriter {
  const inner = shopifyCostWriter(graphql);
  return {
    async setCost(itemId, cost) {
      assertWritableStore(shop);
      await inner.setCost(itemId, cost);
    },
  };
}

/**
 * The pending-then-confirm half of the ledger (L2). Every Receive stock (and
 * Adjust stock) change writes its entry here as pending, with the same key as
 * its Shopify change, before Shopify changes anything. Confirming applies it
 * to the FIFO ledger once (L3) and keeps Cost per item in step (L6).
 */
export function appLedger(shop: string, graphql?: AdminGraphql): LedgerStore {
  return {
    async writePending(entries: LedgerEntry[]) {
      for (const e of entries) {
        await prisma.$executeRaw`
          INSERT INTO "LedgerEntry" ("key", "shop", "itemId", "lotHandle", "delta", "reason", "status", "unitCost", "dateReceived", "enteredBy", "note", "changeFromQuantity")
          VALUES (${e.key}, ${shop}, ${e.itemId}, ${e.lotHandle}, ${e.delta}, ${e.reason}, 'pending', ${e.unitCost ?? null}, ${e.dateReceived ?? null}, ${e.enteredBy ?? null}, ${e.note ?? null}, ${e.changeFromQuantity ?? null})
          ON CONFLICT ("key") DO NOTHING`;
      }
    },
    async confirm(keys: string[]) {
      const ledger = ledgerFor(shop);
      for (const key of keys) {
        const found = await prisma.$queryRaw<LedgerEntry[]>`
          SELECT "key", "itemId", "lotHandle", "delta", "reason", "unitCost", "dateReceived" FROM "LedgerEntry" WHERE "key" = ${key} AND "shop" = ${shop}`;
        const entry = found[0];
        if (!entry) throw new Error(`No ledger entry ${key}`);
        await prisma.$executeRaw`
          UPDATE "LedgerEntry" SET "status" = 'confirmed', "updatedAt" = CURRENT_TIMESTAMP
          WHERE "key" = ${key} AND "shop" = ${shop} AND "status" = 'pending'`;
        // Applied every time it is confirmed; the ledger takes each key once (L3).
        const clean: LedgerEntry = {
          ...entry,
          delta: Number(entry.delta),
          unitCost: entry.unitCost ?? undefined,
          dateReceived: entry.dateReceived ?? undefined,
        };
        await recordEvent(ledger, eventForEntry(clean, new Date().toISOString()));
        if (graphql) await syncCostPerItem(ledger, costWriter(shop, graphql), entry.itemId);
      }
    },
    async cancel(keys: string[]) {
      for (const key of keys) {
        await prisma.$executeRaw`
          UPDATE "LedgerEntry" SET "status" = 'cancelled', "updatedAt" = CURRENT_TIMESTAMP
          WHERE "key" = ${key} AND "shop" = ${shop} AND "status" = 'pending'`;
      }
    },
  };
}

/**
 * After Close, a cost change or an edit to a closed invoice: any lot whose
 * unit cost now differs from its ledger balance is re-costed, with every
 * move that used it, and Cost per item follows (L6). Compares first, so
 * running it again changes nothing.
 */
export async function syncLotCosts(shop: string, graphql: AdminGraphql, lots: ReceivingLot[]): Promise<number> {
  const ledger = ledgerFor(shop);
  let changed = 0;
  for (const lot of lots) {
    if (!lot.unitCostPaid) continue;
    const balance = (await ledger.load(lot.itemId))?.lots.find((l) => l.lotHandle === lot.handle);
    if (!balance || balance.unitCost === lot.unitCostPaid.amount) continue;
    await recordEvent(ledger, {
      kind: "recost",
      key: `recost-${lot.handle}-${Date.now()}`,
      itemId: lot.itemId,
      lotHandle: lot.handle,
      unitCost: lot.unitCostPaid.amount,
      at: new Date().toISOString(),
    });
    await syncCostPerItem(ledger, costWriter(shop, graphql), lot.itemId);
    changed++;
  }
  return changed;
}

// ---------------------------------------------------------------- sales pull and nightly check

export interface PullReport {
  orders: number;
  applied: number;
  bookmark: string | null;
}

/**
 * The bookmark pull: every order updated since the bookmark, its sales and
 * refunds applied once each (L3), then the bookmark moved forward. The first
 * run starts the ledger's sales at that moment: nothing from before is
 * imported. Webhooks only make it run sooner.
 */
export function pullSales(shop: string, graphql: AdminGraphql): Promise<PullReport> {
  return once(`pull:${shop}`, async () => {
    const ledger = ledgerFor(shop);
    const sync = syncFor(shop);
    const state = await sync.start("orders", new Date().toISOString());
    const location = await receivingLocation(graphql, receivingConfig.location());
    const writer = costWriter(shop, graphql);
    let bookmark = state.bookmark ?? state.startedAt;
    let orders = 0;
    let applied = 0;
    for (let after: string | null = null; ; ) {
      const page = await ordersUpdatedSince(graphql, bookmark, after);
      const touched = new Set<string>();
      for (const order of page.orders) {
        orders++;
        for (const event of orderEvents(order, { startedAt: state.startedAt, locationId: location.id })) {
          const r = await recordEvent(ledger, event);
          if (r.applied) {
            applied++;
            touched.add(event.itemId);
          }
        }
      }
      for (const itemId of touched) await syncCostPerItem(ledger, writer, itemId);
      const last = page.orders.at(-1)?.updatedAt;
      if (!page.next) {
        // Overlapping re-reads are harmless (L3), so the bookmark stays at the last order fully read.
        if (last && last > bookmark) await sync.setBookmark("orders", last);
        return { orders, applied, bookmark: last ?? bookmark };
      }
      after = page.next;
      if (last && last > bookmark) {
        await sync.setBookmark("orders", last);
      }
    }
  });
}

export interface CheckReport {
  runId: string;
  products: number;
  mismatches: number;
  unitsBooked: number;
}

/**
 * The nightly check (L1): the pull first, so a missed sale is never taken
 * for a loss, then every product the ledger knows compared with Shopify's
 * on-hand count at the receiving location; each difference is booked as
 * unexplained. Until go-live's opening step, products the ledger has never
 * seen are left out.
 */
export function nightlyCheck(shop: string, graphql: AdminGraphql): Promise<CheckReport> {
  return once(`check:${shop}`, async () => {
    const at = new Date().toISOString();
    const runId = `check-${at}`;
    const sync = syncFor(shop);
    await sync.startCheck(runId, at);
    let products = 0;
    let mismatches = 0;
    let unitsBooked = 0;
    try {
      await pullSales(shop, graphql);
      const ledger = ledgerFor(shop);
      const location = await receivingLocation(graphql, receivingConfig.location());
      const writer = costWriter(shop, graphql);
      const items = await ledger.knownItems();
      for (let i = 0; i < items.length; i += 100) {
        const batch = items.slice(i, i + 100);
        const stock = await stockLevels(graphql, location.id, batch);
        for (const itemId of batch) {
          const level = stock.get(itemId);
          if (!level || level.onHand === null) continue;
          products++;
          const l = await ledger.load(itemId);
          if (!l) continue;
          const event = checkEvent(l, level.onHand, `${runId}-${itemId}`, at);
          if (!event) continue;
          mismatches++;
          unitsBooked += Math.abs(event.quantity);
          await recordEvent(ledger, event);
          await syncCostPerItem(ledger, writer, itemId);
        }
      }
      await sync.finishCheck(runId, { at: new Date().toISOString(), products, mismatches, unitsBooked });
      return { runId, products, mismatches, unitsBooked };
    } catch (e) {
      await sync.finishCheck(runId, { at: new Date().toISOString(), products, mismatches, unitsBooked, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  });
}

// ---------------------------------------------------------------- receiving's lookups (R5)

/**
 * Handles of every count with a ledger entry on this lot. Every count that
 * changed stock has one, written before the change, so a lot can always be
 * summed from all of them even while Shopify's search catches up (R5).
 */
export async function ledgerCountHandles(shop: string, lotHandle: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ key: string }[]>`
    SELECT "key" FROM "LedgerEntry" WHERE "shop" = ${shop} AND "lotHandle" = ${lotHandle} AND "key" LIKE 'rc-%'`;
  return rows.map((r: { key: string }) => r.key);
}

/** The same, for every lot whose handle starts with this prefix (all of a receipt's lots). */
export async function ledgerCountHandlesByPrefix(shop: string, lotHandlePrefix: string): Promise<string[]> {
  const pattern = `${lotHandlePrefix.replace(/[\\%_]/g, "\\$&")}%`;
  const rows = await prisma.$queryRaw<{ key: string }[]>`
    SELECT "key" FROM "LedgerEntry" WHERE "shop" = ${shop} AND "lotHandle" LIKE ${pattern} ESCAPE '\\' AND "key" LIKE 'rc-%'`;
  return rows.map((r: { key: string }) => r.key);
}

/** Handles of every lot with a ledger entry whose handle starts with this prefix (all of a receipt's lots, R5). */
export async function ledgerLotHandlesByPrefix(shop: string, lotHandlePrefix: string): Promise<string[]> {
  const pattern = `${lotHandlePrefix.replace(/[\\%_]/g, "\\$&")}%`;
  const rows = await prisma.$queryRaw<{ lotHandle: string }[]>`
    SELECT DISTINCT "lotHandle" FROM "LedgerEntry" WHERE "shop" = ${shop} AND "lotHandle" LIKE ${pattern} ESCAPE '\\'`;
  return rows.map((r: { lotHandle: string }) => r.lotHandle);
}

// ---------------------------------------------------------------- Adjust stock (5a part 3)

export interface AdjustRow {
  key: string;
  itemId: string;
  delta: number;
  reason: string;
  status: "pending" | "confirmed" | "cancelled";
  enteredBy: string | null;
  note: string | null;
  changeFromQuantity: number | null;
  createdAt: string;
}

const toRow = (r: Record<string, unknown>): AdjustRow => ({
  key: String(r.key),
  itemId: String(r.itemId),
  delta: Number(r.delta),
  reason: String(r.reason),
  status: r.status as AdjustRow["status"],
  enteredBy: (r.enteredBy as string | null) ?? null,
  note: (r.note as string | null) ?? null,
  changeFromQuantity: r.changeFromQuantity === null || r.changeFromQuantity === undefined ? null : Number(r.changeFromQuantity),
  createdAt: new Date(r.createdAt as string | Date).toISOString(),
});

/** The latest Adjust stock changes (confirmed, pending or refused), newest first. */
export async function recentAdjustments(shop: string, limit = 30): Promise<AdjustRow[]> {
  const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT "key", "itemId", "delta", "reason", "status", "enteredBy", "note", "changeFromQuantity", "createdAt"
    FROM "LedgerEntry" WHERE "shop" = ${shop} AND "key" LIKE 'adj-%'
    ORDER BY "createdAt" DESC LIMIT ${limit}`;
  return rows.map(toRow);
}

/** One Adjust stock entry, for Retry. */
export async function adjustment(shop: string, key: string): Promise<AdjustRow | null> {
  const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT "key", "itemId", "delta", "reason", "status", "enteredBy", "note", "changeFromQuantity", "createdAt"
    FROM "LedgerEntry" WHERE "shop" = ${shop} AND "key" = ${key}`;
  return rows[0] ? toRow(rows[0]) : null;
}
