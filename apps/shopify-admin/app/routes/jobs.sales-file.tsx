import type { ActionFunctionArgs } from "react-router";
import { jobContext } from "../jobs.server";
import { longJob } from "../longJob.server";
import { checkSalesFile } from "../salesHistory";
import { loadSalesFile, salesFor, salesRefreshRunning } from "../salesHistory.server";

/**
 * POST /jobs/sales-file: loads past sales from a file, for a store whose own
 * orders don't hold them, such as a test store. Body: `shop`, `firstDay`,
 * `throughDay` and `sales` (`{"<barcode or SKU>": {"2026-12-01": 3}}`). It
 * writes only the app's sales copy. `{"shop", "forget": true}` goes back to
 * the store's own orders from the next refresh on (see jobs.server.ts).
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, body } = await jobContext(request);
  if (salesRefreshRunning(shop)) return Response.json({ error: "Sales are being read right now. Try again in a few minutes." }, { status: 409 });
  if (body.forget === true) {
    await salesFor(shop).forgetFile();
    return Response.json({ forgotten: true });
  }
  let file;
  try {
    file = checkSalesFile(body);
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
  return longJob(async () => Response.json(await loadSalesFile(shop, file)));
};
