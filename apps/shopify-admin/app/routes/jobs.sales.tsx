import type { ActionFunctionArgs } from "react-router";
import { jobContext } from "../jobs.server";
import { longJob } from "../longJob.server";
import { refreshSales } from "../salesHistory.server";

/** POST /jobs/sales: reads the last 12 months of sales again for Build order (see jobs.server.ts). */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, graphql } = await jobContext(request);
  return longJob(async () => Response.json(await refreshSales(shop, graphql)));
};
