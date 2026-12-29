import { bulkDecisions, freightAgrees, lookupsBeyondCatalog, pastDeliveries, planImport, reviewInvoice, withPackSizes, type BulkPick, type InvoiceResult, type LineDecision, type LineOutcome } from "@zei-ops/core";
import { existingVariants, loadCatalogForVendor, loadDistributors, loadItemsByBarcode, loadItemsById, loadOffers, writeOffers, type AdminGraphql, type DistributorRecord } from "@zei-ops/adapter-shopify";
import { readFor, readProgress, startRead } from "./invoiceReads.server";
import { countPastDeliveries, savePastDeliveries, type PastInvoice } from "./pastDeliveries.server";
import { assertWritableStore, parseInvoice } from "./zei.server";

/**
 * Invoice import, function A, behind the Import invoice page and the bulk
 * loader (`POST /jobs/import`). Offers and what was delivered; no stock and
 * no lots.
 */

/** Matches the lines, for the person to check. Writes nothing. */
export async function reviewImport(shop: string, graphql: AdminGraphql, distributor: DistributorRecord, invoice: InvoiceResult) {
  const existing = await loadOffers(graphql, distributor);
  const own = await loadCatalogForVendor(graphql, distributor.name);
  const known = [...existing.values()].flatMap((o) =>
    o.vendorItemId ? [{ itemId: o.itemId, distributorHandle: o.distributorHandle, vendorItemId: o.vendorItemId }] : [],
  );
  const beyond = lookupsBeyondCatalog(invoice, distributor.handle, own, known);
  const mine = new Set(own.map((c) => c.itemId));
  const found = [...(await loadItemsByBarcode(graphql, beyond.barcodes)), ...(await loadItemsById(graphql, beyond.itemIds))];
  const others = [...new Map(found.map((c) => [c.itemId, c])).values()].filter((c) => !mine.has(c.itemId));
  const number = invoice.header.invoice_number;
  const kept = number ? await countPastDeliveries(shop, { distributorHandle: distributor.handle, invoiceNumber: number }) : 0;
  return { kept, rows: reviewInvoice(invoice, distributor.handle, own, known, undefined, others), catalogSize: own.length };
}

export interface SaveOptions {
  totalsConfirmed: boolean;
  addPart?: boolean;
  savedAs?: PastInvoice | null;
}

/** Saves the decided lines, or says what blocks the save and writes nothing. */
export async function saveImport(shop: string, graphql: AdminGraphql, distributor: DistributorRecord, invoice: InvoiceResult, decisions: LineDecision[], options: SaveOptions) {
  assertWritableStore(shop);
  const existing = await loadOffers(graphql, distributor);
  const plan = planImport({ invoice, distributorHandle: distributor.handle, decisions, existing, totalsConfirmed: options.totalsConfirmed });
  if (plan.blockers.length) return { error: plan.blockers.join(" ") };
  // Also what was delivered, whatever happens to its price: an older invoice still says where stock came from.
  const { deliveries, leftOut } = pastDeliveries({ invoice, distributorHandle: distributor.handle, decisions });
  const number = invoice.header.invoice_number;
  if (number) {
    await savePastDeliveries(shop, { distributorHandle: distributor.handle, invoiceNumber: number }, deliveries, { addPart: options.addPart, savedAs: options.savedAs });
  }
  const report = await writeOffers(graphql, distributor, plan.writes);
  const counts: Partial<Record<LineOutcome, number>> = {};
  for (const o of plan.outcomes) counts[o] = (counts[o] ?? 0) + 1;
  return { counts, deliveries: deliveries.length, leftOut, written: report.written.length, failed: report.failed };
}

/* ------------------------------------------------------------------------ */
/* The bulk loader: read first, look at what came back, then save by read id. */

/** A request the loader can't act on; answered as a 400. */
export class BadImport extends Error {}

async function namedDistributor(graphql: AdminGraphql, name: unknown): Promise<DistributorRecord> {
  const wanted = String(name ?? "").trim().toLowerCase();
  const found = (await loadDistributors(graphql)).find((d) => d.handle === wanted || d.name.trim().toLowerCase() === wanted);
  if (!found) throw new BadImport(`No distributor is named "${String(name ?? "")}". Add it on the Distributors page first.`);
  return found;
}

const MAX_WAIT_MS = 10 * 60_000;

/** Reads one file and says how its lines match. Writes nothing to Shopify. */
export async function bulkRead(shop: string, graphql: AdminGraphql, body: Record<string, unknown>, pollMs = 1000) {
  const { distributor: name, filename, data } = body;
  if (typeof filename !== "string" || typeof data !== "string" || !data) throw new BadImport("Send the file as `filename` and `data` (base64).");
  const distributor = await namedDistributor(graphql, name);
  const readId = await startRead(shop, distributor.name, new File([Buffer.from(data, "base64")], filename));
  const until = Date.now() + MAX_WAIT_MS;
  let read = await readProgress(shop, readId);
  while (read.status === "working") {
    if (Date.now() > until) return { filename, readId, error: "The read is taking too long." };
    await new Promise((r) => setTimeout(r, pollMs));
    read = await readProgress(shop, readId);
  }
  if (read.status === "failed") return { filename, readId, error: read.error };
  try {
    return { filename, readId, ...(await reviewed(shop, graphql, distributor, parseInvoice(JSON.stringify(read.result)))) };
  } catch (e) {
    // The read is paid for and kept, so "review" can match it again.
    return { filename, readId, error: `Read, but not matched: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function reviewed(shop: string, graphql: AdminGraphql, distributor: DistributorRecord, invoice: InvoiceResult) {
  const { rows, kept, catalogSize } = await reviewImport(shop, graphql, distributor, invoice);
  return {
    header: invoice.header,
    checks: invoice.checks,
    adjustments: invoice.adjustments,
    kept,
    catalogSize,
    lines: rows.map((r) => {
      const { vendor_item_id, barcode, description, quantity, pack_size, unit_cost, line_total } = invoice.lines[r.lineIndex]!;
      return { ...r, vendor_item_id, barcode, description, quantity, pack_size, unit_cost, line_total };
    }),
  };
}

/** Looks at an earlier read again, for example after more products were added. */
export async function bulkReview(shop: string, graphql: AdminGraphql, body: Record<string, unknown>) {
  const distributor = await namedDistributor(graphql, body.distributor);
  return { readId: body.readId, ...(await reviewed(shop, graphql, distributor, await doneRead(shop, distributor, body.readId))) };
}

async function doneRead(shop: string, distributor: DistributorRecord, readId: unknown): Promise<InvoiceResult> {
  const id = String(readId ?? "");
  const readAs = await readFor(shop, id);
  // Saving it under a second distributor would count its deliveries twice.
  if (readAs && readAs !== distributor.name) throw new BadImport(`This file was read for ${readAs}. Read it again for ${distributor.name}.`);
  const read = await readProgress(shop, id);
  if (read.status !== "done") throw new BadImport(read.status === "failed" ? read.error : "This file is still being read.");
  return parseInvoice(JSON.stringify(read.result));
}

/** Turns picks that name the product by its barcode into variant ids. */
async function picksById(graphql: AdminGraphql, given: unknown): Promise<BulkPick[]> {
  const picks = (given ?? []) as (BulkPick & { barcode?: unknown })[];
  if (!Array.isArray(picks)) throw new BadImport("`picks` must be a list.");
  const coded = picks.flatMap((p) => (p?.barcode !== undefined ? [String(p.barcode)] : []));
  if (!coded.length) return picks;
  const items = await loadItemsByBarcode(graphql, coded);
  return picks.map((p) => {
    if (p?.barcode === undefined) return p;
    if (p.itemId !== undefined) throw new BadImport(`Line ${p.line} names both a variant and a barcode.`);
    const code = String(p.barcode).replace(/\D/g, "");
    const found = items.filter((i) => i.sku === code || i.barcodes.some((b) => b.replace(/\D/g, "") === code));
    if (found.length !== 1) throw new BadImport(`${found.length || "No"} products have the barcode ${code} (line ${p.line}).`);
    return { line: p.line, itemId: found[0]!.itemId, ...(p.packSize === undefined ? {} : { packSize: p.packSize }) };
  });
}

/**
 * Saves an earlier read: the sure lines, plus `picks` a person decided. The
 * other lines are skipped and named in `left`. An invoice that doesn't add up
 * to its total is refused (O5); it goes through the page, where a person
 * checks the totals. An invoice saved before needs `again`: "replace" for the
 * same file with more picks, "add" for another part of the invoice.
 */
export async function bulkSave(shop: string, graphql: AdminGraphql, body: Record<string, unknown>) {
  const distributor = await namedDistributor(graphql, body.distributor);
  const invoice = await doneRead(shop, distributor, body.readId);
  if (!invoice.header.invoice_number) throw new BadImport("The invoice number wasn't read, so its deliveries can't be kept. Load it on the Import invoice page.");
  if (!freightAgrees(invoice.header)) throw new BadImport("The subtotal and freight don't add up to the invoice total. Load it on the Import invoice page.");
  const { again } = body;
  if (again !== undefined && again !== "replace" && again !== "add") throw new BadImport('`again` must be "replace" or "add".');
  const { rows, kept } = await reviewImport(shop, graphql, distributor, invoice);
  if (kept && !again) throw new BadImport(`Invoice ${invoice.header.invoice_number} was saved before, with deliveries of ${kept} products. Say \`again\`: "replace" or "add".`);
  let decided;
  let packed;
  const picks = await picksById(graphql, body.picks);
  try {
    decided = bulkDecisions(rows, picks);
    packed = withPackSizes(invoice, picks);
  } catch (e) {
    throw new BadImport(e instanceof Error ? e.message : String(e));
  }
  const picked = picks.flatMap((p) => (p.itemId ? [p.itemId] : []));
  const real = new Set(await existingVariants(graphql, picked));
  const unknown = picked.filter((id) => !real.has(id));
  if (unknown.length) throw new BadImport(`No variant has the id ${unknown.join(", ")}. Use variant ids, not product ids.`);
  const saved = await saveImport(shop, graphql, distributor, packed, decided.decisions, { totalsConfirmed: false, addPart: again === "add" });
  return { readId: body.readId, invoice: invoice.header.invoice_number, left: decided.left, ...saved };
}
