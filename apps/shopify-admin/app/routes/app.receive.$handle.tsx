import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { getReceipt, loadDistributors, variantTitles } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";

/**
 * One receipt: its delivery stamp, first scan and invoice lines. Read-only
 * for now; Price OK and counting come in the next build step.
 */

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const receipt = await getReceipt(graphql, params.handle ?? "");
  if (!receipt) throw new Response("No such receipt", { status: 404 });
  const [distributors, titles] = await Promise.all([
    loadDistributors(graphql),
    variantTitles(graphql, receipt.lines.flatMap((l) => (l.itemId ? [l.itemId] : []))),
  ]);
  const { id: _id, ...rest } = receipt;
  return {
    receipt: rest,
    distributor: distributors.find((d) => d.handle === receipt.distributorHandle)?.name ?? receipt.distributorHandle,
    titles: Object.fromEntries(titles),
    existed: new URL(request.url).searchParams.get("existed") === "1",
  };
};

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const cell = { padding: "8px 12px" } as const;
const num = { ...cell, textAlign: "right" } as const;

export default function ReceiptPage() {
  const { receipt: r, distributor, titles, existed } = useLoaderData<typeof loader>();
  const countable = r.lines.filter((l) => l.itemId && l.quantityInvoiced > 0);
  const pages = [...new Set(r.lines.map((l) => l.page ?? 0))].sort((a, b) => a - b);
  const stamp = r.stamp ?? {};

  return (
    <s-page heading={`${distributor} · INV ${r.invoiceNumber}`}>
      <s-link slot="breadcrumb-actions" href="/app/receive">
        Receive stock
      </s-link>
      {existed ? (
        <s-banner tone="info">
          This invoice was already started by {r.startedBy} on {when(r.startedAt)}, so its receipt opened instead of a new one.
        </s-banner>
      ) : null}
      <s-section heading={r.status === "open" ? "Open receipt" : "Finished receipt"}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 8, fontSize: 13 }}>
          <div>Invoice date: {r.invoiceDate ?? "—"}</div>
          <div>Invoice total: {r.invoiceTotal ? `$${r.invoiceTotal.amount}` : "—"}</div>
          <div>Boxes: {stamp.boxes ?? "—"}</div>
          <div>Delivered by: {stamp.deliveryService ?? "—"}</div>
          <div>Received at the door by: {stamp.receivedBy ?? "—"}</div>
          <div>Stamp date: {stamp.date ?? "—"}</div>
          <div>
            Started by {r.startedBy}, {when(r.startedAt)}
          </div>
          <div>
            First scan:{" "}
            {r.firstScanUrl ? (
              <a href={r.firstScanUrl} target="_blank" rel="noreferrer">
                Open PDF
              </a>
            ) : r.firstScanFile ? (
              "uploaded, still processing"
            ) : (
              "none"
            )}
          </div>
        </div>
        <s-paragraph>
          {countable.length} line{countable.length === 1 ? "" : "s"} to count. Price checks and counting with the scanner
          arrive in the next build step.
        </s-paragraph>
      </s-section>

      {pages.map((page) => (
        <s-section key={page} heading={page ? `Page ${page}` : "Lines"}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
                <th style={num}>Line</th>
                <th style={cell}>Code</th>
                <th style={cell}>Invoice description</th>
                <th style={cell}>Product</th>
                <th style={num}>Invoiced</th>
                <th style={num}>Price</th>
              </tr>
            </thead>
            <tbody>
              {r.lines
                .filter((l) => (l.page ?? 0) === page)
                .map((l) => {
                  const idle = !l.itemId || l.quantityInvoiced === 0;
                  return (
                    <tr key={l.lineNumber} style={{ borderBottom: "1px solid #eee", color: idle ? "#999" : undefined }}>
                      <td style={num}>{l.lineNumber}</td>
                      <td style={{ ...cell, fontFamily: "ui-monospace, monospace" }}>{l.vendorItemId ?? "—"}</td>
                      <td style={cell}>{l.description}</td>
                      <td style={cell}>
                        {l.itemId ? (titles[l.itemId] ?? `Variant ${l.itemId}`) : l.quantityInvoiced === 0 ? "Nothing shipped" : "Skipped"}
                      </td>
                      <td style={num}>{l.quantityInvoiced}</td>
                      <td style={num}>{l.price ?? "Not read"}</td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </s-section>
      ))}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
