import { receivingLocation, type AdminGraphql } from "@zei-ops/adapter-shopify";
import prisma from "./db.server";
import { ledgerFor, syncFor } from "./ledger.server";
import { advance, confirmRun, newRun, retryRun, type OpeningData, type OpeningRun } from "./openingRun";
import { assertWritableStore, receivingConfig } from "./zei.server";

/**
 * Saves and drives the go-live opening run (openingRun.ts). The page calls
 * `step` every few seconds while a run is working; each call does one bounded
 * piece and saves it, so a closed tab or a restarted machine only pauses it.
 * Allowlisted stores only (B2), like every other write.
 */

const parse = (r: { state: string; data: string }) => ({ run: JSON.parse(r.state) as OpeningRun, data: JSON.parse(r.data) as OpeningData });

export async function latestRun(shop: string): Promise<{ run: OpeningRun; data: OpeningData } | null> {
  const r = await prisma.openingRun.findFirst({ where: { shop }, orderBy: { createdAt: "desc" } });
  return r ? parse(r) : null;
}

async function save(run: OpeningRun, data: OpeningData | null) {
  await prisma.openingRun.update({ where: { id: run.id }, data: { state: JSON.stringify(run), ...(data ? { data: JSON.stringify(data) } : {}) } });
}

export async function startRun(shop: string, goLiveDate: string): Promise<OpeningRun> {
  assertWritableStore(shop);
  const current = await latestRun(shop);
  if (current && (current.run.status === "working" || current.run.status === "waiting"))
    throw new Error("A run is already going. Finish it, or let it stop, before starting another.");
  const at = new Date().toISOString();
  const { run, data } = newRun(`run-${at.replace(/[:.]/g, "-")}`, shop, goLiveDate, at);
  await prisma.openingRun.create({ data: { id: run.id, shop, state: JSON.stringify(run), data: JSON.stringify(data) } });
  return run;
}

/** One run at a time per shop in this app; a second caller gets the run as it is. */
const busy = new Set<string>();

export async function stepRun(shop: string, graphql: AdminGraphql): Promise<OpeningRun | null> {
  assertWritableStore(shop);
  const current = await latestRun(shop);
  if (!current || current.run.status !== "working" || busy.has(shop)) return current?.run ?? null;
  busy.add(shop);
  try {
    const out = await advance(current.run, current.data, {
      graphql,
      ledger: ledgerFor(shop),
      startPull: (at) => syncFor(shop).start("orders", at),
      locationId: async () => (await receivingLocation(graphql, receivingConfig.location())).id,
    });
    await save(out.run, out.dataChanged ? out.data : null);
    return out.run;
  } finally {
    busy.delete(shop);
  }
}

export async function confirm(shop: string, by: string): Promise<OpeningRun> {
  assertWritableStore(shop);
  const current = await latestRun(shop);
  if (!current) throw new Error("No run to confirm.");
  const run = confirmRun(current.run, by || "Unknown", new Date().toISOString());
  await save(run, null);
  return run;
}

export async function retry(shop: string): Promise<OpeningRun> {
  assertWritableStore(shop);
  const current = await latestRun(shop);
  if (!current) throw new Error("No run to retry.");
  const run = retryRun(current.run);
  await save(run, null);
  return run;
}

/** Stops a run waiting for its go-ahead, so a new snapshot can be taken. Nothing has been written yet. */
export async function discard(shop: string): Promise<void> {
  const current = await latestRun(shop);
  if (!current || current.run.phase !== "review") throw new Error("Only a run waiting for its go-ahead can be discarded.");
  await save({ ...current.run, status: "failed", error: "Discarded before anything was written." }, null);
}
