import { useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { receiptHandle } from "@zei-ops/core";
import { getReceipt, loadDistributors, uploadFile } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore, staffName } from "../zei.server";
import { openInvoiceFor } from "../receiving.server";

/**
 * Open invoice (Receive stock, flow step 2). After the delivery stamp and
 * the first scan are done on paper: pick the distributor, type the invoice
 * number and date, and optionally attach the first-scan PDF. Saves an open
 * receipt and nothing else (R6). If the invoice already has one, that one
 * opens as it is, open or closed (C5).
 */

const MAX_SCAN_BYTES = 20 * 1024 * 1024;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const distributors = await loadDistributors(adminGraphql(admin));
  return {
    distributors: distributors.map(({ handle, name }) => ({ handle, name })).sort((a, b) => a.name.localeCompare(b.name)),
    staff: staffName(session),
  };
};

const text = (form: FormData, key: string) => String(form.get(key) ?? "").trim();

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session, redirect } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  try {
    assertWritableStore(session.shop);
    const form = await request.formData();
    const distributorHandle = text(form, "distributor");
    const invoiceNumber = text(form, "invoiceNumber");
    if (!distributorHandle) throw new Error("Pick the distributor.");
    if (!invoiceNumber) throw new Error("Type the invoice number.");
    let handle: string;
    try {
      handle = receiptHandle(distributorHandle, invoiceNumber);
    } catch {
      throw new Error("Type an invoice number with at least one letter or digit.");
    }
    // The same invoice has one receipt: if it exists, open it and upload nothing.
    if (await getReceipt(graphql, handle)) return redirect(`/app/receive/${handle}?existed=1`);

    const scan = form.get("firstScan");
    let firstScanFile: string | undefined;
    if (scan instanceof File && scan.size > 0) {
      if (scan.type !== "application/pdf") throw new Error("The first scan must be a PDF.");
      if (scan.size > MAX_SCAN_BYTES) throw new Error("The first scan is over 20 MB.");
      firstScanFile = await uploadFile(graphql, { filename: scan.name, mimeType: scan.type, data: scan });
    }
    const result = await openInvoiceFor(graphql, session.shop, staffName(session), {
      distributorHandle,
      invoiceNumber,
      invoiceDate: text(form, "invoiceDate"),
      firstScanFile,
    });
    return redirect(`/app/receive/${result.receipt.handle}${result.existed ? "?existed=1" : ""}`);
  } catch (e) {
    if (e instanceof Response) throw e;
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local

export default function OpenInvoice() {
  const { distributors, staff } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [distributor, setDistributor] = useState("");
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [invoiceDate, setInvoiceDate] = useState(today());
  const [scan, setScan] = useState<File | null>(null);
  const busy = fetcher.state !== "idle";
  const error = fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;
  const ready = !!distributor && !!invoiceNumber.trim() && /^\d{4}-\d{2}-\d{2}$/.test(invoiceDate) && !!staff;

  function submit() {
    const form = new FormData();
    form.set("distributor", distributor);
    form.set("invoiceNumber", invoiceNumber);
    form.set("invoiceDate", invoiceDate);
    if (scan) form.set("firstScan", scan);
    fetcher.submit(form, { method: "post", encType: "multipart/form-data" });
  }

  const field = { display: "flex", flexDirection: "column", gap: 4, fontSize: 13 } as const;
  const input = { fontSize: 15, padding: "6px 8px" } as const;

  return (
    <s-page heading="Open invoice">
      <s-link slot="breadcrumb-actions" href="/app/receive">
        Receive stock
      </s-link>
      <s-section>
        <s-paragraph>
          Do the delivery stamp and the first scan on paper as usual, then open the invoice here. Products are scanned into it on the next
          page. If this invoice was already opened, it opens again instead of a new one.
        </s-paragraph>
        {!staff ? (
          <s-banner tone="warning">Your Shopify sign-in didn't give a staff name, so an invoice can't be opened. Reload the app.</s-banner>
        ) : null}
        {!distributors.length ? (
          <s-banner tone="warning">No distributors yet. Add one under Content → Metaobjects → Distributor, or import an invoice first.</s-banner>
        ) : null}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (ready && !busy) submit();
          }}
          style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 16, marginTop: 12 }}
        >
          <label style={field}>
            Distributor
            <select value={distributor} onChange={(e) => setDistributor(e.target.value)} style={input} autoFocus>
              <option value="">Pick one…</option>
              {distributors.map((d) => (
                <option key={d.handle} value={d.handle}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <label style={field}>
            Invoice number
            <input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} style={input} />
          </label>
          <label style={field}>
            Invoice date
            <input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} style={input} />
          </label>
          <label style={field}>
            First scan (PDF, optional)
            <input type="file" accept="application/pdf" onChange={(e) => setScan(e.target.files?.[0] ?? null)} />
          </label>
          <button type="submit" hidden />
        </form>
        <div style={{ marginTop: 16, display: "flex", gap: 12, alignItems: "center" }}>
          <s-button variant="primary" onClick={submit} disabled={!ready || busy}>
            {busy ? "Opening…" : "Open invoice"}
          </s-button>
          <span style={{ fontSize: 12, color: "#616161" }}>Opened by {staff || "?"}, with the time.</span>
        </div>
        {error ? <s-banner tone="critical">{error}</s-banner> : null}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
