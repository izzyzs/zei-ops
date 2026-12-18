import { exportMetaobjects, type AdminGraphql } from "@zei-ops/adapter-shopify";
import { syncFor } from "./ledger.server";

/**
 * Backups (step 5b; storage decided Dec 18). The nightly database dump goes
 * to an S3-compatible bucket outside the host (R2 for the first deployment),
 * which keeps it 30 days by a lifecycle rule; the metaobject export is
 * returned as JSON for the deployment's backups repo to commit. The
 * nightly-check report goes to a dead-man's-switch URL. All of it is set in
 * deployment config, and each part is off when its config is missing. The
 * dump is in dump.server.ts and the nightly-check alert in alert.server.ts.
 */

export { dumpDatabase, type DumpReport } from "./dump.server";

// ------------------------------------------------------------ metaobject export

export async function exportRecords(shop: string, graphql: AdminGraphql, now = new Date()) {
  const records = await exportMetaobjects(graphql);
  const counts = Object.fromEntries(Object.entries(records).map(([type, entries]) => [type, entries.length]));
  const lastCheck = await syncFor(shop).lastCheck();
  return { manifest: { shop, exportedAt: now.toISOString(), counts, lastCheck }, records };
}
