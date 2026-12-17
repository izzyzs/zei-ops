/**
 * Sql on Node's built-in SQLite, for tests and local runs without Postgres.
 * Node prints an "experimental" warning the first time it is loaded.
 */

import { createRequire } from "node:module";
import { LEDGER_SCHEMA } from "./schema";
import type { Sql } from "./sqlLedger";

type Db = {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[]; run(...params: unknown[]): { changes: number | bigint } };
};

/** An in-memory (or file) SQLite database with the ledger tables created. */
export function sqliteSql(path = ":memory:"): Sql {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => Db };
  const db = new DatabaseSync(path);
  for (const statement of LEDGER_SCHEMA) db.exec(statement);
  let depth = 0;
  const sql: Sql = {
    async all(text, params = []) {
      return db.prepare(text).all(...params) as never[];
    },
    async run(text, params = []) {
      return Number(db.prepare(text).run(...params).changes);
    },
    async transaction(fn) {
      // One connection: nested calls join the outer transaction.
      if (depth > 0) return fn(sql);
      depth++;
      db.exec("BEGIN");
      try {
        const out = await fn(sql);
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
  };
  return sql;
}
