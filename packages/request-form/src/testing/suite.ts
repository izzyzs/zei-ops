import { describe, expect, it } from "vitest";
import type { Sql } from "@zei-ops/ledger-postgres";
import { catalogCopy, type CatalogRow } from "../catalog";
import { formLink, formLinks, LOCK_MINUTES, MAX_TRIES, SignInRefused, staffList } from "../signIn";

/**
 * The request form's database tests, run on SQLite (packages tests) and on
 * Postgres (tests/request-form-on-postgres.test.ts), so the plain SQL is
 * proven on both. `fresh` returns an empty database with the tables made.
 */
export function requestFormSuite(name: string, fresh: () => Promise<Sql>) {
  const requestFormSql = fresh;
  const SHOP = "acme.myshopify.com";
  describe(`request form database (${name})`, () => {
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

    describe("the form link", () => {
      it("finds the shop by the secret, and shows the current one again for reprinting", async () => {
        const sql = await requestFormSql();
        const { secret, version } = await formLink(sql, SHOP).renew();
        expect(version).toBe(1);
        expect(await formLinks(sql).find(secret)).toEqual({ shop: SHOP, version: 1 });
        expect((await formLink(sql, SHOP).current())!.secret).toBe(secret);
        expect(secret.length).toBeGreaterThanOrEqual(32);
      });

      it("a new QR code stops the old one working", async () => {
        const sql = await requestFormSql();
        const old = await formLink(sql, SHOP).renew();
        const next = await formLink(sql, SHOP).renew();
        expect(next.version).toBe(2);
        expect(await formLinks(sql).find(old.secret)).toBeNull();
        expect(await formLinks(sql).find(next.secret)).toEqual({ shop: SHOP, version: 2 });
      });

      it("refuses made-up secrets", async () => {
        const sql = await requestFormSql();
        await formLink(sql, SHOP).renew();
        expect(await formLinks(sql).find("x".repeat(32))).toBeNull();
        expect(await formLinks(sql).find("../etc")).toBeNull();
      });
    });

    describe("the staff list", () => {
      it("offers only active names and checks their PIN", async () => {
        const sql = await requestFormSql();
        const staff = staffList(sql, SHOP);
        const dana = await staff.add("  Dana  ", "4821");
        const lee = await staff.add("Lee", "1111");
        await staff.setActive(lee.staffId, false);
        expect((await staff.active()).map((s) => s.name)).toEqual(["Dana"]);
        expect((await staff.checkPin(dana.staffId, "4821")).name).toBe("Dana");
        await expect(staff.checkPin(lee.staffId, "1111")).rejects.toThrow(SignInRefused);
      });

      it("refuses a second active person with the same name", async () => {
        const sql = await requestFormSql();
        const staff = staffList(sql, SHOP);
        await staff.add("Dana", "4821");
        await expect(staff.add("dana", "1234")).rejects.toThrow(SignInRefused);
      });

      it(`locks a name for ${LOCK_MINUTES} minutes after ${MAX_TRIES} wrong PINs, even against the right PIN`, async () => {
        const sql = await requestFormSql();
        const staff = staffList(sql, SHOP);
        const dana = await staff.add("Dana", "4821");
        const t0 = new Date("2026-12-18T15:00:00Z");
        for (let i = 0; i < MAX_TRIES; i++) await expect(staff.checkPin(dana.staffId, "0000", t0)).rejects.toThrow(SignInRefused);
        await expect(staff.checkPin(dana.staffId, "4821", new Date(t0.getTime() + 60_000))).rejects.toThrow(/Too many/);
        const later = new Date(t0.getTime() + (LOCK_MINUTES + 1) * 60_000);
        expect((await staff.checkPin(dana.staffId, "4821", later)).name).toBe("Dana");
      });

      it("wrong PINs sent at the same moment still lock the name after the limit", async () => {
        const sql = await requestFormSql();
        const staff = staffList(sql, SHOP);
        const dana = await staff.add("Dana", "4821");
        const t0 = new Date("2026-12-18T15:00:00Z");
        const guesses = Array.from({ length: 20 }, (_, i) => String(1000 + i));
        const results = await Promise.allSettled(guesses.map((pin) => staff.checkPin(dana.staffId, pin, t0)));
        expect(results.every((r) => r.status === "rejected")).toBe(true);
        await expect(staff.checkPin(dana.staffId, "4821", t0)).rejects.toThrow(/Too many/);
      });

      it("a new PIN replaces the old one and clears a lock", async () => {
        const sql = await requestFormSql();
        const staff = staffList(sql, SHOP);
        const dana = await staff.add("Dana", "4821");
        for (let i = 0; i < MAX_TRIES; i++) await expect(staff.checkPin(dana.staffId, "0000")).rejects.toThrow();
        await staff.setPin(dana.staffId, "9999");
        await expect(staff.checkPin(dana.staffId, "4821")).rejects.toThrow("Wrong PIN.");
        expect((await staff.checkPin(dana.staffId, "9999")).name).toBe("Dana");
      });

      it("keeps each shop's staff apart", async () => {
        const sql = await requestFormSql();
        await staffList(sql, SHOP).add("Dana", "4821");
        expect(await staffList(sql, "other.myshopify.com").all()).toEqual([]);
      });
    });

  });
}
