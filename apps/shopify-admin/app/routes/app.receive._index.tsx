import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { checkedLineCount, listReceipts, loadDistributors } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";

/** Receive stock, flow step 1: open receipts to keep counting, finished ones by distributor. */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const [distributors, open, finished] = await Promise.all([
    loadDistributors(graphql),
    listReceipts(graphql, "open"),
    listReceipts(graphql, "finished", 100),
  ]);
  const names = new Map(distributors.map((d) => [d.handle, d.name]));
  const countable = (r: (typeof open)[number]) => r.lines.filter((l) => l.itemId && l.quantityInvoiced > 0).length;
  const openRows = await Promise.all(
    open.map(async (r) => ({
      handle: r.handle,
      distributor: names.get(r.distributorHandle) ?? r.distributorHandle,
      invoiceNumber: r.invoiceNumber,
      startedAt: r.startedAt,
      startedBy: r.startedBy,
      checked: await checkedLineCount(graphql, r),
      lines: countable(r),
    })),
  );
  const finishedRows = finished
    .map((r) => ({
      handle: r.handle,
      distributor: names.get(r.distributorHandle) ?? r.distributorHandle,
      invoiceNumber: r.invoiceNumber,
      date: r.finishedAt?.slice(0, 10) ?? r.invoiceDate ?? "",
    }))
    .sort((a, b) => a.distributor.localeCompare(b.distributor) || b.date.localeCompare(a.date));
  return { open: openRows, finished: finishedRows };
};

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export default function ReceiveStock() {
  const { open, finished } = useLoaderData<typeof loader>();
  return (
    <s-page heading="Receive stock">
      <s-button slot="primary-action" variant="primary" href="/app/receive/new">
        Start receipt
      </s-button>
      <s-section heading="Open receipts">
        {open.length ? (
          <table className="zei-list" style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
                <th>Distributor</th>
                <th>Invoice</th>
                <th>Started</th>
                <th>By</th>
                <th style={{ textAlign: "right" }}>Lines checked</th>
              </tr>
            </thead>
            <tbody>
              {open.map((r) => (
                <tr key={r.handle} style={{ borderBottom: "1px solid #eee" }}>
                  <td style={{ padding: "10px 14px 10px 0" }}>{r.distributor}</td>
                  <td>
                    <Link to={`/app/receive/${r.handle}`}>INV {r.invoiceNumber}</Link>
                  </td>
                  <td>{when(r.startedAt)}</td>
                  <td>{r.startedBy}</td>
                  <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {r.checked} of {r.lines}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <s-paragraph>No open receipts. Press Start receipt when a delivery arrives.</s-paragraph>
        )}
      </s-section>
      <s-section heading="Finished receipts">
        {finished.length ? (
          <s-unordered-list>
            {finished.map((r) => (
              <s-list-item key={r.handle}>
                <Link to={`/app/receive/${r.handle}`}>
                  {r.distributor} · INV {r.invoiceNumber}
                </Link>{" "}
                · {r.date}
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
