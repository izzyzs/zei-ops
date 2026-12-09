import { useEffect, useMemo, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { useAppBridge } from "@shopify/app-bridge-react";
import {
  planImport,
  reviewInvoice,
  type InvoiceResult,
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
import { adminGraphql, assertWritableStore } from "../zei.server";

/**
 * Import invoice (function A): load an extracted invoice, check every line's
 * product, and save the distributor's offers. Offers only: no stock, no lots.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const distributors = await loadDistributors(adminGraphql(admin));
  return { distributors: distributors.map(({ handle, name }) => ({ handle, name })) };
};

function parseInvoice(text: string): InvoiceResult {
  const data = JSON.parse(text);
  if (data?.schema_version !== "1" || !Array.isArray(data.lines) || !data.header || !data.checks) {
    throw new Error("This isn't an extracted invoice file (ExtractionResult version 1).");
  }
  return { ...data, adjustments: data.adjustments ?? [] };
}

type Decision = { lineIndex: number; itemId: string | null };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const form = await request.formData();
  const intent = String(form.get("intent"));
  try {
    const invoice = parseInvoice(String(form.get("invoice")));
    const distributor = (await loadDistributors(graphql)).find((d) => d.handle === form.get("distributor"));
    if (!distributor) throw new Error("Pick a distributor first.");
    const existing = await loadOffers(graphql, distributor);

    if (intent === "review") {
      const catalog = await loadCatalogForVendor(graphql, distributor.name);
      const known = [...existing.values()].flatMap((o) =>
        o.vendorItemId ? [{ itemId: o.itemId, distributorHandle: o.distributorHandle, vendorItemId: o.vendorItemId }] : [],
      );
      return { intent, invoice, rows: reviewInvoice(invoice, distributor.handle, catalog, known), catalogSize: catalog.length };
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
      const report = await writeOffers(graphql, distributor, plan.writes);
      const counts: Partial<Record<LineOutcome, number>> = {};
      for (const o of plan.outcomes) counts[o] = (counts[o] ?? 0) + 1;
      return { intent, counts, written: report.written.length, failed: report.failed };
    }
    throw new Error(`Unknown action ${intent}`);
  } catch (e) {
    return { intent, error: e instanceof Error ? e.message : String(e) };
  }
};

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

const SKIP = "__skip";

export default function ImportInvoice() {
  const { distributors } = useLoaderData<typeof loader>();
  const shopify = useAppBridge();
  const review = useFetcher<typeof action>();
  const save = useFetcher<typeof action>();

  const [distributor, setDistributor] = useState(distributors[0]?.handle ?? "");
  const [fileText, setFileText] = useState("");
  const [fileName, setFileName] = useState("");
  const [choice, setChoice] = useState<Record<number, string>>({});
  const [extra, setExtra] = useState<Record<number, { itemId: string; title: string }>>({});
  const [totalsConfirmed, setTotalsConfirmed] = useState(false);
  const [filter, setFilter] = useState<"all" | "todo">("todo");

  const data = review.data && review.data.intent === "review" && "rows" in review.data ? review.data : null;
  const rows: ReviewRow[] = data?.rows ?? [];
  const invoice = data?.invoice ?? null;

  useEffect(() => {
    if (!data) return;
    const initial: Record<number, string> = {};
    for (const r of data.rows ?? []) if (r.preselect) initial[r.lineIndex] = r.preselect;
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
  const saveResult = save.data && save.data.intent === "save" ? save.data : null;

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    setFileName(f.name);
    setFileText(await f.text());
  }

  function startReview() {
    review.submit({ intent: "review", distributor, invoice: fileText }, { method: "post" });
  }

  async function pickOther(lineIndex: number) {
    // The product picker, not the variant picker: products here have one
    // "Default Title" variant, so the variant picker shows rows with no name.
    const picked = await shopify.resourcePicker({ type: "product", multiple: false, filter: { variants: false } });
    const p: any = picked?.[0];
    const v: any = p?.variants?.[0];
    if (!v?.id) return;
    const itemId = String(v.id).split("/").pop()!;
    const title = [p.title, v.title && v.title !== "Default Title" ? v.title : null].filter(Boolean).join(" · ") || itemId;
    setExtra((x) => ({ ...x, [lineIndex]: { itemId, title } }));
    setChoice((c) => ({ ...c, [lineIndex]: itemId }));
  }

  function skipRemaining() {
    setChoice((c) => {
      const next = { ...c };
      for (const r of shipped) if (!next[r.lineIndex]) next[r.lineIndex] = SKIP;
      return next;
    });
  }

  function submitSave() {
    save.submit(
      { intent: "save", distributor, invoice: fileText, decisions: JSON.stringify(decisions), totalsConfirmed: String(totalsConfirmed) },
      { method: "post" },
    );
  }

  const visible = rows.filter((r) => filter === "all" || (r.shipped && !r.preselect));

  return (
    <s-page heading="Import invoice">
      <s-section heading="1. Choose the invoice">
        <s-paragraph>
          Load an extracted invoice file (.json). Nothing is saved until you press Save offers, and saving only
          updates distributor costs, never stock.
        </s-paragraph>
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
          <input type="file" accept=".json,application/json" onChange={onFile} />
          <s-button variant="primary" onClick={startReview} disabled={!fileText || !distributor || review.state !== "idle"}>
            {review.state !== "idle" ? "Reading…" : "Review lines"}
          </s-button>
        </div>
        {review.data && "error" in review.data && review.data.error ? (
          <s-banner tone="critical">{review.data.error}</s-banner>
        ) : null}
      </s-section>

      {invoice ? (
        <s-section heading={`2. Check the lines: invoice ${invoice.header.invoice_number ?? "?"}, ${invoice.header.invoice_date ?? "no date"}`}>
          <s-paragraph>
            {fileName}: {rows.length} lines, {shipped.filter((r) => r.preselect).length} matched for sure,{" "}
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
          </div>

          <style>{`
            .zei-lines th, .zei-lines td { padding: 10px 14px; }
            .zei-lines th { font-weight: 600; white-space: nowrap; background: #f7f7f7; }
            .zei-lines td.num, .zei-lines th.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
            .zei-lines td.code { white-space: nowrap; font-family: ui-monospace, monospace; }
            .zei-lines tbody tr:nth-child(even) { background: #fafafa; }
            .zei-lines s-badge { display: inline-block; margin-top: 4px; }
          `}</style>
          <table className="zei-lines" style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
                <th>Code</th>
                <th>Invoice description</th>
                <th className="num">Qty</th>
                <th className="num">Price</th>
                <th className="num">Unit cost</th>
                <th>Product</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => {
                const line = invoice.lines[r.lineIndex]!;
                const options = [...r.candidates];
                const picked = extra[r.lineIndex];
                if (picked && !options.some((o) => o.itemId === picked.itemId)) options.push({ ...picked, storeCost: undefined });
                return (
                  <tr key={r.lineIndex} style={{ borderBottom: "1px solid #eee", verticalAlign: "top" }}>
                    <td className="code">{line.vendor_item_id ?? "—"}</td>
                    <td>
                      {line.description}
                      {r.flags.map((f) => (
                        <div key={f}>
                          <s-badge tone="warning">{f}</s-badge>
                        </div>
                      ))}
                    </td>
                    <td className="num">{line.quantity ?? "?"}</td>
                    <td className="num">{line.unit_cost ?? "?"}</td>
                    <td className="num">{r.unitCost ?? "—"}</td>
                    <td>
                      {!r.shipped ? (
                        <s-badge>
                          Not shipped{line.backordered ? ` (${line.backordered} backordered)` : ""}, price ignored
                        </s-badge>
                      ) : (
                        <>
                          <select
                            value={choice[r.lineIndex] ?? ""}
                            onChange={(e) => setChoice((c) => ({ ...c, [r.lineIndex]: e.target.value }))}
                            style={{ maxWidth: 360, marginRight: 8 }}
                          >
                            <option value="">Choose…</option>
                            {options.map((o) => (
                              <option key={o.itemId} value={o.itemId}>
                                {o.title}
                                {o.storeCost ? ` (cost now ${o.storeCost})` : ""}
                              </option>
                            ))}
                            <option value={SKIP}>Skip this line</option>
                          </select>{" "}
                          <s-button variant="tertiary" onClick={() => pickOther(r.lineIndex)}>
                            Find another
                          </s-button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!visible.length ? <s-paragraph>Every line matched for sure. Switch to All lines to see them.</s-paragraph> : null}
        </s-section>
      ) : null}

      {invoice ? (
        <s-section heading="3. Save">
          <s-paragraph>
            {undecided
              ? `${undecided} line${undecided === 1 ? "" : "s"} still need a product or Skip.`
              : "Every line is decided."}{" "}
            Saving writes one offer per product for this distributor. An older invoice never replaces a newer price.
          </s-paragraph>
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
