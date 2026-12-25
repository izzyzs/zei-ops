import type { ActionFunctionArgs } from "react-router";
import { jobContext } from "../jobs.server";
import { longJob } from "../longJob.server";
import { pullSales } from "../ledger.server";

/** POST /jobs/pull: the bookmark pull of orders and refunds (see jobs.server.ts). */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, graphql } = await jobContext(request);
  return longJob(async () => Response.json(await pullSales(shop, graphql)));
};
