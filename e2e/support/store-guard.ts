import { rawGql } from "./admin-api";
import { env } from "./env";

/**
 * Dev store first. Before any test runs, the store must be on the app's
 * allowlist (ZEI_OPS_ALLOWED_STORES, the same setting the app checks before
 * every write) AND Shopify itself must say it is a development store. A
 * misconfigured E2E_SHOP pointing at a live store stops here, before the
 * first write.
 */
export async function assertDevelopmentStore(): Promise<void> {
  const shop = env.shop();
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) {
    throw new Error(`E2E_SHOP must be a *.myshopify.com domain, got "${shop}".`);
  }
  const allowed = (process.env.ZEI_OPS_ALLOWED_STORES ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!allowed.includes(shop)) {
    throw new Error(`${shop} is not on ZEI_OPS_ALLOWED_STORES. The browser tests only run on an allowlisted development store.`);
  }
  const data = await rawGql<{ shop: { myshopifyDomain: string; plan: { partnerDevelopment: boolean; publicDisplayName: string } } }>(
    `#graphql
    query E2EStoreGuard { shop { myshopifyDomain plan { partnerDevelopment publicDisplayName } } }`,
  );
  if (data.shop.myshopifyDomain.toLowerCase() !== shop) {
    throw new Error(`The token is for ${data.shop.myshopifyDomain}, not ${shop}.`);
  }
  const { partnerDevelopment, publicDisplayName } = data.shop.plan;
  if (!partnerDevelopment) {
    throw new Error(`${shop} is on the "${publicDisplayName}" plan, not a development store. The browser tests refuse to run on it.`);
  }
}
