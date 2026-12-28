import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { sqliteSql } from "@zei-ops/ledger-postgres";
import type { Sql } from "@zei-ops/ledger-postgres";
import { catalogCopy, REQUEST_FORM_SCHEMA } from "../packages/request-form/src";
import { prismaSql } from "../apps/shopify-admin/app/prismaSql.server";
import { checkSalesFile, salesHistory } from "../apps/shopify-admin/app/salesHistory";

/** The sales copy, on the tables the real migrations make: SQLite always, Postgres when ZEI_OPS_TEST_PG_URL is set. */
const migration = (dir: string) =>
  ["20261227010000_item_sales", "20261228190000_sales_from_file"]
    .map((m) => readFileSync(`apps/shopify-admin/prisma/${dir}/${m}/migration.sql`, "utf8"))
    .join("\n")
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

    it("loads sales from a file by barcode or SKU, leaving out codes that fit no product or several", async () => {
      const sql = await fresh();
      const catalog = catalogCopy(sql, "a.example");
      await catalog.upsert([
        { itemId: "1", productId: "1", title: "Gel", barcode: "0111", sku: "G-1" },
        { itemId: "2", productId: "2", title: "Wax", sku: "222" },
        { itemId: "3", productId: "3", title: "Comb", sku: "333" },
        { itemId: "4", productId: "4", title: "Comb, copy", barcode: "333" },
      ]);
      await catalogCopy(sql, "b.example").upsert([{ itemId: "9", productId: "9", title: "Other store", sku: "999" }]);
      const a = salesHistory(sql, "a.example");
      await a.replace(new Map([["8", { "2026-12-01": 7 }]]), cover("t1"), "2026-12-25T00:00:00Z");
      const file = checkSalesFile({ firstDay: "2025-11-01", throughDay: "2026-12-25", sales: { "0111": { "2026-12-01": 2 }, "G-1": { "2026-12-01": 1, "2026-12-02": 4 }, "222": { "2026-12-03": 5 }, "333": { "2026-12-03": 1 }, "999": { "2026-12-03": 1 } } });
      expect(await a.loadFile(file, new Date("2026-12-28T00:00:00Z"))).toEqual({ codes: 5, products: 2, notFound: 1, unclear: 1 });
      expect(Object.fromEntries(await a.forItems(["1", "2", "3", "4", "8"]))).toEqual({ 1: { "2026-12-01": 3, "2026-12-02": 4 }, 2: { "2026-12-03": 5 } });
      expect(await a.coverage()).toEqual({ finishedAt: "2026-12-28T00:00:00.000Z", throughDay: "2026-12-25", firstDay: "2025-11-01", orders: 0, fromFile: true });
      await expect(a.loadFile({ ...file, sales: { "999": { "2026-12-03": 1 } } })).rejects.toThrow(/nothing was changed/);
      expect((await a.forItems(["1"])).size).toBe(1);
      await a.forgetFile();
      expect((await a.coverage())!.fromFile).toBeUndefined();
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

describe("checkSalesFile", () => {
  const ok = { firstDay: "2026-12-01", throughDay: "2026-12-25", sales: { a: { "2026-12-01": 1 } } };
  it("takes whole units on days in its range, and refuses anything else", () => {
    expect(checkSalesFile(ok)).toEqual(ok);
    for (const bad of [{ throughDay: "2026-11-01" }, { firstDay: "2026-02-31" }, { sales: null }, { sales: { a: { "2026-12-26": 1 } } }, { sales: { a: { "2026-12-01": 1.5 } } }, { sales: { a: 3 } }]) expect(() => checkSalesFile({ ...ok, ...bad })).toThrow();
  });
});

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
