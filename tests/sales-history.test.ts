import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { sqliteSql } from "@zei-ops/ledger-postgres";
import type { Sql } from "@zei-ops/ledger-postgres";
import { catalogCopy, REQUEST_FORM_SCHEMA } from "../packages/request-form/src";
import { prismaSql } from "../apps/shopify-admin/app/prismaSql.server";
import { salesHistory } from "../apps/shopify-admin/app/salesHistory";

/** The sales copy, on the tables the real migrations make: SQLite always, Postgres when ZEI_OPS_TEST_PG_URL is set. */
const migration = (dir: string) =>
  readFileSync(`apps/shopify-admin/prisma/${dir}/20261227010000_item_sales/migration.sql`, "utf8")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

function suite(name: string, fresh: () => Promise<Sql>) {
  describe(`sales history on ${name}`, () => {
    const cover = (finishedAt: string) => ({ finishedAt, throughDay: "2026-12-25", firstDay: "2025-12-24", orders: 3 });

    it("replaces the copy, dropping products that no longer have sales, per store", async () => {
      const sql = await fresh();
      const a = salesHistory(sql, "a.example");
      const b = salesHistory(sql, "b.example");
      expect(await a.coverage()).toBeNull();
      await a.replace(new Map([["1", { "2026-12-01": 2 }], ["2", { "2026-12-02": 1 }]]), cover("t1"), "2026-12-25T00:00:00Z");
      await b.replace(new Map([["1", { "2026-12-01": 9 }]]), cover("t1"), "2026-12-25T00:00:00Z");
      await a.replace(new Map([["1", { "2026-12-03": 5 }]]), cover("t2"), "2026-12-26T00:00:00Z");
      expect(Object.fromEntries(await a.forItems(["1", "2", "3"]))).toEqual({ 1: { "2026-12-03": 5 } });
      expect(Object.fromEntries(await b.forItems(["1"]))).toEqual({ 1: { "2026-12-01": 9 } });
      expect(await a.coverage()).toEqual(cover("t2"));
    });

    it("writes and reads more than one batch", async () => {
      const a = salesHistory(await fresh(), "a.example");
      const items = new Map(Array.from({ length: 1201 }, (_, i) => [String(i), { "2026-12-01": i }]));
      await a.replace(items, cover("t"), "2026-12-25T00:00:00Z");
      expect((await a.forItems([...items.keys()])).size).toBe(1201);
    });

    it("finds a Vendor's products through the catalog copy", async () => {
      const sql = await fresh();
      const catalog = catalogCopy(sql, "a.example");
      await catalog.upsert([{ itemId: "1", productId: "1", title: "Gel", vendor: "Acme" }, { itemId: "2", productId: "2", title: "Wax", vendor: "Northside" }]);
      const a = salesHistory(sql, "a.example");
      await a.replace(new Map([["1", { d: 1 }], ["2", { d: 1 }]]), cover("t"), "2026-12-25T00:00:00Z");
      expect([...(await a.forVendor("Acme")).keys()]).toEqual(["1"]);
      expect([...(await a.withVendor(["1", "2", "3"], "Northside"))]).toEqual(["2"]);
      expect((await a.withVendor([], "Northside")).size).toBe(0);
    });
  });
}

suite("SQLite", async () => {
  const sql = sqliteSql();
  for (const s of [...REQUEST_FORM_SCHEMA, ...migration("migrations")]) await sql.run(s);
  return sql;
});

const url = process.env.ZEI_OPS_TEST_PG_URL;
if (url) {
  const clients: PrismaClient[] = [];
  let n = 0;
  afterAll(async () => {
    for (const c of clients) await c.$disconnect();
  });
  suite("Postgres", async () => {
    const schema = `sh${Date.now().toString(36)}_${++n}`;
    const admin = new PrismaClient({ datasourceUrl: url });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const client = new PrismaClient({ datasourceUrl: `${url}${url.includes("?") ? "&" : "?"}schema=${schema}` });
    clients.push(admin, client);
    for (const s of [...REQUEST_FORM_SCHEMA, ...migration("postgres/migrations")]) await client.$executeRawUnsafe(s);
    return prismaSql(client, true);
  });
}
