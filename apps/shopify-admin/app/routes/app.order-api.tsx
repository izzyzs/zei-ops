import type { ActionFunctionArgs } from "react-router";
import type { PlanStatus } from "@zei-ops/core";
import { PlanChanged } from "@zei-ops/adapter-shopify";
import { changeStatus, lookUpItems, OrderError, saveDraft, type SaveOrder } from "../buildOrder.server";
import { longJob } from "../longJob.server";
import { refreshSales } from "../salesHistory.server";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore } from "../zei.server";

/**
 * POST: what Build order's pages ask the server for, answered as plain JSON.
 * A route without a page, so a lost connection is an error the page can show
 * and retry, and a long answer can keep its connection open.
 */

export type OrderAsk =
  | { intent: "look-up"; distributor: string; code?: string; itemIds?: string[]; recentDays: number }
  | { intent: "save"; order: SaveOrder }
  | { intent: "status"; handle: string; version: string; to: PlanStatus; keepSentDate?: boolean }
  | { intent: "refresh-sales" };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const ask = (await request.json()) as OrderAsk;
  const answer = async (): Promise<object> => {
    switch (ask.intent) {
      case "look-up":
        return { items: await lookUpItems(session.shop, graphql, ask) };
      case "save":
        assertWritableStore(session.shop);
        return { saved: await saveDraft(graphql, ask.order) };
      case "status":
        assertWritableStore(session.shop);
        await changeStatus(session.shop, graphql, ask);
        return {};
      case "refresh-sales": {
        const r = await refreshSales(session.shop, graphql);
        if (r.kept) return { message: "These sales were loaded from a file, so the store's own orders weren't read." };
        return { message: `Sales read: ${r.orders.toLocaleString("en-US")} orders, ${r.items.toLocaleString("en-US")} products.` };
      }
      default:
        throw new Error("Unknown request.");
    }
  };
  return longJob(async () => {
    try {
      return Response.json({ ok: true, ...(await answer()) });
    } catch (e) {
      return Response.json({ ok: false, refused: e instanceof OrderError || e instanceof PlanChanged, error: e instanceof Error ? e.message : "That didn't work. Try again." });
    }
  });
};
