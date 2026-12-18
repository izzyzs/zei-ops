import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { applyProductWebhook } from "../requestForm.server";

/**
 * Products webhooks (products/create, products/update, products/delete):
 * keep the request form's catalog search copy current. Read-only towards the
 * store. A missed one is caught by the nightly full refresh.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);
  try {
    await applyProductWebhook(shop, String(topic), payload);
  } catch (e) {
    console.error(`Catalog copy update after ${topic} for ${shop} failed`, e);
  }
  return new Response();
};
