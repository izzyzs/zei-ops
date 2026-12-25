import type { ActionFunctionArgs } from "react-router";
import { jobContext } from "../jobs.server";
import { longJob } from "../longJob.server";
import { refreshCatalog } from "../requestForm.server";

/** POST /jobs/catalog: a full refresh of the request form's catalog search copy (see jobs.server.ts). */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, graphql } = await jobContext(request);
  return longJob(async () => Response.json(await refreshCatalog(shop, graphql)));
};
