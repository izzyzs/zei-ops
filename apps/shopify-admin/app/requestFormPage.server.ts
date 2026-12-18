import { requestFormWriter } from "@zei-ops/adapter-shopify";
import { requestFormHandler } from "@zei-ops/request-form";
import { unauthenticated } from "./shopify.server";
import { adminGraphql, assertWritableStore } from "./zei.server";
import { catalogFor, links, phoneCookieKey, staffFor } from "./requestForm.server";

/**
 * The request form's handler, wired to the app's database and the shop's
 * offline Admin session. Writes go only through the adapter's request-form
 * writer (Q1), after the store allowlist check (B2).
 */
export const formHandler = () =>
  requestFormHandler({
    links: links(),
    staff: staffFor,
    catalog: catalogFor,
    assertWritable: assertWritableStore,
    writer: async (shop) => requestFormWriter(adminGraphql((await unauthenticated.admin(shop)).admin)),
    cookieKey: phoneCookieKey(),
    secureCookie: (process.env.SHOPIFY_APP_URL ?? "").startsWith("https://"),
  });
