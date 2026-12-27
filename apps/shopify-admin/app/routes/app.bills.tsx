import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { setReceiptPaid } from "@zei-ops/adapter-shopify";
import { loadBills } from "../bills.server";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore, staffName } from "../zei.server";

/** Bills to pay: invoices received in the app that nobody has marked paid, by the week they are due. The app pays nothing itself. */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  return loadBills(session.shop, adminGraphql(admin));
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  try {
    assertWritableStore(session.shop);
    await setReceiptPaid(adminGraphql(admin), String(form.get("handle") ?? ""), form.get("paid") === "yes" ? { at: new Date().toISOString(), by: staffName(session) } : null);
    return { ok: true as const };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
};

const money = (v: string) => `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const row = { display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", padding: "10px 0", borderBottom: "1px solid #eee" } as const;
const small = { fontSize: 12, color: "#616161" } as const;

/** Each button has its own request, so several bills can be marked one after another. */
function PaidButton({ handle, paid, label }: { handle: string; paid: boolean; label: string }) {
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  return (
    <span>
      <s-button accessibilityLabel={label} disabled={busy} loading={busy} onClick={() => fetcher.submit({ handle, paid: paid ? "yes" : "no" }, { method: "post" })}>
        {paid ? "Paid" : "Not paid"}
      </s-button>
      {fetcher.data && !fetcher.data.ok ? <div style={{ ...small, color: "#8e1f0b" }}>{fetcher.data.error}</div> : null}
    </span>
  );
}

export default function BillsPage() {
  const { groups, total, names, paid, upfront } = useLoaderData<typeof loader>();
  return (
    <s-page heading="Bills to pay">
      <s-section heading={groups.length ? `${money(total)} not paid yet` : "Nothing to pay"}>
        <s-paragraph>
          Invoices received in the app that nobody has marked paid. Press Paid once you have paid one. Nothing is paid from here.
          {upfront.length ? ` Not listed, because they are paid upfront or on delivery: ${upfront.join(", ")}.` : ""}
        </s-paragraph>
      </s-section>
      {groups.map((g) => (
        <s-section key={g.from ?? g.kind} heading={`${g.kind === "overdue" ? "Overdue" : g.kind === "week" ? `Due ${day(g.from!)} to ${day(g.to!)}` : "No due date"}: ${money(g.total)}`}>
          {g.kind === "unknown" ? (
            <s-paragraph>
              Add these distributors' days to pay on <s-link href="/app/distributors">Distributors</s-link> to see when they are due.
            </s-paragraph>
          ) : null}
          {g.bills.map((b) => (
            <div key={b.receiptHandle} style={row}>
              <div style={{ flex: 1, minWidth: 200 }}>
                <div style={{ fontWeight: 600 }}>
                  {names[b.distributorHandle] ?? b.distributorHandle} · <s-link href={`/app/receive/${b.receiptHandle}`}>INV {b.invoiceNumber}</s-link>
                </div>
                <div style={small}>
                  Invoice date {day(b.invoiceDate)}
                  {b.due ? ` · due ${day(b.due)}` : ""}
                  {b.open ? " · still being received, so the amount can change" : ""}
                </div>
              </div>
              <div style={{ fontVariantNumeric: "tabular-nums" }}>{money(b.amount)}</div>
              <PaidButton handle={b.receiptHandle} paid label={`Mark invoice ${b.invoiceNumber} paid`} />
            </div>
          ))}
        </s-section>
      ))}
      {paid.length ? (
        <s-section heading="Marked paid lately">
          {paid.map((p) => (
            <div key={p.handle} style={row}>
              <div style={{ flex: 1, minWidth: 200 }}>
                {p.distributor} · INV {p.invoiceNumber}
                <div style={small}>
                  Marked paid {day(p.paidDay)}
                  {p.paidBy ? ` by ${p.paidBy}` : ""}
                </div>
              </div>
              <PaidButton handle={p.handle} paid={false} label={`Mark invoice ${p.invoiceNumber} not paid`} />
            </div>
          ))}
        </s-section>
      ) : null}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
