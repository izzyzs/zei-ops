import { bulkDone, bulkFailed, bulkJob, bulkLines, startBulkQuery, type StreamFetcher } from "./bulk";
import { METAOBJECTS } from "./setup/definitions";
import type { AdminGraphql } from "./setup/runSetup";

/**
 * The nightly metaobject export (step 5b): every entry of every metaobject
 * type the app defines, as Shopify stores it (handle, fields as key/value,
 * last update), so a faulty bulk write can be seen and undone. Read-only.
 *
 * Read with bulk queries: Shopify stops ordinary paging at 25,000 entries,
 * and the go-live opening step alone can write more lots than that.
 */

/**
 * Fields left out of the export: customer contacts stay only in Shopify, so
 * they never reach a backups repo (Q3's intent). Everything else is kept.
 */
export const EXPORT_REDACTED: Record<string, string[]> = { customer_request: ["customer_contact"] };

export type ExportedEntry = { id: string; handle: string; updatedAt: string; fields: Record<string, string | null> };
export type MetaobjectExport = Record<string, ExportedEntry[]>;

export const exportQuery = (type: string) => `{
  metaobjects(type: ${JSON.stringify(type)}) {
    edges { node { id handle updatedAt fields { key value } } }
  }
}`;

/** The types the app defines (the setup script's list), in a stable order. */
export const EXPORT_TYPES: string[] = METAOBJECTS.map((d) => d.type);

export interface ExportOptions {
  types?: string[];
  fetcher?: StreamFetcher;
  sleep?: (ms: number) => Promise<unknown>;
  /** How long one type may take before the export gives up. */
  maxWaitMs?: number;
}

type RawEntry = { id: string; handle: string; updatedAt: string; fields: { key: string; value: string | null }[] };

/** One entry as it is backed up: fields sorted by key, redacted ones left out. */
function exported(type: string, n: RawEntry): ExportedEntry {
  const redacted = EXPORT_REDACTED[type] ?? [];
  const fields: Record<string, string | null> = {};
  for (const f of [...n.fields].sort((a, b) => a.key.localeCompare(b.key))) if (!redacted.includes(f.key)) fields[f.key] = f.value;
  return { id: n.id, handle: n.handle, updatedAt: n.updatedAt, fields };
}

/**
 * One type's entries, from a bulk query. Throws unless the job completed and
 * every entry Shopify counted was read, so a partial export is never saved
 * as a backup.
 */
async function readType(graphql: AdminGraphql, type: string, opts: ExportOptions): Promise<ExportedEntry[]> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const id = await startBulkQuery(graphql, exportQuery(type));
  for (let waited = 0, step = 1000; ; waited += step, step = Math.min(step * 2, 15_000)) {
    const job = await bulkJob(graphql, id);
    if (bulkFailed(job.status)) throw new Error(`Shopify stopped the export of ${type} (${job.status}${job.errorCode ? `, ${job.errorCode}` : ""}).`);
    if (bulkDone(job.status)) {
      const entries: ExportedEntry[] = [];
      if (job.url) for await (const line of bulkLines(job.url, opts.fetcher)) entries.push(exported(type, JSON.parse(line) as RawEntry));
      if (job.rootObjectCount === null || entries.length !== job.rootObjectCount)
        throw new Error(`The export of ${type} is incomplete: read ${entries.length} of ${job.rootObjectCount ?? "an unknown number of"} entries.`);
      return entries;
    }
    if (waited > (opts.maxWaitMs ?? 10 * 60_000)) throw new Error(`The export of ${type} took too long; the next run tries again.`);
    await sleep(step);
  }
}

export async function exportMetaobjects(graphql: AdminGraphql, opts: ExportOptions = {}): Promise<MetaobjectExport> {
  const out: MetaobjectExport = {};
  // Sorted by handle, so a night with no changes gives an identical file.
  for (const type of opts.types ?? EXPORT_TYPES) out[type] = (await readType(graphql, type, opts)).sort((a, b) => a.handle.localeCompare(b.handle));
  return out;
}
