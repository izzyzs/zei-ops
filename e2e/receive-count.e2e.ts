import { expect, test } from "./support/fixtures";
import { env, robot } from "./support/env";
import { expectOnHandSettles, expectTotals, openInvoice, scan, scanAndCount } from "./support/receiving";
import { createTestProduct, metaobject, metaobjectsWhere, money, onHand, TEST_DISTRIBUTOR, type TestProduct } from "./support/store";

/**
 * Hand test 2.1–2.2: scan, count and cost; the same product again on the same
 * invoice. Checked in Shopify, not on screen: on-hand went up by exactly the
 * counts and stays there, one lot per product per invoice (C4) holding their
 * sum (R5), one posted receiving_count per count (R1), and the distributor's
 * offer took the cost (O2).
 */
test.describe.serial("Scan, count and cost", () => {
  const invoiceNumber = `E2E-${env.runId()}-COUNT`;
  let product: TestProduct;
  let base = 0;
  let receiptHandle = "";
  let receiptId = "";

  test.beforeAll(async () => {
    product = await createTestProduct("Count shampoo");
    base = await onHand(product.inventoryItemId);
  });

  const lotsOnReceipt = () => metaobjectsWhere("receiving_lot", "receipt", receiptId);

  test("a first count of 6 adds exactly 6 to on-hand and makes one lot", async ({ app }) => {
    ({ handle: receiptHandle, id: receiptId } = await openInvoice(app, invoiceNumber));
    await scanAndCount(app, product, 6, { cost: "3.25" });
    await expectTotals(app, 1, 6);
    await expectOnHandSettles(product, base + 6);

    await expect(async () => {
      const lots = await lotsOnReceipt();
      expect(lots).toHaveLength(1);
      const lot = lots[0]!;
      expect(lot.variant).toBe(product.variantId);
      expect(lot.quantity_received).toBe("6");
      expect(money(lot.entered_cost)).toBe(3.25);
      expect(lot.source).toBe("receiving");
      expect(lot.status).toBe("open");
      expect(lot.received_by).toBe(robot.name);
      const counts = await metaobjectsWhere("receiving_count", "lot", lot._id);
      expect(counts.map((c) => [c.kind, c.quantity, c.status, c.entered_by, c.receipt])).toEqual([["count", "6", "posted", robot.name, receiptId]]);
    }).toPass({ timeout: 30_000 });

    // The offer has a fixed handle per distributor and product (no vendor item id here).
    const receipt = await metaobject("receipt", receiptHandle);
    const offer = await metaobject("supplier_offer", `${TEST_DISTRIBUTOR.handle}--v${product.itemId}`);
    expect(offer, "offer saved in Shopify").not.toBeNull();
    expect(offer!.variant).toBe(product.variantId);
    expect(offer!.distributor).toBe(receipt!.distributor);
    expect(money(offer!.unit_cost)).toBe(3.25);
    expect(offer!.price_source).toBe("invoice");
  });

  test("the same product again with 4 stays one lot of 10; on-hand +10 in total", async ({ app }) => {
    expect(receiptId, "first test ran").not.toBe("");
    await app.openApp(`/app/receive/${receiptHandle}`);
    await scanAndCount(app, product, 4);
    await expectTotals(app, 1, 10);
    await expectOnHandSettles(product, base + 10);

    await expect(async () => {
      const lots = await lotsOnReceipt();
      expect(lots).toHaveLength(1);
      expect(lots[0]!.quantity_received).toBe("10");
      const counts = await metaobjectsWhere("receiving_count", "lot", lots[0]!._id);
      expect(counts.map((c) => Number(c.quantity)).sort((a, b) => a - b)).toEqual([4, 6]);
      expect(counts.every((c) => c.status === "posted" && c.kind === "count")).toBe(true);
    }).toPass({ timeout: 30_000 });
  });

  test("Product costs shows the offer and the lot, with units left", async ({ app }) => {
    expect(receiptId, "first test ran").not.toBe("");
    await app.openApp("/app/costs");
    await scan(app, product.barcode);
    await expect(app.getByText(product.title, { exact: true })).toBeVisible();

    const tables = app.getByRole("table");
    await expect(tables).toHaveCount(2);
    const offer = tables.first().getByRole("row").nth(1);
    await expect(offer).toContainText(TEST_DISTRIBUTOR.name);
    await expect(offer).toContainText("$3.25");
    const lot = tables.last().getByRole("row").nth(1);
    await expect(lot).toContainText(invoiceNumber);
    await expect(lot.getByRole("cell")).toHaveText([/./, TEST_DISTRIBUTOR.name, invoiceNumber, "10", "10", "$3.25"]);
    expect(await onHand(product.inventoryItemId), "reading changes no stock").toBe(base + 10);
  });
});
