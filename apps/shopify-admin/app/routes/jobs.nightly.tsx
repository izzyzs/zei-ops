import type { ActionFunctionArgs } from "react-router";
import { jobContext } from "../jobs.server";
import { nightlyCheck } from "../ledger.server";
import { closeUnconfirmedRequests } from "../requests.server";

/**
 * POST /jobs/nightly: the pull, then the nightly check (L1) (see
 * jobs.server.ts), then the close of old unconfirmed requests (Q2). Each runs
 * even if the other fails.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, graphql } = await jobContext(request);
  const [ledger, requests] = await Promise.allSettled([nightlyCheck(shop, graphql), closeUnconfirmedRequests(shop, graphql)]);
  const result = (r: PromiseSettledResult<unknown>) => (r.status === "fulfilled" ? r.value : { error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
  const failed = ledger.status === "rejected" || requests.status === "rejected";
  return Response.json({ ...(result(ledger) as object), requests: result(requests) }, { status: failed ? 500 : 200 });
};
