import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useFetcher, useLoaderData, useNavigation, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore } from "../zei.server";
import { loadMargins } from "../margins.server";
import { nightlyCheck, pullSales } from "../ledger.server";

/**
 * Margins (build step 5a): revenue and FIFO cost from the cost ledger, per
 * product and in total, for a date range in the store's time zone. Starts
 * when the ledger started reading sales; margins before that are in
 * Shopify's own profit report. Also shows the damaged/stolen catch-all,
 * units with no cost and the last nightly check.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const url = new URL(request.url);
  return loadMargins(session.shop, adminGraphql(admin), { from: url.searchParams.get("from"), to: url.searchParams.get("to") });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const { intent } = (await request.json()) as { intent: "pull" | "check" };
  try {
    // Both can write Cost per item, so allowlisted stores only (B2).
    assertWritableStore(session.shop);
    const graphql = adminGraphql(admin);
    if (intent === "pull") {
      const r = await pullSales(session.shop, graphql);
      return { ok: true as const, text: `Read ${r.orders} updated orders; ${r.applied} sales or returns were new.` };
    }
    const r = await nightlyCheck(session.shop, graphql);
    return { ok: true as const, text: `Checked ${r.products} products: ${r.mismatches} didn't match (${r.unitsBooked} units booked as unexplained).` };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, text: e instanceof Error ? e.message : String(e) };
  }
};

const small = { fontSize: 12, color: "#616161" } as const;
const num = { textAlign: "right", fontVariantNumeric: "tabular-nums" } as const;
const table = { width: "100%", borderCollapse: "collapse", fontSize: 13 } as const;
const head = { textAlign: "left", borderBottom: "1px solid #ddd" } as const;
const row = { borderBottom: "1px solid #eee" } as const;
const money = (s: string | null) => (s === null ? "–" : `${s.startsWith("-") ? "−" : ""}$${Number(s.replace("-", "")).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const pct = (margin: string, revenue: string) => (Number(revenue) === 0 ? "–" : `${((Number(margin) / Number(revenue)) * 100).toFixed(1)}%`);
const when = (iso: string, timeZone: string) => new Date(iso).toLocaleString(undefined, { timeZone, dateStyle: "medium", timeStyle: "short" });

export default function MarginsPage() {
  const d = useLoaderData<typeof loader>();
  const nav = useNavigation();
  const job = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  const [from, setFrom] = useState(d.from);
  const [to, setTo] = useState(d.to);
  useEffect(() => {
    setFrom(d.from);
    setTo(d.to);
  }, [d.from, d.to]);
  useEffect(() => {
    if (job.state === "idle" && job.data?.ok) revalidator.revalidate();
  }, [job.state, job.data]);

  const t = d.total;
  const lastCheck = d.lastCheck;
  const checkStale = !lastCheck || Date.now() - Date.parse(lastCheck.startedAt) > 36 * 3600 * 1000;

  return (
    <s-page heading="Margins">
      <s-section>
        <Form method="get" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <label>
            From <input type="date" name="from" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            to <input type="date" name="to" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <s-button type="submit">{nav.state !== "idle" ? "Loading…" : "Show"}</s-button>
          <span style={small}>Days are in the store's time zone ({d.timeZone}).</span>
        </Form>
        <div style={{ ...small, marginTop: 8 }}>
          {d.startedAt
            ? `FIFO margins start ${when(d.startedAt, d.timeZone)}, when the app started reading sales. For sales before that, use Shopify's own profit report (Analytics → Reports), which uses the cost saved on each sale.`
            : "The app hasn't read any sales yet. Press Read sales now, or wait for the next scheduled pull. Sales before the first pull are in Shopify's own profit report."}
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
          <s-button onClick={() => job.submit({ intent: "pull" }, { method: "post", encType: "application/json" })} disabled={job.state !== "idle"}>
            Read sales now
          </s-button>
          <s-button onClick={() => job.submit({ intent: "check" }, { method: "post", encType: "application/json" })} disabled={job.state !== "idle"}>
            Run the stock check now
          </s-button>
          {job.state !== "idle" ? <span style={small}>Working…</span> : null}
        </div>
        {job.data && job.state === "idle" ? <s-banner tone={job.data.ok ? "success" : "critical"}>{job.data.text}</s-banner> : null}
      </s-section>

      <s-section heading="Stock check">
        {lastCheck ? (
          <div style={{ fontSize: 13 }}>
            Last run {when(lastCheck.startedAt, d.timeZone)}
            {lastCheck.error
              ? `: failed (${lastCheck.error}).`
              : lastCheck.finishedAt
                ? `: ${lastCheck.products} products checked, ${lastCheck.mismatches} didn't match Shopify (${lastCheck.unitsBooked} units booked as unexplained).`
                : ": still running, or stopped before it finished."}
          </div>
        ) : (
          <div style={{ fontSize: 13 }}>The stock check hasn't run yet.</div>
        )}
        {checkStale ? <s-banner tone="warning">The stock check hasn't run in the last 36 hours, so edits made straight in Admin or POS may be missing below.</s-banner> : null}
      </s-section>

      <s-section heading="Totals">
        <table style={table}>
          <thead>
            <tr style={head}>
              <th style={num}>Units sold</th>
              <th style={num}>Revenue</th>
              <th style={num}>FIFO cost</th>
              <th style={num}>Margin</th>
              <th style={num}>Margin %</th>
            </tr>
          </thead>
          <tbody>
            <tr style={{ ...row, fontWeight: 600 }}>
              <td style={num}>{t.unitsSold}</td>
              <td style={num}>{money(t.revenue)}</td>
              <td style={num}>{money(t.cost)}</td>
              <td style={num}>{money(t.margin)}</td>
              <td style={num}>{pct(t.margin, t.revenue)}</td>
            </tr>
          </tbody>
        </table>
        {t.estimated ? (
          <div style={{ ...small, marginTop: 6 }}>
            * Some cost is estimated: units from before the app's lots (costed at the oldest lot's cost), or from lots with an estimated cost.
            {t.uncostedUnits ? ` ${t.uncostedUnits} units sold had no cost at all and count as $0.00.` : ""}
          </div>
        ) : null}
      </s-section>

      <s-section heading="By product">
        {d.lines.length === 0 ? (
          <div style={small}>No sales in this range.</div>
        ) : (
          <>
            <table style={table}>
              <thead>
                <tr style={head}>
                  <th>Product</th>
                  <th style={num}>Units</th>
                  <th style={num}>Revenue</th>
                  <th style={num}>FIFO cost</th>
                  <th style={num}>Margin</th>
                  <th style={num}>%</th>
                </tr>
              </thead>
              <tbody>
                {d.lines.map((l) => (
                  <tr key={l.itemId} style={row}>
                    <td>
                      {l.title}
                      {l.estimated ? " *" : ""}
                      {l.uncostedUnits ? <span style={small}> ({l.uncostedUnits} with no cost)</span> : null}
                    </td>
                    <td style={num}>{l.unitsSold}</td>
                    <td style={num}>{money(l.revenue)}</td>
                    <td style={num}>{money(l.cost)}</td>
                    <td style={num}>{money(l.margin)}</td>
                    <td style={num}>{pct(l.margin, l.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {d.shownLines > d.lines.length ? (
              <div style={{ ...small, marginTop: 6 }}>
                Showing the top {d.lines.length} of {d.shownLines} products by revenue. The totals cover all of them.
              </div>
            ) : null}
          </>
        )}
      </s-section>

      <s-section heading="Damaged, lost, stolen and unexplained">
        {d.losses.length === 0 ? (
          <div style={small}>None in this range.</div>
        ) : (
          <table style={table}>
            <thead>
              <tr style={head}>
                <th>Product</th>
                <th>Reason</th>
                <th style={num}>Units</th>
                <th style={num}>Cost</th>
              </tr>
            </thead>
            <tbody>
              {d.losses.map((l) => (
                <tr key={`${l.itemId}|${l.reason}`} style={row}>
                  <td>{l.title}</td>
                  <td>{l.reason || "unexplained"}</td>
                  <td style={num}>{l.units}</td>
                  <td style={num}>{money(l.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div style={{ ...small, marginTop: 6 }}>Unexplained means the stock check found the count changed outside the app (an edit in Admin or POS).</div>
      </s-section>

      <s-section heading="Units with no cost">
        {d.uncosted.length === 0 ? (
          <div style={small}>Every unit in the ledger has a cost.</div>
        ) : (
          <>
            <div style={{ ...small, marginBottom: 6 }}>
              These units are in stock with no cost yet (from before the app's lots, or found by a recount). A delivery with a cost gives them one.
            </div>
            <table style={table}>
              <tbody>
                {d.uncosted.map((u) => (
                  <tr key={u.itemId} style={row}>
                    <td>{u.title}</td>
                    <td style={num}>{u.units}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
