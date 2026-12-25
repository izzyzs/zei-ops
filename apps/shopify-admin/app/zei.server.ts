import { assertAllowedStore, parseAllowlist, type AdminGraphql } from "@zei-ops/adapter-shopify";
import type { InvoiceResult } from "@zei-ops/core";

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

/** An extracted invoice file (ExtractionResult version 1), checked enough to review. */
export function parseInvoice(text: string): InvoiceResult {
  const data = JSON.parse(text);
  if (data?.schema_version !== "1" || !Array.isArray(data.lines) || !data.header || !data.checks) {
    throw new Error("This isn't an extracted invoice file (ExtractionResult version 1).");
  }
  return { ...data, adjustments: data.adjustments ?? [] };
}

type SessionUser = { onlineAccessInfo?: { associated_user?: { first_name?: string; last_name?: string; email?: string } } };

/**
 * The signed-in staff member's name, which stands in for signatures and
 * initials at receiving. Empty when the session carries no user.
 */
export function staffName(session: SessionUser): string {
  const u = session.onlineAccessInfo?.associated_user;
  if (!u) return "";
  return [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || u.email || "";
}

/** Receiving config from the deployment's environment. */
export const receivingConfig = {
  /** The location receiving changes stock at, by id or name. Empty: the store's only location. */
  location: () => process.env.ZEI_OPS_LOCATION || undefined,
  /**
   * Sales channels a product made by Quick add is published to, by name or id,
   * comma-separated (e.g. "Online Store,Point of Sale"). "*" is every channel
   * and "-Name" leaves one out (e.g. "*,-Online Store"). Empty: not published.
   */
  publications: () =>
    (process.env.ZEI_OPS_PUBLICATIONS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
};
