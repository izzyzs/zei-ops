import { useEffect, useMemo, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { planReceipt, reviewInvoice, startReceipt, type InvoiceResult, type ReviewRow } from "@zei-ops/core";
import { loadCatalogForVendor, loadDistributors, loadOffers, receiptStore, uploadFile } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore, parseInvoice, staffName } from "../zei.server";
import { LineReview, SKIP, type Picked } from "../components/LineReview";

/**
 * Start receipt (Receive stock, flow step 2): the delivery stamp, the first
 * scan and the invoice as read, reviewed line by line like Import invoice
 * (O5). Saves one open receipt with its lines and nothing else: no lots,
 * counts, offers or stock.
 */

const MAX_SCAN_BYTES = 20 * 1024 * 1024;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const distributors = await loadDistributors(adminGraphql(admin));
  return {
    distributors: distributors.map(({ handle, name }) => ({ handle, name })),
    staff: staffName(session),
  };
};

const text = (form: FormData, key: string) => String(form.get(key) ?? "").trim();

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session, redirect } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const form = await request.formData();
  const intent = text(form, "intent");
  try {
    const invoice = parseInvoice(text(form, "invoice"));
    const distributor = (await loadDistributors(graphql)).find((d) => d.handle === text(form, "distributor"));
    if (!distributor) throw new Error("Pick a distributor first.");

    if (intent === "review") {
      const [catalog, existing] = await Promise.all([loadCatalogForVendor(graphql, distributor.name), loadOffers(graphql, distributor)]);
      const known = [...existing.values()].flatMap((o) =>
        o.vendorItemId ? [{ itemId: o.itemId, distributorHandle: o.distributorHandle, vendorItemId: o.vendorItemId }] : [],
      );
      return { intent, invoice, rows: reviewInvoice(invoice, distributor.handle, catalog, known), catalogSize: catalog.length };
    }

    if (intent === "start") {
      assertWritableStore(session.shop);
      const boxes = text(form, "boxes");
      const plan = planReceipt({
        invoice,
        distributorHandle: distributor.handle,
        invoiceNumber: text(form, "invoiceNumber"),
        invoiceDate: text(form, "invoiceDate") || null,
        decisions: JSON.parse(text(form, "decisions")),
        quantities: JSON.parse(text(form, "quantities") || "{}"),
        totalsConfirmed: text(form, "totalsConfirmed") === "true",
        stamp: {
          boxes: boxes === "" ? undefined : Number(boxes),
          deliveryService: text(form, "deliveryService") || undefined,
          receivedBy: text(form, "receivedBy") || undefined,
          date: text(form, "stampDate") || undefined,
        },
        startedBy: staffName(session),
        startedAt: new Date().toISOString(),
      });
      if (!plan.ok) return { intent, error: plan.blockers.join(" ") };

      const store = receiptStore(graphql, distributor);
      const path = `/app/receive/${plan.receipt.handle}`;
      // The same invoice has one receipt: open it, and upload nothing.
      if (await store.getReceipt(plan.receipt.handle)) return redirect(`${path}?existed=1`);

      const scan = form.get("firstScan");
      let firstScanFile: string | undefined;
      if (scan instanceof File && scan.size > 0) {
        if (scan.type !== "application/pdf") throw new Error("The first scan must be a PDF.");
        if (scan.size > MAX_SCAN_BYTES) throw new Error("The first scan is over 20 MB.");
        firstScanFile = await uploadFile(graphql, { filename: scan.name, mimeType: scan.type, data: scan });
      }
      const result = await startReceipt(store, { ...plan.receipt, firstScanFile });
      return redirect(result.existed ? `${path}?existed=1` : path);
    }
    throw new Error(`Unknown action ${intent}`);
  } catch (e) {
    if (e instanceof Response) throw e;
    return { intent, error: e instanceof Error ? e.message : String(e) };
  }
};

const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local

/** Picks the distributor whose name the reader found on the invoice, if any. */
function guessDistributor(read: string | null | undefined, list: { handle: string; name: string }[]): string | null {
  const r = read?.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!r) return null;
  const hit = list.find((d) => {
    const n = d.name.toLowerCase().replace(/[^a-z0-9]/g, "");
    return n && (r.includes(n) || n.includes(r));
  });
  return hit?.handle ?? null;
}

export default function StartReceipt() {
  const { distributors, staff } = useLoaderData<typeof loader>();
  const review = useFetcher<typeof action>();
  const start = useFetcher<typeof action>();

  const [distributor, setDistributor] = useState(distributors[0]?.handle ?? "");
  const [fileText, setFileText] = useState("");
  const [fileName, setFileName] = useState("");
  const [scan, setScan] = useState<File | null>(null);
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [invoiceDate, setInvoiceDate] = useState("");
  const [boxes, setBoxes] = useState("");
  const [deliveryService, setDeliveryService] = useState("");
  const [receivedBy, setReceivedBy] = useState(staff);
  const [stampDate, setStampDate] = useState(today());
  const [choice, setChoice] = useState<Record<number, string>>({});
  const [extra, setExtra] = useState<Record<number, Picked>>({});
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [totalsConfirmed, setTotalsConfirmed] = useState(false);
  const [filter, setFilter] = useState<"all" | "todo">("todo");

  const data = review.data && review.data.intent === "review" && "rows" in review.data ? review.data : null;
  const rows: ReviewRow[] = data?.rows ?? [];
  const invoice: InvoiceResult | null = data?.invoice ?? null;

  useEffect(() => {
    if (!data) return;
    const initial: Record<number, string> = {};
    for (const r of data.rows ?? []) if (r.preselect) initial[r.lineIndex] = r.preselect;
    setChoice(initial);
    setExtra({});
    setQuantities({});
    setTotalsConfirmed(false);
  }, [data]);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    const body = await f.text();
    setFileName(f.name);
    setFileText(body);
    try {
      const header = JSON.parse(body)?.header ?? {};
      setInvoiceNumber(header.invoice_number ?? "");
      setInvoiceDate(header.invoice_date ?? "");
      const guess = guessDistributor(header.distributor, distributors);
      if (guess) setDistributor(guess);
    } catch {
      // The server says what is wrong with the file at Review.
    }
  }

  const decisions = useMemo(
    () =>
      Object.entries(choice)
        .filter(([, v]) => v)
        .map(([k, v]) => ({ lineIndex: Number(k), itemId: v === SKIP ? null : v })),
    [choice],
  );
  const typed = useMemo(
    () => Object.fromEntries(Object.entries(quantities).filter(([, v]) => v.trim() !== "").map(([k, v]) => [k, Number(v)])),
    [quantities],
  );
  const shipped = rows.filter((r) => r.shipped);
  const undecided = shipped.filter((r) => !choice[r.lineIndex]).length;
  const missingQty = invoice
    ? shipped.filter((r) => invoice.lines[r.lineIndex]!.quantity == null && choice[r.lineIndex] && choice[r.lineIndex] !== SKIP && typed[r.lineIndex] === undefined).length
    : 0;
  const totalsOk = !invoice || invoice.checks.total_matches || totalsConfirmed;
  const ready = !!invoice && !undecided && !missingQty && totalsOk && !!invoiceNumber.trim();
  const startError = start.data && "error" in start.data ? start.data.error : null;
  const busy = start.state !== "idle";

  function submitStart() {
    const form = new FormData();
    form.set("intent", "start");
    form.set("distributor", distributor);
    form.set("invoice", fileText);
    form.set("invoiceNumber", invoiceNumber);
    form.set("invoiceDate", invoiceDate);
    form.set("boxes", boxes);
    form.set("deliveryService", deliveryService);
    form.set("receivedBy", receivedBy);
    form.set("stampDate", stampDate);
    form.set("decisions", JSON.stringify(decisions));
    form.set("quantities", JSON.stringify(typed));
    form.set("totalsConfirmed", String(totalsConfirmed));
    if (scan) form.set("firstScan", scan);
    start.submit(form, { method: "post", encType: "multipart/form-data" });
  }

  const field = { display: "flex", flexDirection: "column", gap: 4, fontSize: 13 } as const;

  return (
    <s-page heading="Start receipt">
      <s-link slot="breadcrumb-actions" href="/app/receive">
        Receive stock
      </s-link>
      <s-section heading="1. The invoice that arrived">
        <s-paragraph>
          Load the invoice as read (.json from the invoice reader) and pick its distributor. Nothing is saved until you
          press Start receipt.
        </s-paragraph>
        {!staff ? (
          <s-banner tone="warning">Your Shopify sign-in didn't give a staff name, so this receipt can't be started. Reload the app.</s-banner>
        ) : null}
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}>
          <label>
            Distributor{" "}
            <select value={distributor} onChange={(e) => setDistributor(e.target.value)}>
              {distributors.map((d) => (
                <option key={d.handle} value={d.handle}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <input type="file" accept=".json,application/json" onChange={onFile} aria-label="Invoice as read (.json)" />
          <s-button
            variant="primary"
            onClick={() => review.submit({ intent: "review", distributor, invoice: fileText }, { method: "post" })}
            disabled={!fileText || !distributor || review.state !== "idle"}
          >
            {review.state !== "idle" ? "Reading…" : "Review lines"}
          </s-button>
        </div>
        {review.data && "error" in review.data && review.data.error ? <s-banner tone="critical">{review.data.error}</s-banner> : null}
      </s-section>

      {invoice ? (
        <s-section heading="2. Delivery stamp and first scan">
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 12 }}>
            <label style={field}>
              Invoice number
              <input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} />
            </label>
            <label style={field}>
              Invoice date
              <input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} />
            </label>
            <label style={field}>
              Boxes
              <input type="number" min={0} step={1} value={boxes} onChange={(e) => setBoxes(e.target.value)} />
            </label>
            <label style={field}>
              Delivery service
              <input value={deliveryService} placeholder="UPS, driver, pickup…" onChange={(e) => setDeliveryService(e.target.value)} />
            </label>
            <label style={field}>
              Received at the door by
              <input value={receivedBy} onChange={(e) => setReceivedBy(e.target.value)} />
            </label>
            <label style={field}>
              Stamp date
              <input type="date" value={stampDate} onChange={(e) => setStampDate(e.target.value)} />
            </label>
          </div>
          <div style={{ marginTop: 12 }}>
            <label style={field}>
              First scan (PDF)
              <input type="file" accept="application/pdf" onChange={(e) => setScan(e.target.files?.[0] ?? null)} />
            </label>
          </div>
          <s-paragraph>Started by {staff || "?"}, with the time, when you press Start receipt.</s-paragraph>
        </s-section>
      ) : null}

      {invoice ? (
        <s-section heading={`3. Check the lines: ${fileName}`}>
          <s-paragraph>
            {rows.length} lines, {shipped.filter((r) => r.preselect).length} matched for sure,{" "}
            {shipped.filter((r) => !r.preselect).length} need your pick
            {rows.length > shipped.length ? `, ${rows.length - shipped.length} with nothing shipped (nothing to count)` : ""}.
            Matched against {data?.catalogSize} products.
          </s-paragraph>
          {invoice.checks.total_matches ? (
            <s-banner tone="success">The lines add up to the invoice total.</s-banner>
          ) : (
            <s-banner tone="warning">
              The lines are off from the invoice total by {invoice.checks.difference ?? "an unknown amount"}, so some
              prices or quantities may be misread. Check the flagged lines against the paper invoice.
              <div style={{ marginTop: 8 }}>
                <label>
                  <input type="checkbox" checked={totalsConfirmed} onChange={(e) => setTotalsConfirmed(e.target.checked)} /> I checked
                  the totals against the paper invoice
                </label>
              </div>
            </s-banner>
          )}
          <div style={{ display: "flex", gap: 12, margin: "12px 0" }}>
            <label>
              <input type="radio" checked={filter === "todo"} onChange={() => setFilter("todo")} /> Lines that need a look
            </label>
            <label>
              <input type="radio" checked={filter === "all"} onChange={() => setFilter("all")} /> All lines
            </label>
            <s-button
              onClick={() =>
                setChoice((c) => {
                  const next = { ...c };
                  for (const r of shipped) if (!next[r.lineIndex]) next[r.lineIndex] = SKIP;
                  return next;
                })
              }
            >
              Skip the rest
            </s-button>
          </div>
          <LineReview
            invoice={invoice}
            rows={rows}
            filter={filter}
            choice={choice}
            onChoice={(i, v) => setChoice((c) => ({ ...c, [i]: v }))}
            extra={extra}
            onPicked={(i, picked) => {
              setExtra((x) => ({ ...x, [i]: picked }));
              setChoice((c) => ({ ...c, [i]: picked.itemId }));
            }}
            quantities={quantities}
            onQuantity={(i, v) => setQuantities((q) => ({ ...q, [i]: v }))}
          />
        </s-section>
      ) : null}

      {invoice ? (
        <s-section heading="4. Start">
          <s-paragraph>
            {undecided ? `${undecided} line${undecided === 1 ? "" : "s"} still need a product or Skip. ` : ""}
            {missingQty ? `${missingQty} line${missingQty === 1 ? "" : "s"} need a quantity from the page. ` : ""}
            Starting saves the receipt as open with these lines. Stock changes only when items are counted. If this
            invoice was already started, its receipt opens instead.
          </s-paragraph>
          <s-button variant="primary" onClick={submitStart} disabled={!ready || !staff || busy}>
            {busy ? "Starting…" : "Start receipt"}
          </s-button>
          {startError ? <s-banner tone="critical">{startError}</s-banner> : null}
        </s-section>
      ) : null}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
