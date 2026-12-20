import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gql } from "./admin-api";
import { env } from "./env";

/**
 * What this run made on the dev store, so the teardown can remove it and the
 * store's lists (distributors, open invoices, products) don't fill up with
 * test records. Written to a file because Playwright runs setup, tests and
 * teardown in different processes. E2E_KEEP=1 keeps everything.
 */
type Made = { kind: "product"; id: string; itemId: string } | { kind: "receipt"; id: string } | { kind: "metaobject"; id: string };

// Playwright loads these files as CommonJS, so __dirname is there (import.meta isn't).
const dir = join(__dirname, "..", ".created");
const file = () => join(dir, `${env.runId()}.jsonl`);

export function track(made: Made): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(file(), JSON.stringify(made) + "\n");
}

function readMade(): Made[] {
  if (!existsSync(file())) return [];
  return readFileSync(file(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Made);
}

async function deleteMetaobject(id: string) {
  const r = await gql(
    `#graphql
    mutation E2EDeleteMetaobject($id: ID!) { metaobjectDelete(id: $id) { deletedId userErrors { message } } }`,
    { id },
  );
  return r.metaobjectDelete.userErrors.length === 0;
}

async function idsWhere(type: string, key: string, value: string): Promise<string[]> {
  const data = await gql(
    `#graphql
    query E2EIdsWhere($type: String!, $q: String!) {
      metaobjects(type: $type, first: 250, query: $q) { nodes { id field(key: "${key}") { value } } }
    }`,
    { type, q: `fields.${key}:"${value}"` },
  );
  return data.metaobjects.nodes.filter((n: any) => n.field?.value === value).map((n: any) => n.id);
}

/** Removes the run's records: counts, lots, receipts, offers, products, then the distributor. */
export async function cleanUp(distributorHandle: string): Promise<string[]> {
  if (process.env.E2E_KEEP === "1") return ["E2E_KEEP=1: kept everything"];
  const made = readMade();
  const notes: string[] = [];
  if (!made.length) return notes;
  // Search lags new records: give the last test's lots and counts time to be indexed.
  await new Promise((r) => setTimeout(r, 15_000));
  const del = async (id: string, what: string) => {
    if (!(await deleteMetaobject(id))) notes.push(`${what} ${id} not deleted`);
  };
  for (const r of made.filter((m) => m.kind === "receipt")) {
    for (const lotId of await idsWhere("receiving_lot", "receipt", r.id)) {
      for (const countId of await idsWhere("receiving_count", "lot", lotId)) await del(countId, "count");
      await del(lotId, "lot");
    }
    // Counts are also found by receipt, for a lot search that came back short.
    for (const countId of await idsWhere("receiving_count", "receipt", r.id)) await del(countId, "count");
    await del(r.id, "receipt");
  }
  for (const p of made.filter((m) => m.kind === "product") as Extract<Made, { kind: "product" }>[]) {
    const offer = await gql(
      `#graphql
      query E2EOffer($h: String!) { metaobjectByHandle(handle: { type: "supplier_offer", handle: $h }) { id } }`,
      { h: `${distributorHandle}--v${p.itemId}` },
    );
    if (offer.metaobjectByHandle) await deleteMetaobject(offer.metaobjectByHandle.id);
    const r = await gql(
      `#graphql
      mutation E2EDeleteProduct($id: ID!) { productDelete(input: { id: $id }) { deletedProductId userErrors { message } } }`,
      { id: p.id },
    );
    if (r.productDelete.userErrors.length) notes.push(`product ${p.id}: ${r.productDelete.userErrors[0].message}`);
  }
  for (const m of made.filter((m) => m.kind === "metaobject")) {
    if (!(await deleteMetaobject(m.id))) notes.push(`metaobject ${m.id} not deleted (still referenced?)`);
  }
  rmSync(file(), { force: true });
  return notes;
}
