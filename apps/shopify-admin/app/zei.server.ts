import { assertAllowedStore, parseAllowlist, type AdminGraphql } from "@zei-ops/adapter-shopify";

type AdminContext = { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> };

/** The adapter's GraphQL caller, from the session's Admin API client. */
export function adminGraphql(admin: AdminContext): AdminGraphql {
  return async (query, variables) => {
    const res = await admin.graphql(query, { variables });
    const body = (await res.json()) as { data?: unknown; errors?: { message: string }[] };
    if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
    return body.data;
  };
}

/**
 * B2: every write goes through here first. The allowlist comes only from the
 * deployment's environment (ZEI_OPS_ALLOWED_STORES), so an unlisted store,
 * or a missing setting, refuses the write.
 */
export function assertWritableStore(shop: string): void {
  assertAllowedStore(shop, parseAllowlist(process.env.ZEI_OPS_ALLOWED_STORES));
}
