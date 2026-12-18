import { test as teardown } from "@playwright/test";
import { cleanUp } from "./support/cleanup";
import { TEST_DISTRIBUTOR } from "./support/store";

teardown("remove this run's records from the dev store", async () => {
  const notes = await cleanUp(TEST_DISTRIBUTOR.handle);
  for (const n of notes) console.log(`cleanup: ${n}`);
});
