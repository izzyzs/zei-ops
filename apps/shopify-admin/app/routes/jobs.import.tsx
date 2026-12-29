import type { ActionFunctionArgs } from "react-router";
import { patient } from "@zei-ops/adapter-shopify";
import { BadImport, bulkRead, bulkReview, bulkSave } from "../importInvoice.server";
import { jobContext } from "../jobs.server";
import { longJob } from "../longJob.server";

/**
 * POST /jobs/import: loads past invoices without the page, one file a call
 * (see jobs.server.ts). `step` is:
 * - "read": `distributor`, `filename` and `data` (base64). Reads the file with
 *   AI and answers with its lines and matches. Writes nothing to Shopify.
 * - "review": `distributor` and `readId`. Matches an earlier read again.
 * - "save": `distributor`, `readId` and optional `picks`
 *   (`[{"line": 4, "itemId": "<variant id>"}]`, null to skip,
 *   or `"barcode"` in place of `"itemId"`; `"packSize"` when the price is for a box). Saves the sure lines and the picks as supplier offers. An invoice saved before is refused
 *   unless `again` is "replace" or "add" (this file is another part of it).
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, body, graphql } = await jobContext(request);
  const steps = { read: bulkRead, review: bulkReview, save: bulkSave };
  const step = steps[body.step as keyof typeof steps];
  if (!step) return Response.json({ error: "`step` must be read, review or save." }, { status: 400 });
  return longJob(async () => {
    try {
      return Response.json(await step(shop, patient(graphql), body));
    } catch (e) {
      if (e instanceof BadImport) return Response.json({ error: e.message }, { status: 400 });
      throw e;
    }
  });
};
