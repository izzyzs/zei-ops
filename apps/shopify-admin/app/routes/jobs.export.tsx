import type { ActionFunctionArgs } from "react-router";
import { exportRecords } from "../backup.server";
import { jobContext } from "../jobs.server";

/**
 * POST /jobs/export: every app metaobject as JSON, plus a manifest (counts,
 * last nightly check), for the deployment's backups repo to commit (step 5b).
 * Read-only.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, graphql } = await jobContext(request);
  return Response.json(await exportRecords(shop, graphql));
};
