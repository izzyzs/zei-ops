import { control, expect, test, type AppPage } from "./support/fixtures";
import { env, robot } from "./support/env";
import { expectOnHandSettles, expectTotals, history, openInvoice, scanAndCount } from "./support/receiving";
import { costPerItem, createTestProduct, metaobject, metaobjectsWhere, money, onHand, type TestProduct } from "./support/store";

/**
 * Hand tests 6 and 7: Close with freight and an invoice discount (C3, spread
 * by line value), Cost per item follows the oldest remaining lot (L6), and
 * a closed invoice stays editable with every edit logged (C5), then Reopen
 * and close again. Checked in Shopify.
 */
test.describe.serial("Close, edits after close, Reopen", () => {
  const invoiceNumber = `E2E-${env.runId()}-CLOSE`;
  let b: TestProduct;
  let c: TestProduct;
  let receiptHandle = "";
  let receiptId = "";

  test.beforeAll(async () => {
    [b, c] = await Promise.all([createTestProduct("Close brush"), createTestProduct("Close comb")]);
  });

  const lots = () => metaobjectsWhere("receiving_lot", "receipt", receiptId);

  async function fillClose(app: AppPage, freight: string, discount: string) {
    await app.getByLabel("Freight on the invoice ($)").fill(freight);
    await app.getByLabel("Invoice discount ($, optional)").fill(discount);
    await app.getByLabel(/I've checked the paper invoice/).check();
  }

  test("Close spreads freight and discount into unit costs, and Cost per item follows", async ({ app }) => {
    ({ handle: receiptHandle, id: receiptId } = await openInvoice(app, invoiceNumber));
    await scanAndCount(app, b, 4, { cost: "2.50" });
    await expectTotals(app, 1, 4);
    await scanAndCount(app, c, 2, { cost: "7.50" });
    await expectTotals(app, 2, 6);

    await fillClose(app, "12", "5");
    await control(app, "Close invoice").click();
    await expect(app.getByRole("heading", { name: "Closed invoice" })).toBeVisible({ timeout: 45_000 });
    await expect(app.getByRole("columnheader", { name: "Unit cost with freight" })).toBeVisible();

    const receipt = await metaobject("receipt", receiptHandle);
    expect(receipt!.status).toBe("closed");
    expect(money(receipt!.freight)).toBe(12);
    expect(money(receipt!.invoice_discount)).toBe(5);
    expect(receipt!.closed_by).toBe(robot.name);

    await expect(async () => {
      const all = await lots();
      expect(all).toHaveLength(2);
      expect(all.every((l) => l.status === "closed")).toBe(true);
      // Units × unit cost across the invoice = products $25 + freight $12 − discount $5 = $32, to the cent per unit.
      const total = all.reduce((s, l) => s + Number(l.quantity_received) * money(l.unit_cost_paid)!, 0);
      expect(Math.abs(total - 32)).toBeLessThanOrEqual(0.06);
      // Spread by line value (b's line is $10, c's $15), so every unit cost grows by 32/25:
      // b 2.50 → 3.20, c 7.50 → 9.60. An even split per line ($3.50 each) would give 3.38 and 9.25.
      const lb = all.find((l) => l.variant === b.variantId)!;
      const lc = all.find((l) => l.variant === c.variantId)!;
      expect(money(lb.unit_cost_paid)).toBe(3.2);
      expect(money(lc.unit_cost_paid)).toBe(9.6);
    }).toPass({ timeout: 30_000 });

    // b's only lot is this one, so its Cost per item is this lot's unit cost.
    const [lb] = (await lots()).filter((l) => l.variant === b.variantId);
    await expect.poll(async () => Number(await costPerItem(b.inventoryItemId)), { timeout: 30_000 }).toBe(money(lb!.unit_cost_paid));
  });

  test("a count, a fix and a freight change after close are allowed and logged", async ({ app }) => {
    expect(receiptId, "first test ran").not.toBe("");
    const bBefore = await onHand(b.inventoryItemId);
    await app.openApp(`/app/receive/${receiptHandle}`);

    await scanAndCount(app, b, 1);
    await expectTotals(app, 2, 7);
    await expectOnHandSettles(b, bBefore + 1);

    const row = app.locator("div", { hasText: new RegExp(`^\\+2 ${robot.name}`) });
    await row.getByRole("button", { name: "Fix" }).click();
    await app.getByLabel("Right number for this box").fill("1");
    await control(app, "Save fix").click();
    await expectTotals(app, 2, 6);

    await control(app, "Change freight or discount").click();
    await fillClose(app, "15", "5");
    await control(app, "Save freight and discount").click();
    await expect(app.getByText(/Freight changed from \$12\.00 to \$15\.00/)).toBeVisible({ timeout: 45_000 });

    await expect(async () => {
      const h = await history(receiptHandle);
      const counts = h.filter((e) => e.what === "count");
      expect(counts.map((e) => [e.kind, e.old, e.new, e.by])).toEqual([
        ["count", 4, 5, robot.name],
        ["correction", 2, 1, robot.name],
      ]);
      const recloses = h.filter((e) => e.what === "close" && e.previous);
      expect(recloses.map((e) => [Number(e.previous.freight), Number(e.freight), e.by])).toEqual([[12, 15, robot.name]]);
      const receipt = await metaobject("receipt", receiptHandle);
      expect(receipt!.status).toBe("closed");
      expect(money(receipt!.freight)).toBe(15);
      expect((await lots()).every((l) => l.status === "closed")).toBe(true);
    }).toPass({ timeout: 30_000 });
  });

  test("Reopen, then close again, are both in the history", async ({ app }) => {
    expect(receiptId, "first test ran").not.toBe("");
    await app.openApp(`/app/receive/${receiptHandle}`);
    await control(app, "Reopen (move back to open invoices)").click();
    await expect(app.getByRole("heading", { name: "Open invoice" })).toBeVisible({ timeout: 45_000 });
    await expect(async () => {
      expect((await metaobject("receipt", receiptHandle))!.status).toBe("open");
      expect((await lots()).every((l) => l.status === "open")).toBe(true);
    }).toPass({ timeout: 30_000 });

    await fillClose(app, "15", "5");
    await control(app, "Close invoice").click();
    await expect(app.getByRole("heading", { name: "Closed invoice" })).toBeVisible({ timeout: 45_000 });
    await expect(async () => {
      const h = await history(receiptHandle);
      const tail = h.slice(-2).map((e) => [e.what, e.by]);
      expect(tail).toEqual([
        ["reopen", robot.name],
        ["close", robot.name],
      ]);
      expect((await metaobject("receipt", receiptHandle))!.status).toBe("closed");
    }).toPass({ timeout: 30_000 });
  });
});
