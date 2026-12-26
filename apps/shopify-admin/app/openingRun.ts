/**
 * The go-live opening step as a resumable run (build step 5b, R7). Each call
 * to `advance` does one bounded piece of work (start or check one bulk job,
 * or record a batch of ledger events) and returns the run's new state, which
 * the caller saves. A stopped run picks up where it left off; every write is
 * an upsert by handle or keyed once in the ledger (L3), so repeating a step
 * creates nothing new. Nothing here changes stock.
 *
 * Phases: read the snapshot, the newest offer costs, the past deliveries kept
 * from imported invoices and any opening lots already written → review (the run waits for a person to confirm) → write
 * the lots → read the lot lists again → add each lot to its list → set Cost
 * per item where the cost came from an invoice or offer → record the opening balances in
 * the ledger → done.
 *
 * No Prisma or Remix here, so the whole run can be tested with fakes.
 */

import { costPerItem, fifoOrder, OPENING_STOCK_DISTRIBUTOR, openingItemId, planOpening, recordEvent, type ExistingOpeningLot, type LedgerRepository, type OpeningPlan, type PastDelivery } from "@zei-ops/core";
import {
  bulkDone,
  bulkFailed,
  bulkJob,
  chunk,
  costLines,
  COST_MUTATION,
  ensureOpeningDistributor,
  existingOpeningLots,
  failedLines,
  LIST_SET_MUTATION,
  LISTS_QUERY,
  LOT_UPSERT_MUTATION,
  LOTS_QUERY,
  loadDistributors,
  lotUpsertLines,
  newestOfferCosts,
  OFFERS_QUERY,
  parseLists,
  parseLotUpsertResults,
  parseSnapshot,
  readBulkResult,
  snapshotQuery,
  startBulkMutation,
  startBulkQuery,
  variantListLines,
  type AdminGraphql,
  type DistributorRecord,
  type SnapshotVariant,
  type TextFetcher,
} from "@zei-ops/adapter-shopify";

export type OpeningPhase = "snapshot" | "offers" | "lots" | "review" | "write-lots" | "lists-read" | "lists" | "costs" | "ledger" | "done";
export const PHASE_LABELS: Record<OpeningPhase, string> = {
  snapshot: "Read on-hand and Cost per item",
  offers: "Read supplier offers",
  lots: "Read past deliveries, and opening lots already written",
  review: "Waiting for your go-ahead",
  "write-lots": "Write opening lots",
  "lists-read": "Read lot lists again",
  lists: "Add lots to each product",
  costs: "Set Cost per item to the oldest lot's cost",
  ledger: "Start the cost ledger balances",
  done: "Done",
};

export interface OpeningRun {
  id: string;
  shop: string;
  goLiveDate: string;
  phase: OpeningPhase;
  status: "working" | "waiting" | "failed" | "done" | "discarded";
  job: string | null;
  chunk: number;
  ledgerDone: number;
  snapshotAt: string | null;
  pullStartedAt: string | null;
  distributor: DistributorRecord | null;
  summary: OpeningPlan["summary"] | null;
  counts: { lotsWritten: number; listsWritten: number; costsWritten: number; eventsRecorded: number };
  failures: { phase: OpeningPhase; line: number; error: string }[];
  timings: Partial<Record<OpeningPhase, { start: string; end?: string }>>;
  confirmedBy: string | null;
  error: string | null;
  createdAt: string;
}

/** The run's large data, saved apart from its state. */
export interface OpeningData {
  snapshot: SnapshotVariant[];
  offerCosts: Record<string, string>;
  existing: Record<string, ExistingOpeningLot & { id: string }>;
  /** What past invoices say was delivered, by product; only products with stock. Missing in runs from before layers. */
  deliveries?: Record<string, PastDelivery[]>;
  /** Products with opening lots whose ledger balance has started. */
  opened?: string[];
  /** What the ledger counted of products not opened yet, read just before the snapshot (`planOpening`'s `counted`). */
  counted?: Record<string, number>;
  /** The distributors planned lots came from, by handle, read before the review. */
  distributors?: Record<string, DistributorRecord>;
  /** Opening lot id by handle: those already in the store, then those written by this run. */
  lotIds: Record<string, string>;
  /** Each variant's lot list, read again just before the lists are written. */
  lists: Record<string, string[]>;
  /**
   * Opening lots from an earlier run whose cost Cost per item should still
   * show, chosen once when the costs phase starts (so its files stay
   * the same on Retry).
   */
  costExisting?: string[];
}

export interface OpeningDeps {
  graphql: AdminGraphql;
  ledger: LedgerRepository;
  /** The sales pull's start (creates it if it has none yet). */
  startPull(at: string): Promise<{ startedAt: string }>;
  locationId(): Promise<string>;
  /** Every delivery kept from imported invoices. */
  pastDeliveries?(): Promise<PastDelivery[]>;
  fetcher?: TextFetcher;
  now?: () => Date;
  /** How long one call may spend recording ledger events. */
  budgetMs?: number;
  /** Lines per bulk mutation file (Shopify's limit is 100MB a file). */
  chunkSize?: number;
}

export interface Step {
  run: OpeningRun;
  data: OpeningData;
  /** True when `data` changed and has to be saved. */
  dataChanged: boolean;
}

export function newRun(id: string, shop: string, goLiveDate: string, at: string): { run: OpeningRun; data: OpeningData } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(goLiveDate)) throw new Error("The go-live date must be YYYY-MM-DD.");
  return {
    run: {
      id,
      shop,
      goLiveDate,
      phase: "snapshot",
      status: "working",
      job: null,
      chunk: 0,
      ledgerDone: 0,
      snapshotAt: null,
      pullStartedAt: null,
      distributor: null,
      summary: null,
      counts: { lotsWritten: 0, listsWritten: 0, costsWritten: 0, eventsRecorded: 0 },
      failures: [],
      timings: { snapshot: { start: at } },
      confirmedBy: null,
      error: null,
      createdAt: at,
    },
    data: { snapshot: [], offerCosts: {}, existing: {}, lotIds: {}, lists: {} },
  };
}

/** The plan, rebuilt from the frozen snapshot each time: same inputs, same plan. */
export function planFor(run: OpeningRun, data: OpeningData): OpeningPlan {
  const rows = data.snapshot.map((v) => ({ ...v, newestOfferCost: data.offerCosts[v.itemId] ?? null, deliveries: data.deliveries?.[v.itemId] }));
  return planOpening(rows, run.goLiveDate, run.snapshotAt ?? run.createdAt, new Map(Object.entries(data.existing)), new Set(data.opened), new Map(Object.entries(data.counted ?? {})));
}

/** The planned lots of products whose lots were all written. One lot refused leaves its product for the next run, or its balance would start short. */
function completeItems(plan: OpeningPlan, data: OpeningData): { items: OpeningPlan["items"]; resumeEvents: OpeningPlan["resumeEvents"]; short: Set<string> } {
  const short = new Set(plan.items.filter((i) => !data.lotIds[i.lot.handle]).map((i) => i.lot.itemId));
  return { items: plan.items.filter((i) => !short.has(i.lot.itemId)), resumeEvents: plan.resumeEvents.filter((e) => !short.has(e.itemId)), short };
}

const NEXT: Partial<Record<OpeningPhase, OpeningPhase>> = {
  snapshot: "offers",
  offers: "lots",
  lots: "review",
  "write-lots": "lists-read",
  "lists-read": "lists",
  lists: "costs",
  costs: "ledger",
  ledger: "done",
};

function moveOn(run: OpeningRun, at: string): OpeningRun {
  const next = NEXT[run.phase]!;
  const timings = { ...run.timings, [run.phase]: { ...run.timings[run.phase]!, end: at }, [next]: { start: at } };
  return { ...run, phase: next, job: null, chunk: 0, timings, status: next === "review" ? "waiting" : next === "done" ? "done" : "working" };
}

/** A run that has written nothing yet (still reading, or waiting for its go-ahead) can be discarded. */
export const canDiscard = (run: OpeningRun) =>
  ["snapshot", "offers", "lots", "review"].includes(run.phase) && (run.status === "waiting" || run.status === "failed");

/** A person's go-ahead after the review. */
export function confirmRun(run: OpeningRun, by: string, at: string): OpeningRun {
  if (run.phase !== "review" || run.status !== "waiting") throw new Error("This run isn't waiting for a go-ahead.");
  return { ...run, phase: "write-lots", status: "working", confirmedBy: by, timings: { ...run.timings, review: { ...run.timings.review!, end: at }, "write-lots": { start: at } } };
}

/** Starts a failed step again. Every step is safe to repeat. */
export function retryRun(run: OpeningRun): OpeningRun {
  if (run.status !== "failed") throw new Error("Only a stopped run can be retried.");
  return { ...run, status: "working", job: null, error: null };
}

/** The lines each write phase sends, in chunks; the same every time it is asked. */
function writeLines(phase: OpeningPhase, run: OpeningRun, data: OpeningData): object[] {
  const plan = planFor(run, data);
  if (phase === "write-lots") return lotUpsertLines(plan.items, run.distributor!, data.distributors);
  if (phase === "lists") {
    const fresh = data.snapshot.map((v) => ({ ...v, lotIds: data.lists[v.itemId] ?? v.lotIds }));
    const dates = new Map<string, string | undefined>([...Object.entries(data.existing).map(([h, l]) => [h, l.dateReceived] as const), ...plan.items.map((i) => [i.lot.handle, i.lot.dateReceived] as const)]);
    return variantListLines(fresh, new Map(Object.entries(data.lotIds)), dates);
  }
  if (phase === "costs") {
    const { items, short } = completeItems(plan, data);
    const keep = new Set(data.costExisting ?? []);
    return costLines(items, data.snapshot, new Map(Object.entries(data.existing).filter(([h]) => keep.has(h) && !short.has(openingItemId(h)!))));
  }
  return [];
}

const MUTATIONS: Partial<Record<OpeningPhase, string>> = { "write-lots": LOT_UPSERT_MUTATION, lists: LIST_SET_MUTATION, costs: COST_MUTATION };
const QUERIES: Partial<Record<OpeningPhase, (deps: OpeningDeps) => Promise<string>>> = {
  snapshot: async (deps) => snapshotQuery(await deps.locationId()),
  offers: async () => OFFERS_QUERY,
  lots: async () => LOTS_QUERY,
  "lists-read": async () => LISTS_QUERY,
};

/** What the ledger holds before the snapshot: the products already opened, and what it counts of the others. */
async function ledgerBefore(ledger: LedgerRepository): Promise<{ opened: string[]; counted: Record<string, number> }> {
  const opened: string[] = [];
  const counted: Record<string, number> = {};
  for (const book of await ledger.loadAll()) {
    if (book.lots.some((l) => l.opening)) {
      opened.push(book.itemId);
      continue;
    }
    // Units found by the nightly check are stock the opening lots are about to explain, so they don't count here.
    const units = book.lots.reduce((n, l) => n + l.left, 0) + Math.min(book.unlotted, 0);
    if (units) counted[book.itemId] = units;
  }
  return { opened, counted };
}

/**
 * Earlier opening lots that Cost per item should still follow: all of a
 * product's lots when its balance never started (a run stopped first), or its
 * oldest lot with units left when that is an opening lot whose cost the
 * ledger hasn't written. Once the ledger has moved on to a later lot, Cost
 * per item belongs to that lot (L6) and is left alone.
 */
async function stillOnOpeningCost(data: OpeningData, ledger: LedgerRepository): Promise<string[]> {
  const out: string[] = [];
  const byItem = new Map<string, string[]>();
  for (const handle of Object.keys(data.existing)) {
    const itemId = openingItemId(handle);
    if (itemId) byItem.set(itemId, [...(byItem.get(itemId) ?? []), handle]);
  }
  const books = new Map((await ledger.loadAll()).map((b) => [b.itemId, b]));
  for (const [itemId, handles] of byItem) {
    const book = books.get(itemId);
    if (!book?.lots.some((l) => l.opening)) {
      out.push(...handles);
      continue;
    }
    // L6: the cost the ledger says Shopify should show; write only if it is an opening lot's and not yet written.
    const want = costPerItem(book);
    const oldest = fifoOrder(book.lots).find((l) => l.left > 0)?.lotHandle;
    if (want.write && oldest && handles.includes(oldest) && want.cost === data.existing[oldest]!.unitCost) out.push(oldest);
  }
  return out;
}

/** One bounded piece of work. Returns the run unchanged when it is waiting, failed or done. */
export async function advance(run: OpeningRun, data: OpeningData, deps: OpeningDeps): Promise<Step> {
  if (run.status !== "working") return { run, data, dataChanged: false };
  const at = (deps.now ?? (() => new Date()))().toISOString();
  try {
    return await step(run, data, deps, at);
  } catch (e) {
    return { run: { ...run, status: "failed", error: e instanceof Error ? e.message : String(e) }, data, dataChanged: false };
  }
}

async function step(run: OpeningRun, data: OpeningData, deps: OpeningDeps, at: string): Promise<Step> {
  const phase = run.phase;
  const same = (r: OpeningRun): Step => ({ run: r, data, dataChanged: false });

  // ---- reads: one bulk query each
  const query = QUERIES[phase];
  if (query) {
    if (!run.job) {
      let r = run;
      if (phase === "snapshot") {
        // Sales from this moment on reach the ledger through the pull.
        const pull = await deps.startPull(at);
        r = { ...r, snapshotAt: at, pullStartedAt: pull.startedAt };
        // Read before Shopify's counts: a sale recorded after this is still in neither, or in both.
        const before = await ledgerBefore(deps.ledger);
        const job = await startBulkQuery(deps.graphql, await query(deps));
        return { run: { ...r, job }, data: { ...data, ...before }, dataChanged: true };
      }
      return same({ ...r, job: await startBulkQuery(deps.graphql, await query(deps)) });
    }
    const job = await bulkJob(deps.graphql, run.job);
    if (bulkFailed(job.status)) throw new Error(`Shopify stopped the read (${job.status}${job.errorCode ? `, ${job.errorCode}` : ""}). Retry starts it again.`);
    if (!bulkDone(job.status)) return same(run);
    const lines = job.url ? await readBulkResult<any>(job.url, deps.fetcher) : [];
    let next = data;
    if (phase === "snapshot") next = { ...data, snapshot: parseSnapshot(lines) };
    if (phase === "offers") next = { ...data, offerCosts: Object.fromEntries(newestOfferCosts(lines)) };
    if (phase === "lots") {
      const existing = Object.fromEntries(existingOpeningLots(lines));
      const halfWritten = new Set(Object.keys(existing).map((h) => openingItemId(h)));
      const stocked = new Set(data.snapshot.filter((v) => (v.onHand ?? 0) > 0 || halfWritten.has(v.itemId)).map((v) => v.itemId));
      const deliveries: Record<string, PastDelivery[]> = {};
      for (const d of (await deps.pastDeliveries?.()) ?? []) if (stocked.has(d.itemId)) (deliveries[d.itemId] ??= []).push(d);
      next = { ...data, existing, deliveries, lotIds: Object.fromEntries(Object.entries(existing).map(([h, l]) => [h, l.id])) };
      // Checked before the go-ahead, while the run can still be stopped.
      const needed = new Set(planFor(run, next).items.map((i) => i.lot.distributorHandle).filter((h) => h !== OPENING_STOCK_DISTRIBUTOR));
      if (needed.size) {
        const distributors = Object.fromEntries((await loadDistributors(deps.graphql)).filter((d) => needed.has(d.handle)).map((d) => [d.handle, d]));
        const gone = [...needed].filter((h) => !distributors[h]);
        if (gone.length) throw new Error(`Past invoices name distributors that aren't in the store: ${gone.join(", ")}. Add them on the Distributors page, then retry.`);
        next = { ...next, distributors };
      }
    }
    if (phase === "lists-read") next = { ...data, lists: Object.fromEntries(parseLists(lines)) };
    let r = moveOn(run, at);
    if (phase === "lots") r = { ...r, summary: planFor(r, next).summary };
    return { run: r, data: next, dataChanged: true };
  }

  // ---- writes: bulk mutations, one chunk at a time
  const mutation = MUTATIONS[phase];
  if (mutation) {
    let r = run;
    if (phase === "write-lots" && !r.distributor) r = { ...r, distributor: await ensureOpeningDistributor(deps.graphql) };
    if (phase === "costs" && !data.costExisting) return { run: r, data: { ...data, costExisting: await stillOnOpeningCost(data, deps.ledger) }, dataChanged: true };
    const chunks = chunk(writeLines(phase, r, data), deps.chunkSize ?? 10_000);
    if (!r.job) {
      if (r.chunk >= chunks.length) return same(moveOn(r, at));
      const job = await startBulkMutation(deps.graphql, mutation, chunks[r.chunk]!, { fetcher: deps.fetcher, clientIdentifier: `zei-opening-${r.id}-${phase}-${r.chunk}` });
      return same({ ...r, job });
    }
    const job = await bulkJob(deps.graphql, r.job);
    if (bulkFailed(job.status)) throw new Error(`Shopify stopped the write (${job.status}${job.errorCode ? `, ${job.errorCode}` : ""}). Retry sends this part again; it creates nothing twice.`);
    if (!bulkDone(job.status)) return same(r);
    const lines = job.url ? await readBulkResult<any>(job.url, deps.fetcher) : [];
    const base = r.chunk * (deps.chunkSize ?? 10_000);
    const done = { ...r, job: null, chunk: r.chunk + 1 };
    if (phase === "write-lots") {
      const res = parseLotUpsertResults(lines);
      const lotIds = { ...data.lotIds, ...Object.fromEntries(res.ids) };
      const failures = [...r.failures, ...res.failed.map((f) => ({ phase, line: f.line < 0 ? -1 : base + f.line, error: f.error }))];
      return { run: { ...done, failures, counts: { ...r.counts, lotsWritten: r.counts.lotsWritten + res.ids.size } }, data: { ...data, lotIds }, dataChanged: true };
    }
    const failed = failedLines(lines);
    const ok = chunks[r.chunk]!.length - failed.length;
    const counts = phase === "lists" ? { ...r.counts, listsWritten: r.counts.listsWritten + ok } : { ...r.counts, costsWritten: r.counts.costsWritten + ok };
    return same({ ...done, counts, failures: [...r.failures, ...failed.map((f) => ({ phase, line: f.line < 0 ? -1 : base + f.line, error: f.error }))] });
  }

  // ---- the ledger: opening balances for every lot in the store, in batches
  if (phase === "ledger") {
    const plan = planFor(run, data);
    const complete = completeItems(plan, data);
    const events = [...complete.items.map((i) => i.event), ...complete.resumeEvents];
    const started = Date.now();
    let i = run.ledgerDone;
    let recorded = 0;
    while (i < events.length && Date.now() - started < (deps.budgetMs ?? 15_000)) {
      const event = events[i]!;
      const r = await recordEvent(deps.ledger, event);
      if (r.applied) recorded++;
      // Shopify's Cost per item already equals a lot that took Shopify's own cost (L6).
      if (event.costBasis === "shopify_cost" && event.unitCost) await deps.ledger.setCostWritten(event.itemId, event.unitCost);
      i++;
    }
    const r = { ...run, ledgerDone: i, counts: { ...run.counts, eventsRecorded: run.counts.eventsRecorded + recorded } };
    return same(i >= events.length ? moveOn(r, at) : r);
  }

  return same(run);
}
