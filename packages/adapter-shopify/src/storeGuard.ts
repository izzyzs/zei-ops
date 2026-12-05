/**
 * B2: the adapter refuses any store domain that is not on the allowlist set by
 * deployment config. With no allowlist, it refuses everything (fails closed).
 */
export function parseAllowlist(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

export function assertAllowedStore(shopDomain: string, allowlist: string[]): void {
  const shop = shopDomain.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) {
    throw new Error(`Not a myshopify.com domain: ${shopDomain}`);
  }
  if (!allowlist.includes(shop)) {
    throw new Error(`Store ${shop} is not on ZEI_OPS_ALLOWED_STORES`);
  }
}
