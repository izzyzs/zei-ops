import { control, expect, test, type AppPage } from "./support/fixtures";
import { env, robot } from "./support/env";
import { createTestProduct, metaobject, money, metaobjects, onHand, TEST_DISTRIBUTOR, type TestProduct } from "./support/store";

/**
 * Hand test 2.1–2.2: scan, count and cost; the same product again on the same
 * invoice. Checked in Shopify, not on screen: on-hand went up by exactly the
 * counts, one lot per product per invoice (C4) holding their sum (R5), one
 * posted receiving_count per count (R1), and the distributor's offer took
 * the cost (O2).
 */
test.describe.serial("Scan, count and cost", () => {
  const invoiceNumber = `E2E-${env.runId()}-COUNT`;
  let product: TestProduct;
  let receiptHandle = "";

  test.beforeAll(async () => {
    product = await createTestProduct("Count shampoo");
  });

  async function openInvoice(app: AppPage) {
    await app.openApp("/app/receive/new");
    await app.getByLabel("Distributor").selectOption(TEST_DISTRIBUTOR.handle);
    await app.getByLabel("Invoice number").fill(invoiceNumber);
    await control(app, "Open invoice").click();
    await expect(app).toHaveURL(/\/app\/receive\/receipt-[^/?]+/);
    receiptHandle = new URL(app.url()).pathname.split("/").pop()!;
  }

  async function scanAndCount(app: AppPage, qty: number, cost?: string) {
    const scan = app.getByLabel("Barcode or SKU");
    await scan.fill(product.barcode);
    await scan.press("Enter");
    const howMany = app.getByLabel("How many in this box");
    await expect(howMany).toBeVisible();
    await howMany.fill(String(qty));
    if (cost !== undefined) await app.getByLabel("Cost per unit ($)").fill(cost);
    await control(app, "Save count").click();
    // The save leaves the outbox only once the app has it back from Shopify.
    await expect(app.getByText(/^Saving:/)).toHaveCount(0);
    await expect(app.getByText(/^Not saved:/)).toHaveCount(0);
  }

  test("a first count of 6 adds exactly 6 to on-hand and makes one lot", async ({ app }) => {
    const before = await onHand(product.inventoryItemId);
    await openInvoice(app);
    await scanAndCount(app, 6, "3.25");
    await expect(app.getByRole("heading", { name: "Received on this invoice" })).toBeVisible();
    await expect(app.getByText(product.title).first()).toBeVisible();

    await expect.poll(() => onHand(product.inventoryItemId)).toBe(before + 6);

    const receipt = await metaobject("receipt", receiptHandle);
    const lots = await metaobjects("receiving_lot", `fields.receipt:"${receipt!._id}"`);
    expect(lots).toHaveLength(1);
    const lot = lots[0]!;
    expect(lot.variant).toBe(product.variantId);
    expect(lot.quantity_received).toBe("6");
    expect(money(lot.entered_cost)).toBe(3.25);
    expect(lot.source).toBe("receiving");
    expect(lot.status).toBe("open");
    expect(lot.received_by).toBe(robot.name);

    const counts = await metaobjects("receiving_count", `fields.lot:"${lot._id}"`);
    expect(counts.map((c) => [c.kind, c.quantity, c.status, c.entered_by])).toEqual([["count", "6", "posted", robot.name]]);

    const offers = await metaobjects("supplier_offer", `fields.variant:"${product.variantId}"`);
    const ours = offers.filter((o) => o.distributor === receipt!.distributor);
    expect(ours).toHaveLength(1);
    expect(money(ours[0]!.unit_cost)).toBe(3.25);
  });

  test("the same product again with 4 stays one lot of 10; on-hand +10 in total", async ({ app }) => {
    expect(receiptHandle, "first test ran").not.toBe("");
    const before = await onHand(product.inventoryItemId);
    await app.openApp(`/app/receive/${receiptHandle}`);
    await scanAndCount(app, 4);

    await expect.poll(() => onHand(product.inventoryItemId)).toBe(before + 4);

    const receipt = await metaobject("receipt", receiptHandle);
    const lots = await metaobjects("receiving_lot", `fields.receipt:"${receipt!._id}"`);
    expect(lots).toHaveLength(1);
    expect(lots[0]!.quantity_received).toBe("10");
    const counts = await metaobjects("receiving_count", `fields.lot:"${lots[0]!._id}"`);
    expect(counts.map((c) => Number(c.quantity)).sort()).toEqual([4, 6]);
    expect(counts.every((c) => c.status === "posted")).toBe(true);
  });
});
