import { test as setup } from "@playwright/test";
import { assertDevelopmentStore } from "./support/store-guard";
import { seedRobotSessions } from "./support/seed-session";
import { ensureTestDistributor } from "./support/store";

setup("dev store only, robot signed in, test distributor ready", async () => {
  await assertDevelopmentStore();
  if (process.env.E2E_START_APP !== "0" || process.env.E2E_SEED_SESSION === "1") await seedRobotSessions();
  await ensureTestDistributor();
});
