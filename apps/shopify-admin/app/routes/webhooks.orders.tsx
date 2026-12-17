import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";
import { pullSales } from "../ledger.server";

/**
 * Orders and refunds webhooks (orders/updated, orders/cancelled,
 * refunds/create). They carry no data the ledger uses: each one only starts
 * the bookmark pull sooner, which reads the orders from the Admin API itself
 * and applies each sale and return once (L3). Shopify gets its 200 at once;
 * the pull runs after.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, admin } = await authenticate.webhook(request);
  if (admin) {
    void pullSales(shop, adminGraphql(admin)).catch((e) => console.error(`Sales pull after ${topic} for ${shop} failed`, e));
  }
  return new Response();
};
