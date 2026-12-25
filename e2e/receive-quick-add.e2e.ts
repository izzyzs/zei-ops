import { control, expect, test } from "./support/fixtures";
import { track } from "./support/cleanup";
import { env } from "./support/env";
import { gql } from "./support/admin-api";
import { expectTotals, openInvoice, panelReady, scan } from "./support/receiving";
import { createTestProduct, metaobjectsWhere, TEST_DISTRIBUTOR } from "./support/store";

/**
 * Hand test 5: Quick add with the tag picker (N1). Only the store's existing
 * tags are offered; a typed tag that wasn't picked blocks the save; a new tag
 * only by "Create tag". Checked in Shopify: the product (one variant, barcode
 * = SKU, tracked, vendor = distributor, the tags), stock = the count, a lot.
 * With ZEI_OPS_PUBLICATIONS set to "*,-Online Store", also that it is on every
 * sales channel except that one (needs the read/write_publications scopes).
 */
test.beforeAll(async () => {
  // A product tagged e2e-test makes sure that tag exists in the store.
  await createTestProduct("Tag seed");
  // The app loads the tag list once, so Shopify must list the tag before the page asks.
  await expect
    .poll(async () => (await gql(`#graphql
      query E2ETags { productTags(first: 5000) { nodes } }`)).productTags.nodes, { timeout: 60_000 })
    .toContain("e2e-test");
});

test("Quick add makes the product with picked tags and receives the box", async ({ app }) => {
  // Longer than the waits below added up, so a slow Shopify fails on the wait itself.
  test.setTimeout(180_000);
  const run = env.runId();
  const barcode = `E2EQA${run}`;
  const title = `E2E Quick add ${run}`;
  const newTag = `e2e-new-${run}`;

  const { id: receiptId } = await openInvoice(app, `E2E-${run}-QUICK`);
  await scan(app, barcode);
  await expect(app.getByText(`No product has the code ${barcode}.`)).toBeVisible();
  await control(app, "Quick add").click();

  await panelReady(app.getByLabel("Title"));
  await app.getByLabel("Title").fill(title);
  await app.getByLabel("Retail price ($)").fill("7.99");
  await app.getByLabel("Cost per unit ($)").fill("2.40");
  await app.getByLabel("How many in this box").fill("3");

  const tagBox = app.getByPlaceholder("Type to find a tag");
  await expect(tagBox).toBeEnabled({ timeout: 30_000 }); // the store's tags have loaded
  // An existing tag is offered and picked.
  await tagBox.fill("e2e-tes");
  await app.getByRole("button", { name: "e2e-test", exact: true }).click();
  // A tag typed but not picked blocks the save.
  await tagBox.fill(newTag);
  await control(app, "Create and receive").click();
  await expect(app.getByText(`Pick "${newTag}" from the tag list, choose Create tag, or clear it.`)).toBeVisible();
  // It's added only by pressing Create tag.
  await control(app, `Create tag "${newTag}"`).click();
  await expect(app.getByText(`${newTag} (new)`)).toBeVisible();
  await control(app, "Create and receive").click();
  await expectTotals(app, 1, 3);

  const findByBarcode = async () => {
    const data = await gql(
      `#graphql
      query E2EQuickAdded($q: String!) {
        productVariants(first: 5, query: $q) {
          nodes {
            id legacyResourceId sku barcodes(first: 5) { nodes { value } }
            inventoryItem { id tracked inventoryLevels(first: 5) { nodes { quantities(names: ["on_hand"]) { quantity } } } }
            product { id title vendor tags variantsCount { count } }
          }
        }
      }`,
      { q: `barcode:${barcode}` },
    );
    return data.productVariants.nodes as any[];
  };
  // Exactly one product has the barcode. Search lags, and can miss the product
  // again right after finding it, so keep the answer that found it.
  let found: any[] = [];
  await expect(async () => {
    found = await findByBarcode();
    expect(found).toHaveLength(1);
  }).toPass({ timeout: 60_000 });
  const product = found[0];

  track({ kind: "product", id: product.product.id, itemId: String(product.legacyResourceId) });
  expect(product.product.title).toBe(title);
  expect(product.product.variantsCount.count).toBe(1);
  expect(product.barcodes.nodes.map((b: any) => b.value)).toEqual([barcode]);
  expect(product.sku).toBe(barcode);
  expect(product.inventoryItem.tracked).toBe(true);
  expect(product.product.vendor).toBe(TEST_DISTRIBUTOR.name);
  expect([...product.product.tags].sort()).toEqual(["e2e-test", newTag].sort());
  const levels = product.inventoryItem.inventoryLevels.nodes.map((n: any) => n.quantities[0].quantity);
  expect(levels.reduce((a: number, b: number) => a + b, 0)).toBe(3);

  if (process.env.ZEI_OPS_PUBLICATIONS === "*,-Online Store") {
    const data = await gql(
      `#graphql
      query E2EChannels($id: ID!) {
        publications(first: 50, catalogType: APP) { nodes { name } }
        product(id: $id) { resourcePublicationsV2(first: 50) { nodes { publication { name } } } }
      }`,
      { id: product.product.id },
    );
    const channels: string[] = data.publications.nodes.map((n: any) => n.name);
    const on: string[] = data.product.resourcePublicationsV2.nodes.map((n: any) => n.publication.name);
    expect(channels).toContain("Online Store");
    expect(on.sort()).toEqual(channels.filter((c) => c !== "Online Store").sort());
  }

  await expect(async () => {
    const lots = await metaobjectsWhere("receiving_lot", "receipt", receiptId);
    expect(lots.map((l) => [l.variant, l.quantity_received])).toEqual([[product.id, "3"]]);
  }).toPass({ timeout: 30_000 });
});
