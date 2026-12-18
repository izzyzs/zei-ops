import { describe, expect, it } from "vitest";
import { catalogCopy, type CatalogRow } from "./catalog";
import { requestFormSql } from "./testing";

const SHOP = "acme.myshopify.com";
const rows: CatalogRow[] = [
  { itemId: "1001", productId: "501", title: "Acme Rice Water Shampoo", variantTitle: "12 oz", vendor: "Northside Distributors", barcode: "0123456789012", sku: "0123456789012" },
  { itemId: "1002", productId: "502", title: "Acme Edge Control 100% Hold", vendor: "Acme Wholesale", barcode: "0999", sku: "0999" },
  { itemId: "1003", productId: "503", title: "Crème Curl Défini", barcode: "555" },
];

describe("catalog search copy", () => {
  it("finds by any words of the name, brand or variant, in any order", async () => {
    const sql = await requestFormSql();
    const cat = catalogCopy(sql, SHOP);
    await cat.upsert(rows);
    expect((await cat.search("shampoo rice")).map((m) => m.itemId)).toEqual(["1001"]);
    expect((await cat.search("northside")).map((m) => m.itemId)).toEqual(["1001"]);
    expect((await cat.search("creme curl")).map((m) => m.itemId)).toEqual(["1003"]);
    expect(await cat.search("conditioner")).toEqual([]);
    expect(await cat.search("   ")).toEqual([]);
  });

  it("treats % and _ as plain characters", async () => {
    const sql = await requestFormSql();
    const cat = catalogCopy(sql, SHOP);
    await cat.upsert(rows);
    expect(await cat.search("%")).toEqual([]);
    expect((await cat.search("100%")).map((m) => m.itemId)).toEqual(["1002"]);
  });

  it("a scanned code matches the barcode or SKU exactly, and comes first in search", async () => {
    const sql = await requestFormSql();
    const cat = catalogCopy(sql, SHOP);
    await cat.upsert(rows);
    expect((await cat.byCode("0999")).map((m) => m.itemId)).toEqual(["1002"]);
    expect(await cat.byCode("099")).toEqual([]);
    expect((await cat.search("555"))[0]!.itemId).toBe("1003");
  });

  it("a webhook replaces one product's variants; a delete removes it", async () => {
    const sql = await requestFormSql();
    const cat = catalogCopy(sql, SHOP);
    await cat.upsert(rows);
    await cat.replaceProduct("501", [{ ...rows[0]!, itemId: "1004", title: "Acme Rice Water Shampoo", variantTitle: "16 oz" }]);
    expect((await cat.search("rice water")).map((m) => [m.itemId, m.variantTitle])).toEqual([["1004", "16 oz"]]);
    await cat.removeProduct("502");
    expect(await cat.size()).toBe(2);
  });

  it("a full refresh removes rows it didn't see", async () => {
    const sql = await requestFormSql();
    const cat = catalogCopy(sql, SHOP);
    await cat.upsert(rows, "2026-12-17T00:00:00.000Z");
    const start = "2026-12-18T03:00:00.000Z";
    await cat.upsert([rows[0]!, rows[2]!], "2026-12-18T03:00:01.000Z");
    expect(await cat.removeNotRefreshedSince(start)).toBe(1);
    expect(await cat.byCode("0999")).toEqual([]);
  });

  it("keeps shops apart and returns no costs, prices or stock", async () => {
    const sql = await requestFormSql();
    await catalogCopy(sql, SHOP).upsert(rows);
    expect(await catalogCopy(sql, "other.myshopify.com").search("acme")).toEqual([]);
    const m = (await catalogCopy(sql, SHOP).search("edge"))[0]!;
    expect(Object.keys(m).sort()).toEqual(["barcode", "itemId", "title", "vendor"]);
  });
});
