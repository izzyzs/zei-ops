import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { canMarkPageDone, quantityReceived, type CountTarget, type ReceivingCount, type ReceivingLot } from "@zei-ops/core";
import { receivingLocation, stockLevels, variantCodes, variantTitles } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore, receivingConfig, staffName } from "../zei.server";
import { healLots, receivingRecordsFor, runAction, type ReceivingAction } from "../receiving.server";

/**
 * One receipt (Receive stock, flow steps 3 to 5): confirm each line's price
 * against the page, count what is in each box with the USB scanner, fix a
 * mistyped count, and mark pages done. Every count adds its stock as soon as
 * it is saved. Finish comes in the next build step.
 */

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const handle = params.handle ?? "";
  let found;
  try {
    found = await receivingRecordsFor(graphql, session.shop, handle);
  } catch {
    throw new Response("No such receipt", { status: 404 });
  }
  const { records, receipt, distributor } = found;
  const [rawLots, counts, location] = await Promise.all([
    records.lotsForReceipt(handle),
    records.countsForReceipt(handle),
    receivingLocation(graphql, receivingConfig.location()).catch((e: Error) => ({ id: "", name: "", error: e.message })),
  ]);
  let lots = rawLots;
  if (receipt.status === "open") {
    assertWritableStore(session.shop);
    lots = await healLots(records, handle, rawLots, counts);
  }
  const itemIds = [...new Set([...receipt.lines.flatMap((l) => (l.itemId ? [l.itemId] : [])), ...lots.map((l) => l.itemId)])];
  const [titles, codes, stock] = await Promise.all([
    variantTitles(graphql, itemIds),
    variantCodes(graphql, itemIds),
    location.id ? stockLevels(graphql, location.id, itemIds) : Promise.resolve(new Map()),
  ]);
  const { id: _id, ...rest } = receipt;
  const staff = staffName(session);
  const deciders = receivingConfig.notOnInvoiceDeciders();
  return {
    receipt: rest,
    distributor: distributor.name,
    lots,
    counts,
    titles: Object.fromEntries(titles),
    codes: Object.fromEntries(codes),
    onHand: Object.fromEntries([...stock].map(([k, v]) => [k, v.onHand as number | null])),
    location: "error" in location ? { name: "", error: location.error } : { name: location.name, error: "" },
    staff,
    deciders,
    canDecide: !!staff && deciders.includes(staff),
    existed: new URL(request.url).searchParams.get("existed") === "1",
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const body = (await request.json()) as ReceivingAction;
  try {
    if (body.intent !== "lookup") assertWritableStore(session.shop);
    const result = await runAction(
      { graphql: adminGraphql(admin), shop: session.shop, staff: staffName(session), receiptHandle: params.handle ?? "" },
      body,
    );
    return { ok: true as const, ...result };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, intent: body.intent, error: e instanceof Error ? e.message : String(e) };
  }
};

type ActionData = Awaited<ReturnType<typeof action>>;
type Data = ReturnType<typeof useLoaderData<typeof loader>>;
type Line = Data["receipt"]["lines"][number];

const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { timeStyle: "short" });
const newId = () => crypto.randomUUID();

const cell = { padding: "6px 10px", verticalAlign: "top" } as const;
const num = { ...cell, textAlign: "right" } as const;
const mono = { fontFamily: "ui-monospace, monospace" } as const;
const small = { fontSize: 12, color: "#616161" } as const;
const linkButton = { background: "none", border: "none", padding: 0, color: "#005bd3", cursor: "pointer", fontSize: 12 } as const;

/** A count on its way to Shopify, kept on screen until it is saved or retried. */
interface Outgoing {
  id: string;
  label: string;
  body: ReceivingAction;
}

/** What the count panel is open on: an invoice line, or a product that isn't on the invoice. */
type Panel =
  | { kind: "line"; lineNumber: number }
  | { kind: "notOnInvoice"; itemId: string; title: string }
  | { kind: "pick"; code: string; lineNumbers: number[] }
  | { kind: "fix"; count: ReceivingCount; lineNumber?: number };

export default function ReceiptPage() {
  const data = useLoaderData<typeof loader>();
  const { receipt: r, distributor, lots, counts, titles, codes, onHand, staff, existed } = data;
  const open = r.status === "open";
  const revalidator = useRevalidator();
  const lookup = useFetcher<ActionData>();
  const scanRef = useRef<HTMLInputElement>(null);

  const [code, setCode] = useState("");
  const [message, setMessage] = useState<{ tone: "info" | "warning" | "critical"; text: string } | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [outbox, setOutbox] = useState<Outgoing[]>([]);
  const busy = outbox.length > 0;
  const lastCode = useRef("");

  const lotByLine = useMemo(() => new Map(lots.filter((l) => l.lineNumber !== undefined).map((l) => [l.lineNumber!, l])), [lots]);
  const countsByLot = useMemo(() => {
    const m = new Map<string, ReceivingCount[]>();
    for (const c of counts) m.set(c.lotHandle, [...(m.get(c.lotHandle) ?? []), c]);
    for (const list of m.values()) list.sort((a, b) => a.enteredAt.localeCompare(b.enteredAt));
    return m;
  }, [counts]);
  const countable = r.lines.filter((l) => l.itemId && l.quantityInvoiced > 0);
  const checked = countable.filter((l) => lotByLine.get(l.lineNumber)?.status === "checked").length;
  const pages = [...new Set(r.lines.map((l) => l.page ?? 0))].sort((a, b) => a - b);
  const notOnInvoice = lots.filter((l) => l.lineNumber === undefined);
  const outboxIds = new Set(outbox.map((o) => o.id));
  const pending = counts.filter((c) => c.status === "pending" && !outboxIds.has(c.handle.slice(3)));

  const focusScan = useCallback(() => setTimeout(() => scanRef.current?.focus(), 0), []);

  // Everyone counting the same receipt sees the others' counts: refresh every 10 seconds while nothing is being typed.
  useEffect(() => {
    const t = setInterval(() => {
      const typing = document.activeElement instanceof HTMLInputElement && document.activeElement !== scanRef.current;
      if (document.visibilityState === "visible" && revalidator.state === "idle" && !typing && !busy) revalidator.revalidate();
    }, 10_000);
    return () => clearInterval(t);
  }, [revalidator, busy]);

  // A scanned code that isn't on the invoice: look it up in the catalog.
  useEffect(() => {
    const d = lookup.data;
    if (lookup.state !== "idle" || !d) return;
    if (!d.ok) setMessage({ tone: "critical", text: d.error });
    else if (d.intent === "lookup") {
      const items = "items" in d ? d.items : [];
      if (!items.length) setMessage({ tone: "warning", text: `No product has the code ${lastCode.current}.` });
      else {
        const item = items[0]!;
        setPanel({ kind: "notOnInvoice", itemId: item.itemId, title: item.title });
        setMessage({ tone: "warning", text: `${item.title} isn't on this invoice.` });
      }
    }
  }, [lookup.state, lookup.data]);

  function onScan(raw: string) {
    const c = raw.trim();
    setCode("");
    if (!c) return;
    lastCode.current = c;
    setMessage(null);
    const hits = countable.filter((l) => {
      const k = codes[l.itemId!];
      return k && (k.barcodes.includes(c) || k.sku === c);
    });
    if (hits.length === 1) setPanel({ kind: "line", lineNumber: hits[0]!.lineNumber });
    else if (hits.length > 1) setPanel({ kind: "pick", code: c, lineNumbers: hits.map((l) => l.lineNumber) });
    else lookup.submit({ intent: "lookup", code: c }, { method: "post", encType: "application/json" });
  }

  function send(label: string, body: ReceivingAction) {
    const id = "id" in body ? body.id : newId();
    setOutbox((o) => [...o, { id, label, body }]);
    setPanel(null);
    focusScan();
  }

  const done = useCallback(
    (id: string) => {
      setOutbox((o) => o.filter((x) => x.id !== id));
      revalidator.revalidate();
    },
    [revalidator],
  );

  const lineTitle = (l: Line) => (l.itemId ? (titles[l.itemId] ?? `Variant ${l.itemId}`) : "");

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
      {!staff ? <s-banner tone="warning">Your Shopify sign-in didn't give a staff name, so you can't count or confirm prices. Reload the app.</s-banner> : null}
      {data.location.error ? <s-banner tone="critical">{data.location.error}</s-banner> : null}

      <s-section heading={open ? "Open receipt" : "Finished receipt"}>
        <Stamp r={r} />
        <s-paragraph>
          {checked} of {countable.length} line{countable.length === 1 ? "" : "s"} checked.
          {data.location.name ? ` Stock is added at ${data.location.name}.` : ""}
        </s-paragraph>
      </s-section>

      {open ? (
        <s-section heading="Scan">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onScan(code);
            }}
            style={{ display: "flex", gap: 8, alignItems: "center" }}
          >
            <input
              ref={scanRef}
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Scan a barcode, or type a barcode or SKU and press Enter"
              aria-label="Barcode or SKU"
              style={{ flex: 1, fontSize: 16, padding: "8px 10px", ...mono }}
              disabled={!staff}
            />
            {lookup.state !== "idle" ? <span style={small}>Looking it up…</span> : null}
          </form>
          {message ? <s-banner tone={message.tone}>{message.text}</s-banner> : null}

          {panel ? (
            <CountPanel
              panel={panel}
              receipt={r}
              lotByLine={lotByLine}
              lots={lots}
              countsByLot={countsByLot}
              titles={titles}
              onHand={onHand}
              deciders={data.deciders}
              onPick={(lineNumber) => setPanel({ kind: "line", lineNumber })}
              onCancel={() => {
                setPanel(null);
                focusScan();
              }}
              onSend={send}
            />
          ) : null}

          {outbox.map((o) => (
            <OutboxItem key={o.id} item={o} onDone={done} />
          ))}
          {pending.length ? (
            <s-banner tone="warning">
              {pending.length} count{pending.length === 1 ? " isn't" : "s aren't"} confirmed by Shopify yet, so its stock may not have gone in.
              Press Retry; it never adds stock twice.
              {pending.map((c) => (
                <div key={c.handle} style={{ marginTop: 4 }}>
                  {describeCount(c, lots, titles)}{" "}
                  <s-button
                    onClick={() =>
                      setOutbox((o) => [
                        ...o,
                        { id: c.handle.slice(3), label: describeCount(c, lots, titles), body: { intent: "retry", countHandle: c.handle, today: today() } },
                      ])
                    }
                  >
                    Retry
                  </s-button>
                </div>
              ))}
            </s-banner>
          ) : null}
        </s-section>
      ) : null}

      {pages.map((page) => (
        <PageSection
          key={page}
          page={page}
          data={data}
          lotByLine={lotByLine}
          countsByLot={countsByLot}
          lineTitle={lineTitle}
          onCount={(lineNumber) => {
            setPanel({ kind: "line", lineNumber });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          onFix={(count, lineNumber) => {
            setPanel({ kind: "fix", count, lineNumber });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      ))}

      {notOnInvoice.length ? (
        <s-section heading="Not on the invoice">
          <s-paragraph>
            Counts of these products are held: they add no stock until{" "}
            {data.deciders.length ? data.deciders.join(" or ") : "a person named in the app's settings"} receives them on this receipt at a
            price, or they are left for the call to the distributor.
          </s-paragraph>
          {notOnInvoice.map((lot) => (
            <NotOnInvoiceRow
              key={lot.handle}
              lot={lot}
              counts={countsByLot.get(lot.handle) ?? []}
              title={titles[lot.itemId] ?? `Variant ${lot.itemId}`}
              canDecide={data.canDecide && open}
            />
          ))}
        </s-section>
      ) : null}
    </s-page>
  );
}

function Stamp({ r }: { r: Data["receipt"] }) {
  const stamp = r.stamp ?? {};
  return (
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
  );
}

function describeCount(c: ReceivingCount, lots: ReceivingLot[], titles: Record<string, string>): string {
  const lot = lots.find((l) => l.handle === c.lotHandle);
  const where = lot?.lineNumber !== undefined ? `Line ${lot.lineNumber}` : (titles[lot?.itemId ?? ""] ?? "Not on invoice");
  return `${where}: ${c.quantity > 0 ? "+" : ""}${c.quantity} by ${c.enteredBy}, ${time(c.enteredAt)}`;
}

/** Sends one count (or price, page, decision) and shows "Not saved" with Retry until it goes through. */
function OutboxItem({ item, onDone }: { item: Outgoing; onDone: (id: string) => void }) {
  const fetcher = useFetcher<ActionData>();
  const sent = useRef(false);
  const submit = useCallback(() => {
    fetcher.submit(item.body as never, { method: "post", encType: "application/json" });
  }, [fetcher, item.body]);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    submit();
  }, [submit]);
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) onDone(item.id);
  }, [fetcher.state, fetcher.data, item.id, onDone]);

  const failed = fetcher.state === "idle" && fetcher.data && !fetcher.data.ok ? fetcher.data.error : null;
  if (!failed) return <div style={small}>Saving: {item.label}…</div>;
  return (
    <s-banner tone="critical">
      Not saved: {item.label}. {failed}{" "}
      <s-button onClick={submit}>Retry</s-button> <s-button onClick={() => onDone(item.id)}>Dismiss</s-button>
    </s-banner>
  );
}

function CountPanel(props: {
  panel: Panel;
  receipt: Data["receipt"];
  lotByLine: Map<number, ReceivingLot>;
  lots: ReceivingLot[];
  countsByLot: Map<string, ReceivingCount[]>;
  titles: Record<string, string>;
  onHand: Record<string, number | null>;
  deciders: string[];
  onPick: (lineNumber: number) => void;
  onCancel: () => void;
  onSend: (label: string, body: ReceivingAction) => void;
}) {
  const { panel, receipt, lotByLine, countsByLot, titles, onHand } = props;
  const [qty, setQty] = useState("");
  const [shelf, setShelf] = useState("");
  const [error, setError] = useState("");
  const qtyRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setQty("");
    setShelf("");
    setError("");
    // After the scanner's Enter has finished, so the next keys land in the quantity.
    const t = setTimeout(() => qtyRef.current?.focus(), 50);
    return () => clearTimeout(t);
  }, [panel]);

  const box = { border: "1px solid #ccc", borderRadius: 8, padding: 12, margin: "12px 0", background: "#fafafa" } as const;
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") props.onCancel();
  };

  if (panel.kind === "pick") {
    return (
      <div style={box}>
        <div>The code {panel.code} is on more than one line. Which one is this box for?</div>
        {panel.lineNumbers.map((n) => {
          const line = receipt.lines.find((l) => l.lineNumber === n)!;
          const lot = lotByLine.get(n);
          return (
            <div key={n} style={{ marginTop: 6 }}>
              <s-button onClick={() => props.onPick(n)}>
                Line {n}: {line.description} ({lot?.quantityReceived ?? 0} of {line.quantityInvoiced})
              </s-button>
            </div>
          );
        })}
        <div style={{ marginTop: 8 }}>
          <s-button onClick={props.onCancel}>Cancel</s-button>
        </div>
      </div>
    );
  }

  if (panel.kind === "fix") {
    const c = panel.count;
    const taken = (countsByLot.get(c.lotHandle) ?? [])
      .filter((x) => x.kind === "correction" && x.corrects === c.handle)
      .reduce((s, x) => s - x.quantity, 0);
    const current = c.quantity - taken;
    const save = () => {
      const n = Number(qty);
      if (qty.trim() === "" || !Number.isInteger(n) || n < 0) return setError("Type the right number for this box: 0 or more.");
      if (n >= current) return setError(n === current ? "That's what it already says." : "To add more, scan the product and add a new count.");
      const lot = props.lots.find((l) => l.handle === c.lotHandle);
      if (!lot) return setError("This count's line wasn't found. Reload the page.");
      const target: CountTarget = lot.lineNumber !== undefined ? { lineNumber: lot.lineNumber } : { notOnInvoice: lot.itemId };
      const id = newId();
      props.onSend(`fix ${current} → ${n} (${n - current})`, {
        intent: "count",
        id,
        target,
        kind: "correction",
        quantity: n - current,
        corrects: c.handle,
        today: today(),
      });
    };
    return (
      <div style={box} onKeyDown={keys}>
        <div>
          Fix the count of {current} by {c.enteredBy} at {time(c.enteredAt)}
          {panel.lineNumber !== undefined ? ` on line ${panel.lineNumber}` : ""}. The difference is taken back out of stock, with your name.
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
          style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}
        >
          <label>
            Right number for this box <input ref={qtyRef} type="number" min={0} step={1} value={qty} onChange={(e) => setQty(e.target.value)} style={{ width: 90 }} />
          </label>
          <s-button variant="primary" onClick={save}>
            Save fix
          </s-button>
          <s-button onClick={props.onCancel}>Cancel</s-button>
        </form>
        {error ? <div style={{ color: "#b42318", marginTop: 6 }}>{error}</div> : null}
      </div>
    );
  }

  const line = panel.kind === "line" ? receipt.lines.find((l) => l.lineNumber === panel.lineNumber)! : null;
  const itemId = line ? line.itemId! : (panel as { itemId: string }).itemId;
  const lot = line ? lotByLine.get(line.lineNumber) : props.lots.find((l) => l.lineNumber === undefined && l.itemId === itemId);
  const lotCounts = lot ? (countsByLot.get(lot.handle) ?? []) : [];
  const firstCount = !lotCounts.length && lot?.shelfCount === undefined;
  const stock = onHand[itemId];
  const title = titles[itemId] ?? (panel.kind === "notOnInvoice" ? panel.title : `Variant ${itemId}`);
  const noPrice = line && line.price === null && !lot?.confirmedPrice;

  const save = () => {
    const n = Number(qty);
    if (!Number.isInteger(n) || n <= 0) return setError("Type how many are in this box: a whole number above 0.");
    let shelfCount: number | undefined;
    if (firstCount && shelf.trim() !== "") {
      shelfCount = Number(shelf);
      if (!Number.isInteger(shelfCount) || shelfCount < 0) return setError("A shelf count is a whole number, 0 or more.");
    }
    const target: CountTarget = line ? { lineNumber: line.lineNumber } : { notOnInvoice: itemId };
    const where = line ? `line ${line.lineNumber}` : `${title} (not on invoice)`;
    props.onSend(`+${n} on ${where}${shelfCount !== undefined ? `, shelf ${shelfCount}` : ""}`, {
      intent: "count",
      id: newId(),
      target,
      kind: "count",
      quantity: n,
      shelfCount,
      today: today(),
    });
  };

  return (
    <div style={box} onKeyDown={keys}>
      <div style={{ fontWeight: 600 }}>
        {line ? `Line ${line.lineNumber}${line.page ? `, page ${line.page}` : ""}: ` : "Not on this invoice: "}
        {title}
      </div>
      {line ? (
        <div style={small}>
          {line.vendorItemId ? <span style={mono}>{line.vendorItemId}</span> : null} {line.description} · {lot?.quantityReceived ?? 0} of{" "}
          {line.quantityInvoiced} received
          {lotCounts.length ? ` (${lotCounts.filter((c) => c.status !== "held").map((c) => `${c.quantity} by ${c.enteredBy}`).join(", ")})` : ""}
        </div>
      ) : (
        <div style={small}>
          The count is saved as held. It adds no stock until{" "}
          {props.deciders.length ? props.deciders.join(" or ") : "a person named in the app's settings"} receives it on this receipt.
        </div>
      )}
      {noPrice ? (
        <div style={{ color: "#b42318", marginTop: 6 }}>This line's price couldn't be read. Type the price from the page first (in the line below).</div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
          style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}
        >
          <label>
            How many in this box{" "}
            <input
              ref={qtyRef}
              type="number"
              min={1}
              step={1}
              value={qty}
              onChange={(e) => setQty(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  save();
                }
              }}
              style={{ width: 90, fontSize: 16 }}
            />
          </label>
          {firstCount && line ? (
            <label title="Optional. Before the first count, what is on the shelf now. If it differs from Shopify, on-hand is corrected first.">
              On the shelf now (optional){" "}
              <input
                type="number"
                min={0}
                step={1}
                value={shelf}
                onChange={(e) => setShelf(e.target.value)}
                onKeyDown={(e) => {
                  // A form with two fields and no submit button doesn't send on Enter by itself.
                  if (e.key === "Enter") {
                    e.preventDefault();
                    save();
                  }
                }}
                style={{ width: 80 }}
              />
              <span style={small}> Shopify says {stock ?? "—"}</span>
            </label>
          ) : null}
          <s-button variant="primary" onClick={save}>
            Save count
          </s-button>
          <s-button onClick={props.onCancel}>Cancel</s-button>
        </form>
      )}
      {error ? <div style={{ color: "#b42318", marginTop: 6 }}>{error}</div> : null}
    </div>
  );
}

function PageSection(props: {
  page: number;
  data: Data;
  lotByLine: Map<number, ReceivingLot>;
  countsByLot: Map<string, ReceivingCount[]>;
  lineTitle: (l: Line) => string;
  onCount: (lineNumber: number) => void;
  onFix: (count: ReceivingCount, lineNumber: number) => void;
}) {
  const { page, data, lotByLine, countsByLot } = props;
  const r = data.receipt;
  const open = r.status === "open" && !!data.staff;
  const pageFetcher = useFetcher<ActionData>();
  const lines = r.lines.filter((l) => (l.page ?? 0) === page);
  const done = r.pagesDone.find((p) => p.page === page);
  const canMark = page > 0 && canMarkPageDone(r as never, page, data.lots, countsByLot);
  const pageError = pageFetcher.data && !pageFetcher.data.ok ? pageFetcher.data.error : null;

  return (
    <s-section heading={page ? `Page ${page}` : "Lines"}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
        <thead>
          <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
            <th style={num}>Line</th>
            <th style={cell}>Code</th>
            <th style={cell}>Invoice description · product</th>
            <th style={num}>Invoiced</th>
            <th style={cell}>Received</th>
            <th style={cell}>Price</th>
            <th style={cell}>Status</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => {
            const idle = !l.itemId || l.quantityInvoiced === 0;
            const lot = lotByLine.get(l.lineNumber);
            const lineCounts = lot ? (countsByLot.get(lot.handle) ?? []) : [];
            return (
              <tr key={l.lineNumber} style={{ borderBottom: "1px solid #eee", color: idle ? "#999" : undefined }}>
                <td style={num}>{l.lineNumber}</td>
                <td style={{ ...cell, ...mono }}>{l.vendorItemId ?? "—"}</td>
                <td style={cell}>
                  {l.description}
                  <div style={small}>{l.itemId ? props.lineTitle(l) : l.quantityInvoiced === 0 ? "Nothing shipped" : "Skipped"}</div>
                </td>
                <td style={num}>{l.quantityInvoiced}</td>
                <td style={cell}>
                  {idle ? null : (
                    <Received
                      lot={lot}
                      line={l}
                      counts={lineCounts}
                      open={open}
                      onCount={() => props.onCount(l.lineNumber)}
                      onFix={(c) => props.onFix(c, l.lineNumber)}
                    />
                  )}
                </td>
                <td style={cell}>{idle ? (l.price ?? "") : <PriceCell line={l} lot={lot} open={open} />}</td>
                <td style={cell}>{idle ? null : <StatusBadge lot={lot} />}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {page > 0 ? (
        <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center" }}>
          {done ? (
            <span style={small}>
              Page done: {done.by}, {when(done.at)}
            </span>
          ) : open ? (
            <>
              <s-button
                disabled={!canMark || pageFetcher.state !== "idle"}
                onClick={() => pageFetcher.submit({ intent: "page", page } as never, { method: "post", encType: "application/json" })}
              >
                Mark page {page} done
              </s-button>
              {!canMark ? <span style={small}>Every product on the page needs at least one count first.</span> : null}
            </>
          ) : null}
          {pageError ? <span style={{ color: "#b42318" }}>{pageError}</span> : null}
        </div>
      ) : null}
    </s-section>
  );
}

function Received(props: {
  lot: ReceivingLot | undefined;
  line: Line;
  counts: ReceivingCount[];
  open: boolean;
  onCount: () => void;
  onFix: (c: ReceivingCount) => void;
}) {
  const { lot, line, counts } = props;
  const posted = quantityReceived(counts);
  const shown = lot?.quantityReceived ?? 0;
  return (
    <div>
      <div>
        <strong>{shown}</strong> of {line.quantityInvoiced}{" "}
        {props.open ? (
          <button type="button" style={linkButton} onClick={props.onCount}>
            Count
          </button>
        ) : null}
      </div>
      {lot?.shelfCount !== undefined ? (
        <div style={small}>
          Shelf {lot.shelfCount} (Shopify had {lot.onHandBefore})
        </div>
      ) : null}
      {counts.map((c) => (
        <div key={c.handle} style={small}>
          {c.kind === "correction" ? "fix " : ""}
          {c.quantity > 0 ? "+" : ""}
          {c.quantity} by {c.enteredBy}, {time(c.enteredAt)}
          {c.status === "pending" ? " · not confirmed" : ""}{" "}
          {props.open && c.kind === "count" && c.status === "posted" ? (
            <button type="button" style={linkButton} onClick={() => props.onFix(c)}>
              Fix
            </button>
          ) : null}
        </div>
      ))}
      {posted !== shown ? <div style={small}>Updating…</div> : null}
    </div>
  );
}

function PriceCell({ line, lot, open }: { line: Line; lot: ReceivingLot | undefined; open: boolean }) {
  const fetcher = useFetcher<ActionData>();
  const [typing, setTyping] = useState(false);
  const [price, setPrice] = useState("");
  const saving = fetcher.state !== "idle";
  const error = fetcher.state === "idle" && fetcher.data && !fetcher.data.ok ? fetcher.data.error : null;
  const offerNote =
    fetcher.state === "idle" && fetcher.data?.ok && "offer" in fetcher.data
      ? fetcher.data.offer === "older"
        ? "The offer kept its newer price."
        : fetcher.data.offer === "no_invoice_date"
          ? "The offer wasn't updated: this invoice has no date."
          : null
      : null;
  const submit = (typedPrice?: string) =>
    fetcher.submit({ intent: "price", lineNumber: line.lineNumber, typedPrice, today: today() } as never, {
      method: "post",
      encType: "application/json",
    });

  if (lot?.confirmedPrice) {
    const changed = line.price !== null && lot.confirmedPrice.amount !== line.price;
    return (
      <div>
        ✓ {lot.confirmedPrice.amount}
        <div style={small}>
          {changed ? `read ${line.price}; ` : ""}
          {lot.priceConfirmedBy}
          {lot.priceConfirmedAt ? `, ${time(lot.priceConfirmedAt)}` : ""}
        </div>
        {offerNote ? <div style={small}>{offerNote}</div> : null}
      </div>
    );
  }
  return (
    <div>
      <div>
        {line.price ?? <span style={{ color: "#b42318" }}>Not read</span>}
        {line.page ? <span style={small}> · page {line.page}</span> : null}
      </div>
      {open ? (
        typing || line.price === null ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (price.trim()) submit(price);
            }}
            style={{ display: "flex", gap: 4, marginTop: 4 }}
          >
            <input value={price} onChange={(e) => setPrice(e.target.value)} placeholder="From the page" style={{ width: 90 }} aria-label={`Price for line ${line.lineNumber}`} />
            <s-button disabled={saving || !price.trim()} onClick={() => submit(price)}>
              Save
            </s-button>
            {line.price !== null ? (
              <button type="button" style={linkButton} onClick={() => setTyping(false)}>
                Cancel
              </button>
            ) : null}
          </form>
        ) : (
          <div style={{ display: "flex", gap: 6, marginTop: 4, alignItems: "center" }}>
            <s-button disabled={saving} onClick={() => submit()}>
              Price OK
            </s-button>
            <button type="button" style={linkButton} onClick={() => setTyping(true)}>
              Page says different
            </button>
          </div>
        )
      ) : null}
      {saving ? <div style={small}>Saving…</div> : null}
      {error ? <div style={{ color: "#b42318", fontSize: 12 }}>{error}</div> : null}
    </div>
  );
}

function StatusBadge({ lot }: { lot: ReceivingLot | undefined }) {
  const status = lot?.status ?? "open";
  const tone = status === "checked" ? "success" : status === "open" ? "neutral" : "warning";
  return <s-badge tone={tone as never}>{status === "checked" ? "Checked" : status === "open" ? "Open" : status}</s-badge>;
}

function NotOnInvoiceRow(props: {
  lot: ReceivingLot;
  counts: ReceivingCount[];
  title: string;
  canDecide: boolean;
}) {
  const { lot, counts } = props;
  const fetcher = useFetcher<ActionData>();
  const [price, setPrice] = useState("");
  const held = counts.filter((c) => c.status === "held").reduce((s, c) => s + c.quantity, 0);
  const error = fetcher.state === "idle" && fetcher.data && !fetcher.data.ok ? fetcher.data.error : null;
  return (
    <div style={{ borderBottom: "1px solid #eee", padding: "8px 0", fontSize: 13 }}>
      <div style={{ fontWeight: 600 }}>{props.title}</div>
      <div style={small}>
        {lot.confirmedPrice
          ? `Received at ${lot.confirmedPrice.amount} by ${lot.priceConfirmedBy}: ${lot.quantityReceived} added to stock.`
          : `${held} counted and held, no stock added.`}{" "}
        {counts.map((c) => `${c.quantity > 0 ? "+" : ""}${c.quantity} by ${c.enteredBy}`).join(", ")}
      </div>
      {!lot.confirmedPrice && props.canDecide ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            fetcher.submit({ intent: "decide", itemId: lot.itemId, price } as never, { method: "post", encType: "application/json" });
          }}
          style={{ display: "flex", gap: 6, marginTop: 4, alignItems: "center" }}
        >
          <input value={price} onChange={(e) => setPrice(e.target.value)} placeholder="Unit price" style={{ width: 90 }} aria-label="Unit price" />
          <s-button
            disabled={!price.trim() || fetcher.state !== "idle"}
            onClick={() => fetcher.submit({ intent: "decide", itemId: lot.itemId, price } as never, { method: "post", encType: "application/json" })}
          >
            Receive on this receipt
          </s-button>
        </form>
      ) : null}
      {error ? <div style={{ color: "#b42318", fontSize: 12 }}>{error}</div> : null}
    </div>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
