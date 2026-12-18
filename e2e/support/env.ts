/**
 * Settings for the browser tests, all from the environment. Nothing here is
 * store-specific: each deployment repo supplies its own values (a private
 * CI workflow, or a git-ignored e2e/.env when run by hand).
 */

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set. See e2e/README.md.`);
  return v;
}

export const env = {
  /** The development store, e.g. my-dev-store.myshopify.com. */
  shop: () => required("E2E_SHOP").toLowerCase(),
  /** The app's client ID and secret (Dev Dashboard → the app → Settings). */
  apiKey: () => required("SHOPIFY_API_KEY"),
  apiSecret: () => required("SHOPIFY_API_SECRET"),
  /** Where the app runs. Default: started by Playwright on localhost. */
  appUrl: () => process.env.E2E_APP_URL?.trim() || "http://localhost:3000",
  /** The receiving location's name, if the store has more than one. */
  location: () => process.env.ZEI_OPS_LOCATION?.trim() || undefined,
  /** A different name for this run's records (default: a timestamp). */
  runId: () => process.env.E2E_RUN_ID?.trim() || new Date().toISOString().replace(/\D/g, "").slice(2, 14),
};

/** The staff member the tests sign in as. It shows in every record they make. */
export const robot = {
  userId: 990000000001,
  firstName: "E2E",
  lastName: "Robot",
  name: "E2E Robot",
  email: "e2e-robot@example.com",
};

export const API_VERSION = "2026-10";
