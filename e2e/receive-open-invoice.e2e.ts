import { control, expect, test } from "./support/fixtures";
import { env, robot } from "./support/env";
import { track } from "./support/cleanup";
import { metaobject, metaobjectsWhere, TEST_DISTRIBUTOR } from "./support/store";

/**
 * Hand test 1: Open invoice, and opening the same invoice again (R6, C5).
 * Checked in Shopify: exactly one receipt for the invoice, open, by the robot.
 */
test.describe.serial("Open invoice", () => {
  const invoiceNumber = `E2E-${env.runId()}-OPEN`;
  let handle = "";

  test("opens a new invoice and saves one open receipt", async ({ app }) => {
    await app.openApp("/app/receive");
    await control(app, "Open invoice").click();
    await expect(app).toHaveURL(/\/app\/receive\/new/);

    await app.getByLabel("Distributor").selectOption(TEST_DISTRIBUTOR.handle);
    await app.getByLabel("Invoice number").fill(invoiceNumber);
    await app.getByLabel("Invoice date").fill("2026-12-01");
    await control(app, "Open invoice").click();

    await expect(app).toHaveURL(/\/app\/receive\/receipt-[^/?]+/);
    handle = new URL(app.url()).pathname.split("/").pop()!;
    await expect(app.getByText("Nothing yet. Scan the first product from a box.")).toBeVisible();

    const receipt = await metaobject("receipt", handle);
    expect(receipt, "receipt saved in Shopify").not.toBeNull();
    track({ kind: "receipt", id: receipt!._id });
    expect(receipt!.invoice_number).toBe(invoiceNumber);
    expect(receipt!.invoice_date).toBe("2026-12-01");
    expect(receipt!.status).toBe("open");
    expect(receipt!.started_by).toBe(robot.name);
    const distributor = await metaobject("distributor", TEST_DISTRIBUTOR.handle);
    expect(distributor).not.toBeNull();
    expect(receipt!.distributor).toBe(distributor!._id);
  });

  test("opening the same invoice again lands on it and makes no second receipt", async ({ app }) => {
    expect(handle, "first test ran").not.toBe("");
    const first = await metaobject("receipt", handle);
    await app.openApp("/app/receive/new");
    await app.getByLabel("Distributor").selectOption(TEST_DISTRIBUTOR.handle);
    await app.getByLabel("Invoice number").fill(invoiceNumber);
    await control(app, "Open invoice").click();

    await expect(app).toHaveURL(new RegExp(`/app/receive/${handle}\\?`));
    await expect(app.getByText(/so it opened again instead of a new one/)).toBeVisible();

    // The same entry, untouched (same id, same opening time and person).
    const again = await metaobject("receipt", handle);
    expect(again?._id).toBe(first?._id);
    expect(again?.started_at).toBe(first?.started_at);
    // And no second entry under another handle. Search lags new entries, so
    // give it time to show a duplicate before trusting "only one".
    await expect
      .poll(async () => (await metaobjectsWhere("receipt", "invoice_number", invoiceNumber)).map((r) => r._handle), { timeout: 30_000 })
      .toEqual([handle]);
    await new Promise((r) => setTimeout(r, 10_000));
    // The search can miss an entry it just showed, so look only for another one.
    const others = (await metaobjectsWhere("receipt", "invoice_number", invoiceNumber)).map((r) => r._handle).filter((h) => h !== handle);
    expect(others).toEqual([]);
  });
});
