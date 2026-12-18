import type { ActionFunctionArgs } from "react-router";
import { jobContext } from "../jobs.server";
import { nightlyCheck } from "../ledger.server";
import { closeUnconfirmedRequests } from "../requests.server";
import { refreshCatalog } from "../requestForm.server";

/**
 * POST /jobs/nightly: the pull, then the nightly check (L1) (see
 * jobs.server.ts), then the close of old unconfirmed requests (Q2), then the
 * full refresh of the request form's catalog copy. Each runs even if another fails.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, graphql } = await jobContext(request);
  // One after the other, so the jobs don't compete for the same Admin API limit.
  const settle = <T,>(p: () => Promise<T>) => p().then((value) => ({ status: "fulfilled" as const, value }), (reason) => ({ status: "rejected" as const, reason }));
  const ledger = await settle(() => nightlyCheck(shop, graphql));
  const requests = await settle(() => closeUnconfirmedRequests(shop, graphql));
  const catalog = await settle(() => refreshCatalog(shop, graphql));
  const result = (r: { status: string; value?: unknown; reason?: unknown }) => (r.status === "fulfilled" ? r.value : { error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
  const failed = [ledger, requests, catalog].some((r) => r.status === "rejected");
  return Response.json({ ...(result(ledger) as object), requests: result(requests), catalog: result(catalog) }, { status: failed ? 500 : 200 });
};
