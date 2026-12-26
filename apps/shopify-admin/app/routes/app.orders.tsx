import { useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { ON_ORDER_DAYS } from "@zei-ops/core";
import { loadOrders } from "../buildOrder.server";
import { longJob } from "../longJob.server";
import { refreshSales, salesRefreshRunning } from "../salesHistory.server";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";

/** Orders: start an order with a distributor, and every saved one. */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  return { ...(await loadOrders(session.shop, adminGraphql(admin))), refreshing: salesRefreshRunning(session.shop), now: new Date().toISOString() };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  // Held open until done, so the host doesn't stop the app half way.
  return longJob(async () => {
    try {
      const r = await refreshSales(session.shop, adminGraphql(admin));
      return Response.json({ ok: true, message: `Sales read: ${r.orders.toLocaleString("en-US")} orders, ${r.items.toLocaleString("en-US")} products.` });
    } catch (e) {
      return Response.json({ ok: false, message: e instanceof Error ? e.message : String(e) });
    }
  });
};

const day = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const STATUS = { draft: "Draft", sent: "On order", received: "Received", cancelled: "Cancelled" } as const;
const small = { fontSize: 12, color: "#616161" } as const;
const DAY_MS = 86_400_000;

export default function OrdersPage() {
  const { plans, distributors, sales, refreshing, now } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const opening = useNavigation().state !== "idle";
  const refresh = useFetcher<{ ok: boolean; message: string }>();
  const [distributor, setDistributor] = useState("");
  const reading = refresh.state !== "idle" || refreshing;
  const span = sales?.firstDay ? Math.round((Date.parse(sales.throughDay) - Date.parse(sales.firstDay)) / DAY_MS) : 0;
  return (
    <s-page heading="Build order">
      <s-section heading="Start an order">
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <select value={distributor} onChange={(e) => setDistributor(e.target.value)} aria-label="Distributor" style={{ fontSize: 16, padding: "8px 10px", minWidth: 220 }}>
            <option value="">Pick a distributor</option>
            {distributors.map((d) => (
              <option key={d.handle} value={d.handle}>
                {d.name}
              </option>
            ))}
          </select>
          <s-button variant="primary" loading={opening} disabled={!distributor || opening} onClick={() => navigate(`/app/order?distributor=${encodeURIComponent(distributor)}`)}>
            Start
          </s-button>
          {opening ? <span style={small}>Reading stock and prices. This can take up to a minute.</span> : null}
        </div>
        <div style={{ ...small, marginTop: 12 }}>
          {sales ? `Sales are counted through ${day(sales.throughDay)}${sales.firstDay ? `, going back to ${day(sales.firstDay)}` : ""}.` : "Sales haven't been read yet."}{" "}
          <s-button variant="tertiary" loading={reading} disabled={reading} onClick={() => refresh.submit({}, { method: "post" })}>
            Refresh sales
          </s-button>
          {reading ? " Reading a year of orders. This can take several minutes; keep this page open." : ""}
        </div>
        {refresh.data ? <s-banner tone={refresh.data.ok ? "success" : "critical"}>{refresh.data.message}</s-banner> : null}
        {sales && span < 330 ? (
          <s-banner tone="warning">Shopify gave only {span} days of sales, so an item that sold earlier in the year won't show under "Bring back?".</s-banner>
        ) : null}
      </s-section>
      <s-section heading="Saved orders">
        {plans.length === 0 ? <s-paragraph>No orders yet.</s-paragraph> : null}
        {plans.map((p) => {
          const age = p.status === "sent" && p.sentAt ? Math.floor((Date.parse(now) - Date.parse(p.sentAt)) / DAY_MS) : null;
          return (
            <div key={p.handle} style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", padding: "10px 0", borderBottom: "1px solid #eee" }}>
              <div style={{ flex: 1, minWidth: 200 }}>
                <div style={{ fontWeight: 600 }}>
                  {p.distributor} · {day(p.plannedDate)}
                </div>
                <div style={small}>
                  {STATUS[p.status]}
                  {p.sentDay && p.status !== "draft" ? `, sent ${day(p.sentDay)}` : ""} · {p.lines} line{p.lines === 1 ? "" : "s"}
                  {age !== null && age > ON_ORDER_DAYS ? ` · that is ${age} days ago, so it no longer counts as on order. Mark it received or cancelled.` : ""}
                </div>
              </div>
              {p.status === "draft" ? <s-button onClick={() => navigate(`/app/order?plan=${encodeURIComponent(p.handle)}`)}>Edit</s-button> : null}
              <s-button onClick={() => navigate(`/app/purchase-order?plan=${encodeURIComponent(p.handle)}`)}>Open</s-button>
            </div>
          );
        })}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
