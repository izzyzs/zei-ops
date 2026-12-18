import { expect, test, type AppPage } from "./support/fixtures";
import { expectOnHandSettles, expectTotals, openInvoice, scanAndCount } from "./support/receiving";
import { adjustInShopify, createTestProduct, onHand } from "./support/store";
import { env } from "./support/env";

/**
 * Hand test 9 (the part without a sale) and the run's cross-check. Runs last
 * (files run in name order). The nightly stock check compares every product
 * the app's ledger knows with Shopify's on-hand: after all the receiving,
 * shelf counts, fixes and adjustments above, nothing may differ (L1). Then a
 * change made straight in Shopify must be found and booked, once.
 *
 * Not covered: a sale and refund on Margins. The app can't create orders
 * (no order-writing scope), so that stays a hand test.
 */
test.describe.serial("Stock check", () => {
  /** POST /jobs/nightly, as the scheduler calls it (hand test 9.2). */
  async function runCheck(app: AppPage) {
    const secret = process.env.ZEI_OPS_JOB_SECRET;
    expect(secret, "ZEI_OPS_JOB_SECRET is set for the app and the tests").toBeTruthy();
    const res = await app.request.post(`${env.appUrl()}/jobs/nightly`, {
      headers: { Authorization: `Bearer ${secret}` },
      data: { shop: env.shop() },
      timeout: 120_000,
    });
    expect(res.status()).toBe(200);
    return (await res.json()) as { products: number; mismatches: number; unitsBooked: number };
  }

  test("after the whole run, the ledger matches Shopify for every product", async ({ app }) => {
    const r = await runCheck(app);
    expect(r.products, "the check looked at the products this run received").toBeGreaterThan(0);
    expect(r).toMatchObject({ mismatches: 0, unitsBooked: 0 });
    // Margins shows the same run.
    await app.openApp("/app/margins");
    await expect(app.getByText(`${r.products} products checked, 0 didn't match Shopify (0 units booked as unexplained).`, { exact: false })).toBeVisible();
  });

  test("an on-hand change made straight in Shopify is found and booked once", async ({ app }) => {
    // A product of our own, received through the app, so the ledger knows it.
    const product = await createTestProduct("Check spray");
    await openInvoice(app, `E2E-${env.runId()}-CHECK`);
    await scanAndCount(app, product, 3, { cost: "1.50" });
    await expectTotals(app, 1, 3);
    await expectOnHandSettles(product, 3);

    await adjustInShopify(product, 2);
    await expect.poll(() => onHand(product.inventoryItemId), { timeout: 30_000 }).toBe(5);

    const first = await runCheck(app);
    expect(first).toMatchObject({ mismatches: 1, unitsBooked: 2 });
    // Booked once: the next check finds nothing new.
    const second = await runCheck(app);
    expect(second).toMatchObject({ mismatches: 0, unitsBooked: 0 });
  });
});
