import { useEffect, useMemo, useRef, useState } from "react";
import type { ActionFunctionArgs, ClientActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  emptySheet,
  pastDeliveries,
  planImport,
  reviewInvoice,
  sheetFrom,
  type InvoiceSheet,
  type LineOutcome,
  type ReviewRow,
} from "@zei-ops/core";
import {
  loadCatalogForVendor,
  loadDistributors,
  loadOffers,
  writeOffers,
} from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore, parseInvoice } from "../zei.server";
import { countPastDeliveries, savePastDeliveries, type PastInvoice } from "../pastDeliveries.server";
import { readProgress, startRead } from "../invoiceReads.server";
import { SheetEditor } from "../components/SheetEditor";
import { LineReview, SKIP, type Picked } from "../components/LineReview";

/**
 * Import invoice (function A): read an invoice with AI (or load an extracted
 * one, or type it by hand), check every line's product, and save the
 * distributor's offers. No stock and no lots. What the invoice says was
 * delivered is kept in the app's database for the go-live opening step.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const distributors = await loadDistributors(adminGraphql(admin));
  return { distributors: distributors.map(({ handle, name }) => ({ handle, name })) };
};

/** Nothing this page posts changes the distributor list, and progress checks come every few seconds. */
export const shouldRevalidate = () => false;

type Decision = { lineIndex: number; itemId: string | null };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const form = await request.formData();
  const intent = String(form.get("intent"));
  try {
    if (intent === "progress") {
      return { intent, readId: String(form.get("readId")), progress: await readProgress(session.shop, String(form.get("readId"))) };
    }
    if (intent === "read") {
      const picked = (await loadDistributors(graphql)).find((d) => d.handle === form.get("distributor"));
      if (!picked) throw new Error("Pick a distributor first.");
      const file = form.get("file");
      if (!(file instanceof File)) throw new Error("Choose the invoice file first.");
      return { intent, readId: await startRead(session.shop, picked.name, file) };
    }

    const invoice = parseInvoice(String(form.get("invoice")));
    const distributor = (await loadDistributors(graphql)).find((d) => d.handle === form.get("distributor"));
    if (!distributor) throw new Error("Pick a distributor first.");
    const existing = await loadOffers(graphql, distributor);

    if (intent === "review") {
      const catalog = await loadCatalogForVendor(graphql, distributor.name);
      const known = [...existing.values()].flatMap((o) =>
        o.vendorItemId ? [{ itemId: o.itemId, distributorHandle: o.distributorHandle, vendorItemId: o.vendorItemId }] : [],
      );
      const number = invoice.header.invoice_number;
      const kept = number ? await countPastDeliveries(session.shop, { distributorHandle: distributor.handle, invoiceNumber: number }) : 0;
      return { intent, invoice, kept, rows: reviewInvoice(invoice, distributor.handle, catalog, known), catalogSize: catalog.length };
    }

    if (intent === "save") {
      assertWritableStore(session.shop);
      const decisions = JSON.parse(String(form.get("decisions"))) as Decision[];
      const plan = planImport({
        invoice,
        distributorHandle: distributor.handle,
        decisions,
        existing,
        totalsConfirmed: form.get("totalsConfirmed") === "true",
      });
      if (plan.blockers.length) return { intent, error: plan.blockers.join(" ") };
      // Also what was delivered, whatever happens to its price: an older invoice still says where stock came from.
      const { deliveries, leftOut } = pastDeliveries({ invoice, distributorHandle: distributor.handle, decisions });
      const number = invoice.header.invoice_number;
      if (number) {
        await savePastDeliveries(session.shop, { distributorHandle: distributor.handle, invoiceNumber: number }, deliveries, {
          addPart: form.get("addPart") === "true",
          savedAs: JSON.parse(String(form.get("savedAs") ?? "null")) as PastInvoice | null,
        });
      }
      const report = await writeOffers(graphql, distributor, plan.writes);
      const counts: Partial<Record<LineOutcome, number>> = {};
      for (const o of plan.outcomes) counts[o] = (counts[o] ?? 0) + 1;
      return { intent, counts, deliveries: deliveries.length, leftOut, written: report.written.length, failed: report.failed };
    }
    throw new Error(`Unknown action ${intent}`);
  } catch (e) {
    return { intent, error: e instanceof Error ? e.message : String(e) };
  }
};

/** A progress check that didn't get through (a dropped connection, a restarting host) is tried again, not shown as a broken page. */
export const clientAction = async ({ request, serverAction }: ClientActionFunctionArgs) => {
  const form = request.headers.get("content-type")?.startsWith("multipart/") ? null : await request.clone().formData();
  try {
    return await serverAction<typeof action>();
  } catch (e) {
    if (form?.get("intent") !== "progress" || e instanceof Response) throw e;
    return { intent: "progress", readId: String(form.get("readId")), unreachable: true };
  }
};

/** About a minute of failed progress checks. */
const MAX_MISSES = 30;

const OUTCOME_LABEL: Record<LineOutcome, string> = {
  write: "saved",
  unchanged: "already up to date",
  older: "kept a newer price",
  duplicate: "repeated on the invoice",
  skipped: "skipped",
  not_shipped: "not shipped, price ignored",
  free: "free, not costed",
  undecided: "not decided",
};

export default function ImportInvoice() {
  const { distributors } = useLoaderData<typeof loader>();
  const review = useFetcher<typeof action>();
  const save = useFetcher<typeof action>();

  const [distributor, setDistributor] = useState(distributors[0]?.handle ?? "");
  const read = useFetcher<typeof action>();
  const progress = useFetcher<typeof action>();
  /** The file picked, and the invoice under review as ExtractionResult text. */
  const [file, setFile] = useState<File | null>(null);
  const [fileText, setFileText] = useState("");
  const [readId, setReadId] = useState<string | null>(null);
  const misses = useRef(0);
  const [readError, setReadError] = useState<string | null>(null);
  /** The invoice the last save was for, so its result doesn't show on the next one. */
  const [savedText, setSavedText] = useState("");
  /** The number and distributor this file was last saved under, so correcting them moves its deliveries instead of doubling them. */
  const savedAs = useRef<PastInvoice | null>(null);
  /** The invoice was imported before, and this file is another part of it. */
  const [addPart, setAddPart] = useState(false);
  const [sheet, setSheet] = useState<InvoiceSheet | null>(null);
  const [choice, setChoice] = useState<Record<number, string>>({});
  const [extra, setExtra] = useState<Record<number, Picked>>({});
  const [totalsConfirmed, setTotalsConfirmed] = useState(false);
  const [filter, setFilter] = useState<"all" | "todo">("todo");

  // Nothing is under review once another file or distributor is picked, or while lines are being matched.
  const data = fileText && review.state === "idle" && review.data && review.data.intent === "review" && "rows" in review.data ? review.data : null;
  const rows: ReviewRow[] = data?.rows ?? [];
  const invoice = data?.invoice ?? null;

  useEffect(() => {
    if (!data) return;
    const initial: Record<number, string> = {};
    for (const r of data.rows ?? []) if (r.preselect) initial[r.lineIndex] = r.preselect;
    setSheet(null);
    setAddPart(false);
    setChoice(initial);
    setExtra({});
    setTotalsConfirmed(false);
  }, [data]);

  const decisions = useMemo(
    () =>
      Object.entries(choice)
        .filter(([, v]) => v)
        .map(([k, v]) => ({ lineIndex: Number(k), itemId: v === SKIP ? null : v })),
    [choice],
  );
  const shipped = rows.filter((r) => r.shipped);
  const undecided = shipped.filter((r) => !choice[r.lineIndex]).length;
  const totalsOk = !invoice || invoice.checks.total_matches || totalsConfirmed;
  const saveResult = savedText === fileText && save.data && save.data.intent === "save" ? save.data : null;

  const isExtracted = !!file && file.name.toLowerCase().endsWith(".json");
  const reading = read.state !== "idle" || !!readId;
  const distributorName = distributors.find((d) => d.handle === distributor)?.name ?? "";

  function startReview(invoiceText: string, from = distributor) {
    setFileText(invoiceText);
    review.submit({ intent: "review", distributor: from, invoice: invoiceText }, { method: "post" });
  }

  async function start() {
    if (!file) return;
    setReadError(null);
    setFileText("");
    if (isExtracted) return startReview(await file.text());
    const form = new FormData();
    form.set("intent", "read");
    form.set("distributor", distributor);
    form.set("file", file);
    read.submit(form, { method: "post", encType: "multipart/form-data" });
  }

  useEffect(() => {
    const d = read.data;
    if (read.state !== "idle" || d?.intent !== "read") return;
    if ("readId" in d && d.readId) setReadId(d.readId);
    else if ("error" in d && d.error) setReadError(d.error);
  }, [read.state, read.data]);

  // Ask how the read is going, two seconds after the last answer.
  useEffect(() => {
    if (!readId || progress.state !== "idle") return;
    const d = progress.data;
    misses.current = d && "unreachable" in d ? misses.current + 1 : 0;
    if (misses.current > MAX_MISSES) {
      misses.current = 0;
      setReadId(null);
      setReadError("Lost the connection to the app while reading.");
      return;
    }
    const answer = d && "progress" in d && d.readId === readId ? d.progress : null;
    if (answer?.status === "done") {
      setReadId(null);
      startReview(JSON.stringify(answer.result));
      return;
    }
    if (answer?.status === "failed") {
      setReadId(null);
      setReadError(answer.error);
      return;
    }
    const t = setTimeout(() => progress.submit({ intent: "progress", readId }, { method: "post" }), 2000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readId, progress.state, progress.data]);

  function skipRemaining() {
    setChoice((c) => {
      const next = { ...c };
      for (const r of shipped) if (!next[r.lineIndex]) next[r.lineIndex] = SKIP;
      return next;
    });
  }

  function submitSave() {
    setSavedText(fileText);
    save.submit(
      {
        intent: "save",
        distributor,
        invoice: fileText,
        decisions: JSON.stringify(decisions),
        totalsConfirmed: String(totalsConfirmed),
        addPart: String(addPart),
        savedAs: JSON.stringify(savedAs.current),
      },
      { method: "post" },
    );
    const number = invoice?.header.invoice_number;
    if (number) savedAs.current = { distributorHandle: distributor, invoiceNumber: number };
  }

  return (
    <s-page heading="Import invoice">
      <s-section heading="1. Choose the invoice">
        <s-paragraph>
          Pick the distributor and its invoice (PDF, PNG or JPEG), and AI reads the lines for you to check. Nothing is
          saved until you press Save offers, and saving only updates distributor costs, never stock.
        </s-paragraph>
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}>
          <label>
            Distributor{" "}
            <select value={distributor} disabled={reading || !!sheet || review.state !== "idle"} onChange={(e) => {
                setDistributor(e.target.value);
                // The same invoice, matched for the other distributor.
                if (fileText) startReview(fileText, e.target.value);
              }}>
              {distributors.map((d) => (
                <option key={d.handle} value={d.handle}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <input
            type="file"
            accept=".pdf,.png,.jpg,.jpeg,.json"
            aria-label="Invoice file"
            disabled={reading}
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setReadError(null);
              setFileText("");
              savedAs.current = null;
            }}
          />
          <s-button variant="primary" onClick={start} disabled={!file || !distributor || reading || !!sheet || review.state !== "idle"}>
            {reading ? "Reading…" : review.state !== "idle" ? "Matching…" : readError ? "Try again" : isExtracted ? "Review lines" : "Read invoice"}
          </s-button>
          <s-button onClick={() => {
              savedAs.current = null;
              setSheet(emptySheet());
            }} disabled={!distributor || reading || !!sheet}>
            Enter by hand
          </s-button>
        </div>
        {reading ? <s-paragraph>Reading the invoice. A page takes about 5 seconds, a long invoice a minute or more. Keep this page open.</s-paragraph> : null}
        {readError ? <s-banner tone="critical">{readError} You can try again or enter the invoice by hand.</s-banner> : null}
        {review.data && "error" in review.data && review.data.error ? (
          <s-banner tone="critical">
            {review.data.error}
            {fileText && !sheet && review.state === "idle" ? <s-button onClick={() => startReview(fileText)}>Match the lines again</s-button> : null}
          </s-banner>
        ) : null}
      </s-section>

      {sheet ? (
        <s-section heading="Invoice by hand">
          <s-paragraph>Copy the invoice as printed. Lines and totals are checked against each other next.</s-paragraph>
          <SheetEditor
            initial={sheet}
            distributorName={distributorName}
            busy={review.state !== "idle"}
            // The sheet stays open until its lines are matched, so a failed match loses nothing.
            onDone={(result) => startReview(JSON.stringify(result))}
            onCancel={() => setSheet(null)}
          />
        </s-section>
      ) : null}

      {invoice && !sheet ? (
        <s-section heading={`2. Check the lines: invoice ${invoice.header.invoice_number ?? "?"}, ${invoice.header.invoice_date ?? "no date"}`}>
          <s-paragraph>
            {rows.length} lines, {shipped.filter((r) => r.preselect).length} matched for sure,{" "}
            {shipped.filter((r) => !r.preselect).length} need your pick
            {rows.length > shipped.length ? `, ${rows.length - shipped.length} not shipped (their prices are ignored)` : ""}.
            Matched against {data?.catalogSize} products.
          </s-paragraph>

          {invoice.checks.total_matches ? (
            <s-banner tone="success">The lines add up to the invoice total.</s-banner>
          ) : (
            <s-banner tone="warning">
              The lines are off from the invoice total by {invoice.checks.difference ?? "an unknown amount"}, so some
              prices may be misread. Check the flagged lines against the paper invoice.
              <div style={{ marginTop: 8 }}>
                <label>
                  <input type="checkbox" checked={totalsConfirmed} onChange={(e) => setTotalsConfirmed(e.target.checked)} /> I checked
                  the totals and the prices I'm saving are right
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
            <s-button onClick={skipRemaining}>Skip the rest</s-button>
            <s-button onClick={() => setSheet(sheetFrom(invoice))}>Correct the lines</s-button>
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
          />
        </s-section>
      ) : null}

      {invoice && !sheet ? (
        <s-section heading="3. Save">
          <s-paragraph>
            {undecided
              ? `${undecided} line${undecided === 1 ? "" : "s"} still need a product or Skip.`
              : "Every line is decided."}{" "}
            Saving writes one offer per product for this distributor. An older invoice never replaces a newer price.
          </s-paragraph>
          {data?.kept ? (
            <div style={{ margin: "8px 0" }}>
              This invoice was imported before, with deliveries of {data.kept} product{data.kept === 1 ? "" : "s"}. Saving replaces them.{" "}
              <label>
                <input type="checkbox" checked={addPart} onChange={(e) => setAddPart(e.target.checked)} /> This file is another part of the invoice, so keep them and add these
              </label>
            </div>
          ) : null}
          <s-button variant="primary" onClick={submitSave} disabled={!!undecided || !totalsOk || save.state !== "idle"}>
            {save.state !== "idle" ? "Saving…" : "Save offers"}
          </s-button>
          {saveResult && "error" in saveResult && saveResult.error ? <s-banner tone="critical">{saveResult.error}</s-banner> : null}
          {saveResult && "counts" in saveResult && saveResult.counts ? (
            <s-banner tone={saveResult.failed?.length ? "warning" : "success"}>
              Saved {saveResult.written} offers.{" "}
              {Object.entries(saveResult.counts)
                .map(([k, n]) => `${n} ${OUTCOME_LABEL[k as LineOutcome]}`)
                .join(", ")}
              .
              <div>
                {saveResult.deliveries
                  ? `Kept what was delivered of ${saveResult.deliveries} product${saveResult.deliveries === 1 ? "" : "s"}, for opening stock at go-live.`
                  : invoice.header.invoice_number
                    ? null
                    : "The invoice has no number, so its deliveries weren't kept for opening stock. Add the number with Correct the lines and save again."}
              </div>
              {saveResult.leftOut?.length ? (
                <div>
                  Not kept as deliveries, because the quantity, price or amount is missing or doesn't add up: line
                  {saveResult.leftOut.length === 1 ? "" : "s"} {saveResult.leftOut.map((i) => i + 1).join(", ")}. Fix them with Correct the lines and save again.
                </div>
              ) : null}
              {saveResult.failed?.map((f) => (
                <div key={f.handle}>
                  Not saved: {f.handle}: {f.error}
                </div>
              ))}
            </s-banner>
          ) : null}
        </s-section>
      ) : null}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
