import type { ActionFunctionArgs } from "react-router";
import { reportCheck } from "../alert.server";
import { jobContext } from "../jobs.server";
import { longJob } from "../longJob.server";
import { nightlyCheck } from "../ledger.server";
import { closeUnconfirmedRequests } from "../requests.server";

/**
 * POST /jobs/nightly: the pull, then the nightly check (L1) (see
 * jobs.server.ts), then the close of old unconfirmed requests (Q2). Each runs
 * even if the other fails. The ledger check's result goes to the
 * dead-man's-switch URL, so a mismatch or a failed run alerts the owner, and
 * so does a night with no run.
 * The catalog copy's full refresh is its own job (/jobs/catalog), since it
 * can take many minutes.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, graphql } = await jobContext(request);
  return longJob(async () => {
    // One after the other, so the jobs don't compete for the same Admin API limit.
    const settle = <T,>(p: () => Promise<T>) => p().then((value) => ({ status: "fulfilled" as const, value }), (reason) => ({ status: "rejected" as const, reason }));
    const ledger = await settle(() => nightlyCheck(shop, graphql));
    const alert = await reportCheck(
      ledger.status === "fulfilled" ? ledger.value : { error: ledger.reason instanceof Error ? ledger.reason.message : String(ledger.reason) },
    );
    const requests = await settle(() => closeUnconfirmedRequests(shop, graphql));
    const result = (r: { status: string; value?: unknown; reason?: unknown }) => (r.status === "fulfilled" ? r.value : { error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
    const failed = ledger.status === "rejected" || requests.status === "rejected";
    return Response.json({ ...(result(ledger) as object), alert, requests: result(requests) }, { status: failed ? 500 : 200 });
  });
};
