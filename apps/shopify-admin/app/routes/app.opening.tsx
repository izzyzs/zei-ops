import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { parseAllowlist } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, staffName } from "../zei.server";
import { confirm, discard, latestRun, retry, startRun, stepRun } from "../opening.server";
import { canDiscard, PHASE_LABELS, type OpeningPhase, type OpeningRun } from "../openingRun";

/**
 * Go-live opening stock (build step 5b, R7): each product's units on hand at
 * the snapshot, in one lot per past delivery (from imported invoices), newest
 * first, and one older lot for units they don't explain. No stock change. Not in the menu: it runs once per store at go-live, and
 * on a development store for the full-size rehearsal. Only stores on the
 * deployment's allowlist can run it.
 */

const allowed = (shop: string) => parseAllowlist(process.env.ZEI_OPS_ALLOWED_STORES).includes(shop);

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const latest = await latestRun(session.shop);
  return { shop: session.shop, allowed: allowed(session.shop), run: latest?.run ?? null };
};

type Intent = { intent: "start"; goLiveDate: string; typedShop: string } | { intent: "step" } | { intent: "confirm"; typedShop: string } | { intent: "retry" } | { intent: "discard" };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const body = (await request.json()) as Intent;
  try {
    if (body.intent === "start") {
      if (body.typedShop.trim() !== session.shop) throw new Error(`Type ${session.shop} to start.`);
      return { ok: true as const, run: await startRun(session.shop, body.goLiveDate) };
    }
    if (body.intent === "step") return { ok: true as const, run: await stepRun(session.shop, adminGraphql(admin)) };
    if (body.intent === "confirm") {
      if (body.typedShop.trim() !== session.shop) throw new Error(`Type ${session.shop} to write the opening lots.`);
      return { ok: true as const, run: await confirm(session.shop, staffName(session)) };
    }
    if (body.intent === "retry") return { ok: true as const, run: await retry(session.shop) };
    await discard(session.shop);
    return { ok: true as const, run: null };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
};

type ActionData = Awaited<ReturnType<typeof action>>;

const box = { border: "1px solid #ccc", borderRadius: 8, padding: 12, margin: "12px 0", background: "#fafafa" } as const;
const small = { fontSize: 12, color: "#616161" } as const;
const ORDER: OpeningPhase[] = ["snapshot", "offers", "lots", "review", "write-lots", "lists-read", "lists", "costs", "ledger", "done"];
const secs = (t?: { start: string; end?: string }) => (t?.end ? `${Math.round((Date.parse(t.end) - Date.parse(t.start)) / 1000)}s` : "");
const today = () => new Date().toISOString().slice(0, 10);

export default function OpeningPage() {
  const { shop, allowed: ok, run: loaded } = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  const stepper = useFetcher<ActionData>();
  const acts = useFetcher<ActionData>();
  const [goLiveDate, setGoLiveDate] = useState(today);
  const [typed, setTyped] = useState("");

  // The newest run seen: from the page load, then from each step.
  const [run, setRun] = useState<OpeningRun | null>(loaded);
  useEffect(() => setRun(loaded), [loaded]);
  useEffect(() => {
    if (stepper.state === "idle" && stepper.data?.ok) setRun(stepper.data.run);
  }, [stepper.state, stepper.data]);
  const stepFailed = stepper.data?.ok === false;

  // While a run is working, take its next step every few seconds; stop if a step errors (Try again resumes).
  useEffect(() => {
    if (run?.status !== "working" || stepper.state !== "idle" || stepFailed) return;
    const t = setTimeout(() => stepper.submit({ intent: "step" }, { method: "post", encType: "application/json" }), 2000);
    return () => clearTimeout(t);
  }, [run, stepper.state, stepFailed]);

  useEffect(() => {
    if (acts.state === "idle" && acts.data?.ok) {
      setTyped("");
      revalidator.revalidate();
      stepper.submit({ intent: "step" }, { method: "post", encType: "application/json" });
    }
  }, [acts.state, acts.data]);

  const send = (body: Intent) => acts.submit(body, { method: "post", encType: "application/json" });
  const error = (acts.data && !acts.data.ok && acts.data.error) || (stepper.data && !stepper.data.ok && stepper.data.error);

  return (
    <s-page heading="Go-live opening stock">
      <s-section>
        <p>
          Makes opening lots for every product with stock, so the cost ledger starts from what is on the shelves. Units are matched to the newest
          deliveries on the imported invoices first; units they don't explain go in one older lot with an estimated cost. Import the past invoices
          before this. It changes no stock. Run it once, at go-live, while the store is closed and nothing is being received.
        </p>
        {!ok && <s-banner tone="critical">This store is not on this deployment's allowlist, so the opening step can't run here.</s-banner>}
        {error && <s-banner tone="critical">{error}</s-banner>}

        {stepFailed && run?.status === "working" && (
          <button onClick={() => stepper.submit({ intent: "step" }, { method: "post", encType: "application/json" })}>Try again</button>
        )}

        {ok && (!run || run.status === "discarded" || run.status === "done") && (
          <div style={box}>
            <strong>{run?.status === "done" ? "Run again (creates nothing for products already opened)" : "Start"}</strong>
            <p style={small}>First it only reads: the snapshot, supplier offers and any opening lots already there. Nothing is written until you confirm the summary.</p>
            <label>
              Go-live date <input type="date" value={goLiveDate} onChange={(e) => setGoLiveDate(e.target.value)} />
            </label>{" "}
            <label>
              Type <code>{shop}</code> <input value={typed} onChange={(e) => setTyped(e.target.value)} style={{ width: 260 }} />
            </label>{" "}
            <button disabled={acts.state !== "idle" || typed.trim() !== shop} onClick={() => send({ intent: "start", goLiveDate, typedShop: typed })}>
              Take snapshot
            </button>
          </div>
        )}

        {run && (
          <div style={box}>
            <strong>
              Run of {new Date(run.createdAt).toLocaleString()} · go-live date {run.goLiveDate}
            </strong>
            <ol>
              {ORDER.map((p) => {
                const t = run.timings[p];
                const current = run.phase === p && run.status !== "done";
                return (
                  <li key={p} style={{ fontWeight: current ? 600 : 400, color: t ? "inherit" : "#8a8a8a" }}>
                    {PHASE_LABELS[p]} {t?.end ? `✓ ${secs(t)}` : current ? (run.status === "failed" ? "✗ stopped" : "…") : ""}
                  </li>
                );
              })}
            </ol>

            {run.summary && (
              <table style={{ fontSize: 13 }}>
                <tbody>
                  <tr><td>Products read</td><td>{run.summary.products}</td></tr>
                  <tr><td>With stock</td><td>{run.summary.withStock}</td></tr>
                  <tr><td>Opening lots to write</td><td>{run.summary.lotsPlanned}</td></tr>
                  {!!run.summary.rewritten && <tr><td>Lots Shopify refused earlier, written again</td><td>{run.summary.rewritten}</td></tr>}
                  <tr><td>Already opened (skipped)</td><td>{run.summary.alreadyOpened}</td></tr>
                  <tr><td>Units in new lots</td><td>{run.summary.units}</td></tr>
                  <tr><td>Lots from past deliveries</td><td>{run.summary.layers?.lots ?? 0}</td></tr>
                  <tr><td>Units in them</td><td>{run.summary.layers?.units ?? 0}</td></tr>
                  <tr><td>Products with any</td><td>{run.summary.layers?.products ?? 0}</td></tr>
                  <tr><td colSpan={2}><strong>Lots for units no delivery explains</strong></td></tr>
                  <tr><td>Cost from Cost per item</td><td>{run.summary.byCostBasis.shopify_cost}</td></tr>
                  <tr><td>Cost from the oldest delivery used, or the newest offer (estimate)</td><td>{run.summary.byCostBasis.offer}</td></tr>
                  <tr><td>No cost yet (filled from first delivery)</td><td>{run.summary.byCostBasis.pending}</td></tr>
                  <tr><td>No stock or negative (no lot)</td><td>{run.summary.skippedNoStock}</td></tr>
                  <tr><td>Stock not tracked here (no lot)</td><td>{run.summary.skippedUntracked}</td></tr>
                </tbody>
              </table>
            )}

            {run.pullStartedAt && run.snapshotAt && run.pullStartedAt < run.snapshotAt && (
              <p style={small}>
                The sales pull started {new Date(run.pullStartedAt).toLocaleString()}, before this snapshot. Sales between then and the snapshot are
                already in the ledger; the first nightly check will show them as differences.
              </p>
            )}

            {run.phase === "review" && run.status === "waiting" && (
              <div>
                <p>Check the numbers above. Confirming writes the opening lots, adds them to each product, sets Cost per item to the oldest lot's cost, and starts the ledger. It changes no stock.</p>
                <label>
                  Type <code>{shop}</code> <input value={typed} onChange={(e) => setTyped(e.target.value)} style={{ width: 260 }} />
                </label>{" "}
                <button disabled={acts.state !== "idle" || typed.trim() !== shop} onClick={() => send({ intent: "confirm", typedShop: typed })}>
                  Write opening lots
                </button>{" "}
                <button disabled={acts.state !== "idle"} onClick={() => send({ intent: "discard" })}>
                  Discard and start over
                </button>
              </div>
            )}

            {run.status === "working" && <p style={small}>Working. You can leave this page; it picks up again when you come back.</p>}
            {run.status === "discarded" && <p style={small}>Discarded before anything was written.</p>}
            {run.status === "failed" && (
              <div>
                <s-banner tone="warning">{run.error}</s-banner>
                <button disabled={acts.state !== "idle"} onClick={() => send({ intent: "retry" })}>
                  Retry
                </button>{" "}
                {canDiscard(run) && (
                  <button disabled={acts.state !== "idle"} onClick={() => send({ intent: "discard" })}>
                    Discard (nothing written yet)
                  </button>
                )}
              </div>
            )}
            {(run.status === "done" || run.counts.lotsWritten > 0) && (
              <p>
                Lots written: {run.counts.lotsWritten} · added to products: {run.counts.listsWritten} · Cost per item set: {run.counts.costsWritten} · ledger
                balances started: {run.counts.eventsRecorded}
              </p>
            )}
            {run.failures.length > 0 && (
              <details>
                <summary>{run.failures.length} line(s) Shopify refused. A new run retries them.</summary>
                <ul style={small}>
                  {run.failures.slice(0, 50).map((f, i) => (
                    <li key={i}>
                      {PHASE_LABELS[f.phase]}, line {f.line}: {f.error}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
