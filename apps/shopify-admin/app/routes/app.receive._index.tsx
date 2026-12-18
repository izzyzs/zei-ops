import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { listReceipts, loadDistributors, receivedSoFar } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";

/**
 * Receive stock, flow step 1: open invoices first, each with Continue, so a
 * delivery that's already open is picked rather than typed again (Dec 18);
 * below them, Open invoice for a new delivery; then closed ones by
 * distributor. A closed invoice still opens and can be changed; changes are
 * logged (C5).
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const [distributors, open, closed] = await Promise.all([
    loadDistributors(graphql),
    listReceipts(graphql, "open"),
    listReceipts(graphql, "closed", 100),
  ]);
  const names = new Map(distributors.map((d) => [d.handle, d.name]));
  const openRows = await Promise.all(
    open.map(async (r) => ({
      handle: r.handle,
      distributor: names.get(r.distributorHandle) ?? r.distributorHandle,
      invoiceNumber: r.invoiceNumber,
      invoiceDate: r.invoiceDate,
      startedAt: r.startedAt,
      startedBy: r.startedBy,
      ...(await receivedSoFar(graphql, r)),
    })),
  );
  const closedRows = closed
    .map((r) => ({
      handle: r.handle,
      distributor: names.get(r.distributorHandle) ?? r.distributorHandle,
      invoiceNumber: r.invoiceNumber,
      date: r.invoiceDate,
    }))
    .sort((a, b) => a.distributor.localeCompare(b.distributor) || b.date.localeCompare(a.date));
  return { open: openRows, closed: closedRows };
};

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export default function ReceiveStock() {
  const { open, closed } = useLoaderData<typeof loader>();
  return (
    <s-page heading="Receive stock">
      <s-section heading="Open invoices">
        {open.length ? (
          <s-paragraph>Still receiving one of these? Press Continue. Don't open it again, or a typo can start a second invoice.</s-paragraph>
        ) : null}
        {open.length ? (
          <table className="zei-list" style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
                <th>Distributor</th>
                <th>Invoice</th>
                <th>Invoice date</th>
                <th>Opened</th>
                <th>By</th>
                <th style={{ textAlign: "right" }}>Products · units</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {open.map((r) => (
                <tr key={r.handle} style={{ borderBottom: "1px solid #eee" }}>
                  <td style={{ padding: "10px 14px 10px 0" }}>{r.distributor}</td>
                  <td>
                    <s-link href={`/app/receive/${r.handle}`}>INV {r.invoiceNumber}</s-link>
                  </td>
                  <td>{r.invoiceDate}</td>
                  <td>{when(r.startedAt)}</td>
                  <td>{r.startedBy}</td>
                  <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {r.products} · {r.units}
                  </td>
                  <td style={{ textAlign: "right", paddingLeft: 14 }}>
                    <s-button href={`/app/receive/${r.handle}`}>Continue</s-button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <s-paragraph>No open invoices.</s-paragraph>
        )}
      </s-section>
      <s-section heading="New delivery">
        <s-paragraph>
          {open.length ? "Only for a delivery that isn't in the list above. " : ""}After the delivery stamp and the first scan on paper, open its
          invoice.
        </s-paragraph>
        <s-button variant={open.length ? "secondary" : "primary"} href="/app/receive/new">
          Open invoice
        </s-button>
      </s-section>
      <s-section heading="Closed invoices">
        {closed.length ? (
          <s-unordered-list>
            {closed.map((r) => (
              <s-list-item key={r.handle}>
                <s-link href={`/app/receive/${r.handle}`}>
                  {r.distributor} · INV {r.invoiceNumber} · {r.date}
                </s-link>
              </s-list-item>
            ))}
          </s-unordered-list>
        ) : (
          <s-paragraph>None yet.</s-paragraph>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
