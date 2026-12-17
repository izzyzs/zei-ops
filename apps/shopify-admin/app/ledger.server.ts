import type { LedgerEntry, LedgerStore } from "@zei-ops/core";
import prisma from "./db.server";

/**
 * The pending-then-confirm half of the cost ledger (L2), in the app's
 * database. Every Receive stock change writes its entry here as pending,
 * with the same key as its Shopify change, before Shopify changes anything,
 * and confirms it after. Writing a key twice keeps the first entry.
 *
 * Lot balances, sales, re-costing and the nightly check come with the
 * ledger build (build step 5a), which takes this table over. Plain SQL that
 * SQLite and Postgres both accept, so it runs on either.
 */
export function appLedger(shop: string): LedgerStore {
  return {
    async writePending(entries: LedgerEntry[]) {
      for (const e of entries) {
        await prisma.$executeRaw`
          INSERT INTO "LedgerEntry" ("key", "shop", "itemId", "lotHandle", "delta", "reason", "status")
          VALUES (${e.key}, ${shop}, ${e.itemId}, ${e.lotHandle}, ${e.delta}, ${e.reason}, 'pending')
          ON CONFLICT ("key") DO NOTHING`;
      }
    },
    async confirm(keys: string[]) {
      for (const key of keys) {
        const found = await prisma.$queryRaw<{ status: string }[]>`
          SELECT "status" FROM "LedgerEntry" WHERE "key" = ${key} AND "shop" = ${shop}`;
        if (!found.length) throw new Error(`No ledger entry ${key}`);
        await prisma.$executeRaw`
          UPDATE "LedgerEntry" SET "status" = 'confirmed', "updatedAt" = CURRENT_TIMESTAMP
          WHERE "key" = ${key} AND "shop" = ${shop} AND "status" = 'pending'`;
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
