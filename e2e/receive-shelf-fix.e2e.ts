import { control, expect, test } from "./support/fixtures";
import { env, robot } from "./support/env";
import { expectOnHandSettles, expectTotals, openInvoice, panelReady, scan, scanAndCount } from "./support/receiving";
import { createTestProduct, metaobjectsWhere, onHand, type TestProduct } from "./support/store";

/**
 * Hand tests 3 and 4: the optional shelf count on a product's first count
 * (on-hand corrected to the shelf, then the delivery added: R2, R8), and
 * fixing a mistyped count (a correction that lowers stock by the difference
 * and keeps the original count: R3). Checked in Shopify.
 */
test.describe.serial("Shelf count and Fix", () => {
  const invoiceNumber = `E2E-${env.runId()}-SHELF`;
  let product: TestProduct;
  let receiptId = "";
  let receiptHandle = "";

  test.beforeAll(async () => {
    product = await createTestProduct("Shelf gel");
  });

  test("a shelf count different from Shopify corrects on-hand first, then adds the delivery", async ({ app }) => {
    const before = await onHand(product.inventoryItemId);
    const shelf = before + 3; // differs from Shopify on purpose
    ({ handle: receiptHandle, id: receiptId } = await openInvoice(app, invoiceNumber));
    await scanAndCount(app, product, 5, { cost: "2.00", shelf });
    await expectTotals(app, 1, 5);
    await expectOnHandSettles(product, shelf + 5);

    await expect(async () => {
      const [lot] = await metaobjectsWhere("receiving_lot", "receipt", receiptId);
      expect(lot, "lot saved").toBeTruthy();
      expect(lot!.shelf_count).toBe(String(shelf));
      expect(lot!.on_hand_before).toBe(String(before));
      expect(lot!.quantity_received).toBe("5");
    }).toPass({ timeout: 30_000 });
  });

  test("the second count of the same product doesn't ask for the shelf again", async ({ app }) => {
    expect(receiptId, "first test ran").not.toBe("");
    const before = await onHand(product.inventoryItemId);
    await app.openApp(`/app/receive/${receiptHandle}`);
    await scan(app, product.barcode);
    await panelReady(app.getByLabel("How many in this box"));
    await expect(app.getByLabel("On the shelf now (optional)")).toHaveCount(0);
    await app.getByLabel("How many in this box").fill("2");
    await control(app, "Save count").click();
    await expectTotals(app, 1, 7);
    await expectOnHandSettles(product, before + 2);
  });

  test("Fix 2 → 1 takes 1 back out of stock and keeps the original count", async ({ app }) => {
    expect(receiptId, "first test ran").not.toBe("");
    const before = await onHand(product.inventoryItemId);
    await app.openApp(`/app/receive/${receiptHandle}`);
    const row = app.locator("div", { hasText: new RegExp(`^\\+2 ${robot.name}`) });
    await row.getByRole("button", { name: "Fix" }).click();
    await app.getByLabel("Right number for this box").fill("1");
    await control(app, "Save fix").click();
    await expectTotals(app, 1, 6);
    await expectOnHandSettles(product, before - 1);

    await expect(async () => {
      const [lot] = await metaobjectsWhere("receiving_lot", "receipt", receiptId);
      expect(lot!.quantity_received).toBe("6");
      const counts = await metaobjectsWhere("receiving_count", "lot", lot!._id);
      const two = counts.find((c) => c.kind === "count" && c.quantity === "2");
      expect(two, "the original count of 2 is still there").toBeTruthy();
      const fixes = counts.filter((c) => c.kind === "correction");
      expect(fixes.map((c) => [c.quantity, c.corrects, c.status, c.entered_by])).toEqual([["-1", two!._handle, "posted", robot.name]]);
    }).toPass({ timeout: 30_000 });
  });
});
