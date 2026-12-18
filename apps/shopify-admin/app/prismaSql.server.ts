import type { Sql } from "@zei-ops/ledger-postgres";

/**
 * The ledger's `Sql` on a Prisma client: SQLite locally, Postgres when hosted.
 * Kept free of the app's other modules so the Postgres test in `tests/` runs
 * the same code the app does.
 */

type Raw = {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
};

type Client = Raw & {
  $transaction<T>(fn: (tx: never) => Promise<T>, options?: { timeout?: number }): Promise<T>;
};

/** `?` placeholders → `$1…` on Postgres; SQLite takes `?` as it is. */
function placeholders(text: string, postgres: boolean): string {
  if (!postgres) return text;
  let n = 0;
  return text.replace(/\?/g, () => `$${++n}`);
}

/**
 * Postgres returns SUM and COUNT as bigint, which Prisma hands back as
 * BigInt; the ledger works in plain numbers (unit counts are far below 2^53).
 */
function plainNumbers<T>(rows: T[]): T[] {
  for (const row of rows as Record<string, unknown>[]) {
    for (const [k, v] of Object.entries(row)) if (typeof v === "bigint") row[k] = Number(v);
  }
  return rows;
}

export function prismaSql(client: unknown, postgres: boolean): Sql {
  const root = client as Client;
  const on = (db: Raw, inTransaction: boolean): Sql => {
    const sql: Sql = {
      async all(text, params = []) {
        return plainNumbers((await db.$queryRawUnsafe(placeholders(text, postgres), ...params)) as never[]);
      },
      async run(text, params = []) {
        return db.$executeRawUnsafe(placeholders(text, postgres), ...params);
      },
      async transaction(fn) {
        if (inTransaction) return fn(sql);
        return root.$transaction((tx: never) => fn(on(tx as unknown as Raw, true)), { timeout: 20_000 });
      },
    };
    return sql;
  };
  return on(root, false);
}
