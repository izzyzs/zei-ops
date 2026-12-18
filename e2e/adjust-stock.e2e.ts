import { control, expect, test, type AppPage } from "./support/fixtures";
import { env, robot } from "./support/env";
import { expectOnHandSettles, scan } from "./support/receiving";
import { createTestProduct, onHand, type TestProduct } from "./support/store";

/**
 * Hand test 8: Adjust stock (A1–A3). A new count with Recount sets on-hand
 * exactly; a −1 change with Damaged takes one out; no reason, no save.
 * Checked in Shopify (on-hand); the reason and note live in the app's ledger,
 * so they're checked on its Recent changes list, and the stock check at the
 * end of the run (z-stock-check) proves the ledger agrees with Shopify.
 */
test.describe.serial("Adjust stock", () => {
  let product: TestProduct;

  test.beforeAll(async () => {
    product = await createTestProduct("Adjust lotion");
  });

  async function openProduct(app: AppPage) {
    await app.openApp("/app/adjust");
    await scan(app, product.barcode);
    // The panel opens on the product (its title also shows in Recent changes once changed).
    await expect(app.getByText(product.title, { exact: true }).first()).toBeVisible();
    await expect(app.getByText(/on hand/).first()).toBeVisible();
  }

  test("New count 20 with Recount sets on-hand to exactly 20", async ({ app }) => {
    await openProduct(app);
    await app.getByRole("radio", { name: "New count" }).check();
    await app.getByRole("spinbutton", { name: "New count" }).fill("20");
    await app.getByRole("radio", { name: "Recount" }).check();
    await control(app, "Save").click();
    await expect(app.getByText(`Saved. ${product.title} now has 20 on hand.`)).toBeVisible({ timeout: 45_000 });
    await expectOnHandSettles(product, 20);
  });

  test("no reason, no save", async ({ app }) => {
    await openProduct(app);
    await app.getByRole("radio", { name: "Change (+ or −)" }).check();
    await app.getByRole("spinbutton", { name: "Change" }).fill("-1");
    await expect(app.getByText("Pick a reason.")).toBeVisible();
    await expect(control(app, "Save")).toBeDisabled();
    expect(await onHand(product.inventoryItemId)).toBe(20);
  });

  test("a −1 change with Damaged and a note takes exactly one out", async ({ app }) => {
    const note = `E2E box crushed ${env.runId()}`;
    await openProduct(app);
    await app.getByRole("radio", { name: "Change (+ or −)" }).check();
    await app.getByRole("spinbutton", { name: "Change" }).fill("-1");
    await app.getByRole("radio", { name: "Damaged" }).check();
    await app.getByLabel("Note").fill(note);
    await control(app, "Save").click();
    await expect(app.getByText(`Saved. ${product.title} now has 19 on hand.`)).toBeVisible({ timeout: 45_000 });
    await expectOnHandSettles(product, 19);

    const row = app.getByRole("row").filter({ hasText: note });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("-1");
    await expect(row).toContainText("Damaged");
    await expect(row).toContainText(robot.name);
    await expect(row).toContainText("Saved");
  });
});
