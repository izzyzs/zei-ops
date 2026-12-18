import { useMemo, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { receiptHandle, similarInvoices } from "@zei-ops/core";
import { getReceipt, listReceipts, loadDistributors, uploadFile } from "@zei-ops/adapter-shopify";
import type { AdminGraphql } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore, staffName } from "../zei.server";
import { openInvoiceFor } from "../receiving.server";

/**
 * Open invoice (Receive stock, flow step 2). After the delivery stamp and
 * the first scan are done on paper: pick the distributor, type the invoice
 * number and date, and optionally attach the first-scan PDF. Saves an open
 * receipt and nothing else (R6). If the invoice already has one, that one
 * opens as it is, open or closed (C5). Open invoices are listed first with
 * Continue, and a number that looks like one of the distributor's existing
 * invoices (a likely typo) must be confirmed as a different invoice before
 * it opens (decided Dec 18).
 */

const MAX_SCAN_BYTES = 20 * 1024 * 1024;

/** Open invoices, then recent closed ones: what a new invoice number is checked against. */
async function existingInvoices(graphql: AdminGraphql) {
  const [open, closed] = await Promise.all([listReceipts(graphql, "open"), listReceipts(graphql, "closed", 250)]);
  return [...open, ...closed].map(({ handle, distributorHandle, invoiceNumber, invoiceDate, status, startedBy }) => ({
    handle,
    distributorHandle,
    invoiceNumber,
    invoiceDate,
    status,
    startedBy,
  }));
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const [distributors, existing] = await Promise.all([loadDistributors(graphql), existingInvoices(graphql)]);
  return {
    distributors: distributors.map(({ handle, name }) => ({ handle, name })).sort((a, b) => a.name.localeCompare(b.name)),
    existing,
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
    // A look-alike number is probably a typo for an invoice that's already open (Dec 18).
    if (text(form, "different") !== "1") {
      const alike = similarInvoices({ handle, distributorHandle, invoiceNumber }, await existingInvoices(graphql));
      if (alike.length) {
        throw new Error(
          `This looks like INV ${alike.map((r) => r.invoiceNumber).join(", INV ")}, already in the app. Continue that one, or tick "It's a different invoice".`,
        );
      }
    }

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
  const { distributors, existing, staff } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [distributor, setDistributor] = useState("");
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [invoiceDate, setInvoiceDate] = useState(today());
  const [scan, setScan] = useState<File | null>(null);
  const [different, setDifferent] = useState(false);
  const names = useMemo(() => new Map(distributors.map((d) => [d.handle, d.name])), [distributors]);
  const open = existing.filter((r) => r.status === "open");
  const typedHandle = useMemo(() => {
    try {
      return distributor && invoiceNumber.trim() ? receiptHandle(distributor, invoiceNumber) : "";
    } catch {
      return "";
    }
  }, [distributor, invoiceNumber]);
  const same = typedHandle ? existing.find((r) => r.handle === typedHandle) : undefined;
  // The exact same invoice just opens again, so look-alikes only matter for a new number.
  const alike = typedHandle && !same ? similarInvoices({ handle: typedHandle, distributorHandle: distributor, invoiceNumber }, existing) : [];
  const busy = fetcher.state !== "idle";
  const error = fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;
  const ready =
    !!distributor && !!invoiceNumber.trim() && /^\d{4}-\d{2}-\d{2}$/.test(invoiceDate) && !!staff && (!alike.length || different);

  function submit() {
    const form = new FormData();
    form.set("distributor", distributor);
    form.set("invoiceNumber", invoiceNumber);
    form.set("invoiceDate", invoiceDate);
    if (scan) form.set("firstScan", scan);
    if (alike.length && different) form.set("different", "1");
    fetcher.submit(form, { method: "post", encType: "multipart/form-data" });
  }

  const field = { display: "flex", flexDirection: "column", gap: 4, fontSize: 13 } as const;
  const input = { fontSize: 15, padding: "6px 8px" } as const;

  return (
    <s-page heading="Open invoice">
      <s-link slot="breadcrumb-actions" href="/app/receive">
        Receive stock
      </s-link>
      {open.length ? (
        <s-section heading="Already open">
          <s-paragraph>If the delivery is one of these, continue it instead of opening it again.</s-paragraph>
          <s-unordered-list>
            {open.map((r) => (
              <s-list-item key={r.handle}>
                <s-link href={`/app/receive/${r.handle}`}>
                  {names.get(r.distributorHandle) ?? r.distributorHandle} · INV {r.invoiceNumber} · {r.invoiceDate}
                </s-link>{" "}
                (opened by {r.startedBy})
              </s-list-item>
            ))}
          </s-unordered-list>
        </s-section>
      ) : null}
      <s-section heading="New invoice">
        <s-paragraph>
          Do the delivery stamp and the first scan on paper as usual, then open the invoice here. Products are scanned into it on the next
          page. If this invoice was already opened, it opens again instead of a new one.
        </s-paragraph>
        {!staff ? (
          <s-banner tone="warning">Your Shopify sign-in didn't give a staff name, so an invoice can't be opened. Reload the app.</s-banner>
        ) : null}
        {!distributors.length ? (
          <s-banner tone="warning">No distributors yet. Add one on the <s-link href="/app/distributors">Distributors</s-link> page first.</s-banner>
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
            <select
              value={distributor}
              onChange={(e) => {
                setDistributor(e.target.value);
                setDifferent(false);
              }}
              style={input}
              autoFocus
            >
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
            <input
              value={invoiceNumber}
              onChange={(e) => {
                setInvoiceNumber(e.target.value);
                setDifferent(false);
              }}
              style={input}
            />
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
        {same ? (
          <s-banner tone="info">
            INV {same.invoiceNumber} is already in the app ({same.status}).{" "}
            <s-link href={`/app/receive/${same.handle}`}>Open it</s-link>, or press Open invoice and it opens as it is.
          </s-banner>
        ) : null}
        {alike.length ? (
          <s-banner tone="warning">
            <div>
              This looks like an invoice that's already in the app. Check the number on the paper invoice:
              <ul style={{ margin: "6px 0" }}>
                {alike.map((r) => (
                  <li key={r.handle}>
                    <s-link href={`/app/receive/${r.handle}`}>
                      INV {r.invoiceNumber} · {r.invoiceDate}
                    </s-link>{" "}
                    ({r.status}, opened by {r.startedBy})
                  </li>
                ))}
              </ul>
              <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input type="checkbox" checked={different} onChange={(e) => setDifferent(e.target.checked)} />
                It's a different invoice. Open INV {invoiceNumber.trim()} as new.
              </label>
            </div>
          </s-banner>
        ) : null}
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
