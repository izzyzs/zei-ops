import type { ActionFunctionArgs } from "react-router";
import { dumpDatabase } from "../backup.server";
import { jobContext } from "../jobs.server";

/** POST /jobs/backup: dump the app's database to the backups bucket (step 5b; see jobs.server.ts). */
export const action = async ({ request }: ActionFunctionArgs) => {
  await jobContext(request);
  return Response.json(await dumpDatabase());
};
