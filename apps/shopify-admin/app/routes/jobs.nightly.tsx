import type { ActionFunctionArgs } from "react-router";
import { jobContext } from "../jobs.server";
import { nightlyCheck } from "../ledger.server";

/** POST /jobs/nightly: the pull, then the nightly check (L1) (see jobs.server.ts). */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, graphql } = await jobContext(request);
  return Response.json(await nightlyCheck(shop, graphql));
};
