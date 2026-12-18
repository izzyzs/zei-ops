import { control, expect, test, type AppPage } from "./support/fixtures";
import { env, robot } from "./support/env";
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

  async function scanAndCount(app: AppPage, qty: number, cost: string | undefined, unitsAfter: number) {
    const scan = app.getByLabel("Barcode or SKU");
    await scan.fill(product.barcode);
    await scan.press("Enter");
    const howMany = app.getByLabel("How many in this box");
    await expect(howMany).toBeVisible();
    await howMany.fill(String(qty));
    if (cost !== undefined) await app.getByLabel("Cost per unit ($)").fill(cost);
    await control(app, "Save count").click();
    // The invoice's totals only change once the save came back and the page reloaded its records from Shopify.
    await expect(app.getByText(`1 product · ${unitsAfter} unit${unitsAfter === 1 ? "" : "s"}`)).toBeVisible({ timeout: 45_000 });
    await expect(app.getByText(/^Not saved:/)).toHaveCount(0);
  }

  /** On-hand reaches the number and is still there 5 seconds later (no second, late adjustment). */
  async function expectOnHandSettles(target: number) {
    await expect.poll(() => onHand(product.inventoryItemId), { timeout: 30_000 }).toBe(target);
    await new Promise((r) => setTimeout(r, 5_000));
    expect(await onHand(product.inventoryItemId)).toBe(target);
  }

  async function lotsOnReceipt() {
    return metaobjectsWhere("receiving_lot", "receipt", receiptId);
  }

  test("a first count of 6 adds exactly 6 to on-hand and makes one lot", async ({ app }) => {
    await app.openApp("/app/receive/new");
    await app.getByLabel("Distributor").selectOption(TEST_DISTRIBUTOR.handle);
    await app.getByLabel("Invoice number").fill(invoiceNumber);
    await control(app, "Open invoice").click();
    await expect(app).toHaveURL(/\/app\/receive\/receipt-[^/?]+/);
    receiptHandle = new URL(app.url()).pathname.split("/").pop()!;
    const receipt = await metaobject("receipt", receiptHandle);
    expect(receipt, "receipt saved in Shopify").not.toBeNull();
    receiptId = receipt!._id;

    await scanAndCount(app, 6, "3.25", 6);
    await expectOnHandSettles(base + 6);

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
    await scanAndCount(app, 4, undefined, 10);
    await expectOnHandSettles(base + 10);

    await expect(async () => {
      const lots = await lotsOnReceipt();
      expect(lots).toHaveLength(1);
      expect(lots[0]!.quantity_received).toBe("10");
      const counts = await metaobjectsWhere("receiving_count", "lot", lots[0]!._id);
      expect(counts.map((c) => Number(c.quantity)).sort((a, b) => a - b)).toEqual([4, 6]);
      expect(counts.every((c) => c.status === "posted" && c.kind === "count")).toBe(true);
    }).toPass({ timeout: 30_000 });
  });
});
