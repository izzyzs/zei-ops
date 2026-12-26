import type { ActionFunctionArgs } from "react-router";
import { lookUpItems } from "../buildOrder.server";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";

/** POST: one more product for an order, by code or variant id. Only reads. */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const ask = (await request.json()) as { distributor: string; code?: string; itemId?: string; recentDays: number };
  try {
    return Response.json({ ok: true, items: await lookUpItems(session.shop, adminGraphql(admin), ask) });
  } catch (e) {
    if (e instanceof Response) throw e;
    return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
};
