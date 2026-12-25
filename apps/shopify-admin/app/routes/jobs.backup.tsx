import type { ActionFunctionArgs } from "react-router";
import { dumpDatabase } from "../backup.server";
import { jobContext } from "../jobs.server";
import { longJob } from "../longJob.server";

/** POST /jobs/backup: dump the app's database to the backups bucket (step 5b; see jobs.server.ts). */
export const action = async ({ request }: ActionFunctionArgs) => {
  await jobContext(request);
  return longJob(async () => Response.json(await dumpDatabase()));
};
