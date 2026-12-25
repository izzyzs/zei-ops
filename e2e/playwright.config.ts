import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests for the embedded app, run against a Shopify development
 * store. See e2e/README.md for what they cover and how they sign in.
 *
 * By default Playwright builds and starts the app on localhost (E2E_START_APP
 * unset or 1), with its own SQLite session table, so nothing outside the run
 * is needed but the store. Set E2E_APP_URL and E2E_START_APP=0 to point at an
 * app that is already running.
 */
// A git-ignored e2e/.env, when run by hand.
const envFile = join(__dirname, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
// One name for this run's records, set once here so every worker shares it.
process.env.E2E_RUN_ID ||= new Date().toISOString().replace(/\D/g, "").slice(2, 14);

const startApp = process.env.E2E_START_APP !== "0";
const appUrl = process.env.E2E_APP_URL || "http://localhost:3000";
const port = new URL(appUrl).port || "3000";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.(e2e|setup|teardown)\.ts$/,
  // The flows share one dev store and build on each other's records in order.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: appUrl,
    // The app turns away bots by user agent (HeadlessChrome), as Shopify's library does.
    userAgent: devices["Desktop Chrome"].userAgent.replace(/Headless/g, ""),
    viewport: { width: 1280, height: 900 },
    trace: process.env.E2E_TRACE === "1" ? "retain-on-failure" : "off",
    screenshot: "only-on-failure",
    ...(process.env.E2E_CHROMIUM_PATH ? { launchOptions: { executablePath: process.env.E2E_CHROMIUM_PATH } } : {}),
  },
  projects: [
    { name: "setup", testMatch: /global\.setup\.ts$/, teardown: "teardown" },
    { name: "teardown", testMatch: /global\.teardown\.ts$/ },
    { name: "flows", testMatch: /.*\.e2e\.ts$/, dependencies: ["setup"] },
  ],
  webServer: startApp
    ? {
        command: "npm run setup -w @zei-ops/shopify-admin && npm run build -w @zei-ops/shopify-admin && npm run start -w @zei-ops/shopify-admin",
        cwd: "..",
        // The login page answers 200 without a session.
        url: `${appUrl}/auth/login`,
        // Never another server: it would have someone else's database.
        reuseExistingServer: false,
        timeout: 240_000,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PORT: port,
          SHOPIFY_APP_URL: appUrl,
          NODE_ENV: "production",
          // Checked by the Quick add test.
          ZEI_OPS_PUBLICATIONS: "*,-Online Store",
        },
      }
    : undefined,
});
