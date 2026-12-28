import { timingSafeEqual } from "node:crypto";
import { unauthenticated } from "./shopify.server";
import { freshGraphql } from "./longJob.server";
import { adminGraphql } from "./zei.server";

/**
 * The scheduled jobs (the hourly sales pull and the nightly check) are called
 * by a scheduler outside the app with `Authorization: Bearer
 * $ZEI_OPS_JOB_SECRET` and a body `{"shop": "<store>.myshopify.com"}`. They
 * use the shop's offline session, so no one has to be signed in. Without the
 * secret set, the job routes refuse every call.
 */
export async function jobContext(request: Request) {
  if (request.method !== "POST") throw new Response("Method not allowed", { status: 405 });
  const secret = process.env.ZEI_OPS_JOB_SECRET ?? "";
  const given = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (!secret || a.length !== b.length || !timingSafeEqual(a, b)) throw new Response("Unauthorized", { status: 401 });
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const shop = typeof body.shop === "string" ? body.shop.trim() : "";
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) throw new Response("Bad shop", { status: 400 });
  return { shop, body, graphql: await freshGraphql(async () => adminGraphql((await unauthenticated.admin(shop)).admin)) };
}
