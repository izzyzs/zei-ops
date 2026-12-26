import type { ActionFunctionArgs } from "react-router";
import { loadPurchaseOrder } from "../buildOrder.server";
import { purchaseOrderXlsx } from "../purchaseOrderFile";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";

/** POST: a saved order as an Excel purchase order. Only reads. */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const ask = (await request.json()) as { plan: string; name?: string; id?: string };
  const po = await loadPurchaseOrder(session.shop, adminGraphql(admin), String(ask.plan));
  return new Response(new Uint8Array(purchaseOrderXlsx(po, { name: String(ask.name ?? "").slice(0, 80), id: String(ask.id ?? "").slice(0, 20) })), {
    headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Cache-Control": "no-store" },
  });
};
