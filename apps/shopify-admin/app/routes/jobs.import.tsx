import type { ActionFunctionArgs } from "react-router";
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
 *   (`[{"line": 4, "itemId": "123"}]`, null to skip). Saves the sure lines and
 *   the picks as supplier offers.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, body, graphql } = await jobContext(request);
  const steps = { read: bulkRead, review: bulkReview, save: bulkSave };
  const step = steps[body.step as keyof typeof steps];
  if (!step) return Response.json({ error: "`step` must be read, review or save." }, { status: 400 });
  return longJob(async () => {
    try {
      return Response.json(await step(shop, graphql, body));
    } catch (e) {
      if (e instanceof BadImport) return Response.json({ error: e.message }, { status: 400 });
      throw e;
    }
  });
};
