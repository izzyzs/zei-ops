import { createHmac, randomUUID } from "node:crypto";
import { env, robot } from "./env";

/**
 * A Shopify session token (ID token) for the test robot, signed with the
 * app's secret exactly as Shopify Admin signs the ones it gives the app
 * (HS256, aud = client ID, dest = the shop). The app checks these the same
 * way whoever made them, so the app's real sign-in code runs; only Shopify
 * Admin's own login page is skipped.
 */
export function sessionToken(ttlSeconds = 300): string {
  const shop = env.shop();
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: `https://${shop}/admin`,
    dest: `https://${shop}`,
    aud: env.apiKey(),
    sub: String(robot.userId),
    exp: now + ttlSeconds,
    nbf: now - 5,
    iat: now - 5,
    jti: randomUUID(),
    sid: `e2e-${randomUUID()}`,
  };
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64(header)}.${b64(payload)}`;
  const sig = createHmac("sha256", env.apiSecret()).update(unsigned).digest("base64url");
  return `${unsigned}.${sig}`;
}

/** The `host` param Shopify Admin adds to an embedded app's URL. */
export function hostParam(): string {
  const store = env.shop().replace(/\.myshopify\.com$/, "");
  return Buffer.from(`admin.shopify.com/store/${store}`).toString("base64url");
}

/** An app URL as Shopify Admin would load it in its iframe. */
export function embeddedUrl(path: string): string {
  const url = new URL(path, env.appUrl());
  url.searchParams.set("embedded", "1");
  url.searchParams.set("shop", env.shop());
  url.searchParams.set("host", hostParam());
  url.searchParams.set("id_token", sessionToken());
  return url.toString();
}
