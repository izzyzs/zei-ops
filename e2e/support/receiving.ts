import type { Locator } from "@playwright/test";
import { track } from "./cleanup";
import { control, expect, type AppPage } from "./fixtures";
import { metaobject, onHand, TEST_DISTRIBUTOR, type TestProduct } from "./store";

/** Opens (or reopens) an invoice for the run's distributor; returns the receipt's handle and id from Shopify. */
export async function openInvoice(app: AppPage, invoiceNumber: string, invoiceDate?: string) {
  await app.openApp("/app/receive/new");
  await app.getByLabel("Distributor").selectOption(TEST_DISTRIBUTOR.handle);
  await app.getByLabel("Invoice number").fill(invoiceNumber);
  if (invoiceDate) await app.getByLabel("Invoice date").fill(invoiceDate);
  await control(app, "Open invoice").click();
  await expect(app).toHaveURL(/\/app\/receive\/receipt-[^/?]+/);
  const handle = new URL(app.url()).pathname.split("/").pop()!;
  const receipt = await metaobject("receipt", handle);
  expect(receipt, "receipt saved in Shopify").not.toBeNull();
  track({ kind: "receipt", id: receipt!._id });
  return { handle, id: receipt!._id };
}

/** Types a code in the scan box and presses Enter, as the USB scanner does. */
export async function scan(app: AppPage, code: string) {
  const box = app.getByLabel("Barcode or SKU");
  await box.fill(code);
  await box.press("Enter");
}

/** The invoice's totals line ("2 products · 10 units"), which only changes after a save came back and the page reloaded. */
export async function expectTotals(app: AppPage, products: number, units: number) {
  const totals = app.getByText(`${products} product${products === 1 ? "" : "s"} · ${units} unit${units === 1 ? "" : "s"} ·`).first();
  const refused = app.getByText(/^Not saved:/).first();
  await expect(totals.or(refused).first()).toBeVisible({ timeout: 45_000 });
  // Put the app's own message in the failure.
  expect((await refused.isVisible()) ? await refused.innerText() : "saved").toBe("saved");
  await expect(totals).toBeVisible();
}

/**
 * A panel puts the cursor in its first box a moment after it opens. Wait for
 * that before typing, as a person would: text typed into another box in the
 * same instant lands in the first one ("5" and a cost of "2.00" became "52.00").
 */
export async function panelReady(firstBox: Locator) {
  await expect(firstBox).toBeFocused();
}

/** Scan a product, type the box count (and cost, shelf count), save. */
export async function scanAndCount(app: AppPage, product: TestProduct, qty: number, opts: { cost?: string; shelf?: number } = {}) {
  await scan(app, product.barcode);
  const howMany = app.getByLabel("How many in this box");
  await panelReady(howMany);
  await howMany.fill(String(qty));
  if (opts.cost !== undefined) await app.getByLabel("Cost per unit ($)").fill(opts.cost);
  if (opts.shelf !== undefined) await app.getByLabel("On the shelf now (optional)").fill(String(opts.shelf));
  await control(app, "Save count").click();
}

/** On-hand reaches the number and is still there 5 seconds later (no second, late adjustment). */
export async function expectOnHandSettles(product: TestProduct, target: number) {
  await expect.poll(() => onHand(product.inventoryItemId), { timeout: 30_000 }).toBe(target);
  await new Promise((r) => setTimeout(r, 5_000));
  expect(await onHand(product.inventoryItemId)).toBe(target);
}

/** The receipt's history entries, from Shopify. */
export async function history(receiptHandle: string): Promise<any[]> {
  const r = await metaobject("receipt", receiptHandle);
  return r?.history ? JSON.parse(r.history) : [];
}
