import { API_VERSION, env } from "./env";

/**
 * The tests' own line to the Admin API. It never goes through the app or its
 * adapter, so what it reads is what Shopify really holds, not what the app
 * thinks it saved. The token comes from the client credentials grant, which
 * works for an app and a store in the same Dev Dashboard organization.
 */

let cached: { token: string; scope: string; until: number } | null = null;

export async function accessToken(): Promise<{ token: string; scope: string }> {
  if (cached && cached.until > Date.now()) return cached;
  const res = await fetch(`https://${env.shop()}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.apiKey(),
      client_secret: env.apiSecret(),
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; scope?: string; expires_in?: number; error?: string };
  if (!res.ok || !body.access_token) {
    throw new Error(
      `Shopify refused the client credentials grant (${res.status} ${body.error ?? ""}). The app and the store must be in the same Dev Dashboard organization, and the app installed on the store.`,
    );
  }
  cached = {
    token: body.access_token,
    scope: body.scope ?? "",
    // Shopify gives 24 hours; refresh an hour early.
    until: Date.now() + Math.max(0, (body.expires_in ?? 86399) - 3600) * 1000,
  };
  return cached;
}

let guard: Promise<void> | null = null;

/**
 * Any GraphQL call. Before the first mutation of the process, the dev-store
 * guard runs (store-guard.ts), so no test write can skip it, whichever
 * Playwright project or flags started the run.
 */
export async function gql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  if (/^\s*(#graphql\s*)?mutation\b/.test(query)) {
    guard ??= import("./store-guard").then((m) => m.assertDevelopmentStore());
    await guard;
  }
  return rawGql<T>(query, variables);
}

/** A GraphQL call with no guard: only for reads, and for the guard itself. */
export async function rawGql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const { token } = await accessToken();
  const res = await fetch(`https://${env.shop()}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Admin API ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { data?: T; errors?: { message: string }[] };
  if (body.errors?.length) throw new Error(`Admin API: ${body.errors.map((e) => e.message).join("; ")}`);
  return body.data as T;
}

/** Throws on mutation userErrors. */
export function noUserErrors(payload: { userErrors?: { field?: string[] | null; message: string }[] } | null | undefined, what: string) {
  if (!payload) throw new Error(`${what}: no payload`);
  if (payload.userErrors?.length) {
    throw new Error(`${what}: ${payload.userErrors.map((e) => `${e.field?.join(".") ?? ""} ${e.message}`).join("; ")}`);
  }
}
