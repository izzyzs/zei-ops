import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { useAppBridge } from "@shopify/app-bridge-react";
import { similarTags, startingCost, tagKey, type HistoryEntry, type ReceivingCount, type ReceivingLot, type TagPick } from "@zei-ops/core";
import { receivingLocation, stockLevels, variantTitles, type ReceivingProduct } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore, receivingConfig, staffName } from "../zei.server";
import { healLots, receivingRecordsFor, runAction, type ReceivingAction } from "../receiving.server";

/**
 * One invoice (Receive stock, flow step 3): scan a product from a box, type
 * how many are in it and the cost from the invoice line, and save. Stock goes
 * up right away, on one lot per product per invoice (C4), and the
 * distributor's offer takes the cost (O2). A mistyped count is fixed with a
 * correction; a cost is changed on its own. A closed invoice is completed,
 * not locked: the same saves work on it and each is logged (C5).
 */

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const handle = params.handle ?? "";
  let found;
  try {
    found = await receivingRecordsFor(graphql, session.shop, handle);
  } catch {
    throw new Response("No such invoice", { status: 404 });
  }
  const { records, receipt, distributor } = found;
  const [rawLots, counts, location] = await Promise.all([
    records.lotsForReceipt(handle),
    records.countsForReceipt(handle),
    receivingLocation(graphql, receivingConfig.location()).catch((e: Error) => ({ id: "", name: "", error: e.message })),
  ]);
  let lots = rawLots;
  try {
    assertWritableStore(session.shop);
    lots = await healLots(records, handle, rawLots, counts);
  } catch {
    // Not a writable store: show the lots as they are.
  }
  const itemIds = [...new Set(lots.map((l) => l.itemId))];
  const [titles, stock] = await Promise.all([
    variantTitles(graphql, itemIds),
    location.id ? stockLevels(graphql, location.id, itemIds) : Promise.resolve(new Map()),
  ]);
  const { id: _id, ...rest } = receipt;
  return {
    receipt: rest,
    distributor: distributor.name,
    lots: lots.sort((a, b) => a.dateReceived.localeCompare(b.dateReceived) || a.handle.localeCompare(b.handle)),
    counts,
    titles: Object.fromEntries(titles),
    onHand: Object.fromEntries([...stock].map(([k, v]) => [k, v.onHand as number | null])),
    location: "error" in location ? { name: "", error: location.error } : { name: location.name, error: "" },
    staff: staffName(session),
    existed: new URL(request.url).searchParams.get("existed") === "1",
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const body = (await request.json()) as ReceivingAction;
  try {
    if (body.intent !== "lookup" && body.intent !== "product") assertWritableStore(session.shop);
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

const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const time = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const newId = () => crypto.randomUUID();

const small = { fontSize: 12, color: "#616161" } as const;
const mono = { fontFamily: "ui-monospace, monospace" } as const;
const linkButton = { background: "none", border: "none", padding: 0, color: "#005bd3", cursor: "pointer", fontSize: 12 } as const;
const box = { border: "1px solid #ccc", borderRadius: 8, padding: 12, margin: "12px 0", background: "#fafafa" } as const;
const errorText = { color: "#b42318", marginTop: 6 } as const;

/** A save on its way to Shopify, kept on screen until it is saved or dismissed. */
interface Outgoing {
  id: string;
  label: string;
  body: ReceivingAction;
}

/** What the panel under the scan field is open on. */
type Panel =
  | { kind: "product"; product: ReceivingProduct }
  | { kind: "pick"; code: string; items: ReceivingProduct[] }
  | { kind: "notFound"; code: string }
  | { kind: "quickAdd"; barcode: string }
  | { kind: "fix"; count: ReceivingCount }
  | { kind: "cost"; lot: ReceivingLot };

/** A price as typed: 12, 12.5, $12.50 → "12.50", or null. */
function price(text: string): string | null {
  const t = text.trim().replace(/^\$/, "");
  return /^\d+(\.\d{1,2})?$/.test(t) ? Number(t).toFixed(2) : null;
}

export default function InvoicePage() {
  const data = useLoaderData<typeof loader>();
  const { receipt: r, distributor, lots, counts, titles, staff, existed } = data;
  const closed = r.status === "closed";
  const revalidator = useRevalidator();
  const lookup = useFetcher<ActionData>();
  const tagsFetcher = useFetcher<ActionData>();
  const tags = tagsFetcher.data?.ok && tagsFetcher.data.intent === "tags" && "tags" in tagsFetcher.data ? (tagsFetcher.data.tags as string[]) : null;
  const shopify = useAppBridge();
  const scanRef = useRef<HTMLInputElement>(null);

  const [code, setCode] = useState("");
  const [message, setMessage] = useState<{ tone: "info" | "warning" | "critical"; text: string } | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [outbox, setOutbox] = useState<Outgoing[]>([]);
  const busy = outbox.length > 0;
  const lastCode = useRef("");

  const countsByLot = useMemo(() => {
    const m = new Map<string, ReceivingCount[]>();
    for (const c of counts) m.set(c.lotHandle, [...(m.get(c.lotHandle) ?? []), c]);
    for (const list of m.values()) list.sort((a, b) => a.enteredAt.localeCompare(b.enteredAt));
    return m;
  }, [counts]);
  const lotByItem = useMemo(() => new Map(lots.map((l) => [l.itemId, l])), [lots]);
  const outboxIds = new Set(outbox.map((o) => o.id));
  const pending = counts.filter((c) => c.status === "pending" && !outboxIds.has(c.handle.slice(3)));
  const units = lots.reduce((s, l) => s + l.quantityReceived, 0);
  const subtotal = lots.reduce((s, l) => s + l.quantityReceived * Number(l.enteredCost?.amount ?? 0), 0);

  const focusScan = useCallback(() => setTimeout(() => scanRef.current?.focus(), 0), []);

  // Everyone receiving the same invoice sees the others' counts: refresh every 10 seconds while nothing is being typed.
  useEffect(() => {
    const t = setInterval(() => {
      const typing = document.activeElement instanceof HTMLInputElement && document.activeElement !== scanRef.current;
      if (document.visibilityState === "visible" && revalidator.state === "idle" && !typing && !busy && !panel) revalidator.revalidate();
    }, 10_000);
    return () => clearInterval(t);
  }, [revalidator, busy, panel]);

  // The product a scan or a pick found.
  useEffect(() => {
    const d = lookup.data;
    if (lookup.state !== "idle" || !d) return;
    if (!d.ok) {
      setMessage({ tone: "critical", text: d.error });
      return;
    }
    if (d.intent !== "lookup" && d.intent !== "product") return;
    const items = "items" in d ? (d.items as ReceivingProduct[]) : [];
    if (!items.length) setPanel({ kind: "notFound", code: lastCode.current });
    else if (items.length === 1) setPanel({ kind: "product", product: items[0]! });
    else setPanel({ kind: "pick", code: lastCode.current, items });
  }, [lookup.state, lookup.data]);

  // The store's tags, loaded once, when Quick add first opens.
  useEffect(() => {
    if (panel?.kind === "quickAdd" && !tags && tagsFetcher.state === "idle" && !tagsFetcher.data) {
      tagsFetcher.submit({ intent: "tags" }, { method: "post", encType: "application/json" });
    }
  }, [panel, tags, tagsFetcher]);

  function onScan(raw: string) {
    const c = raw.trim();
    setCode("");
    if (!c) return;
    lastCode.current = c;
    setMessage(null);
    setPanel(null);
    lookup.submit({ intent: "lookup", code: c }, { method: "post", encType: "application/json" });
  }

  async function searchByName() {
    // The product picker: products here have one "Default Title" variant.
    const picked = await shopify.resourcePicker({ type: "product", multiple: false, filter: { variants: false } });
    const v: any = (picked?.[0] as any)?.variants?.[0];
    if (!v?.id) return;
    lastCode.current = "";
    setMessage(null);
    lookup.submit({ intent: "product", itemId: String(v.id).split("/").pop()! }, { method: "post", encType: "application/json" });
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

  const titleOf = (itemId: string) => titles[itemId] ?? `Variant ${itemId}`;

  return (
    <s-page heading={`${distributor} · INV ${r.invoiceNumber}`}>
      <s-link slot="breadcrumb-actions" href="/app/receive">
        Receive stock
      </s-link>
      {existed ? (
        <s-banner tone="info">
          This invoice was already opened by {r.startedBy} on {when(r.startedAt)}, so it opened again instead of a new one.
        </s-banner>
      ) : null}
      {closed ? (
        <s-banner tone="info">
          Closed by {r.closedBy ?? "?"}{r.closedAt ? ` on ${when(r.closedAt)}` : ""}. It can still be changed: every count, fix or cost
          change made now is saved and recorded in the history below with your name.
        </s-banner>
      ) : null}
      {!staff ? <s-banner tone="warning">Your Shopify sign-in didn't give a staff name, so you can't receive. Reload the app.</s-banner> : null}
      {data.location.error ? <s-banner tone="critical">{data.location.error}</s-banner> : null}

      <s-section heading={closed ? "Closed invoice" : "Open invoice"}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 8, fontSize: 13 }}>
          <div>Invoice date: {r.invoiceDate}</div>
          <div>
            Opened by {r.startedBy}, {when(r.startedAt)}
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
          <div>
            {lots.length} product{lots.length === 1 ? "" : "s"} · {units} unit{units === 1 ? "" : "s"} · ${subtotal.toFixed(2)} at cost
          </div>
          {closed && r.freight ? (
            <div>
              Freight ${r.freight.amount}
              {r.invoiceDiscount ? ` · discount $${r.invoiceDiscount.amount}` : ""}
            </div>
          ) : null}
          {data.location.name ? <div>Stock is added at {data.location.name}</div> : null}
        </div>
      </s-section>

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
          <s-button onClick={searchByName} disabled={!staff}>
            Search by name
          </s-button>
          {lookup.state !== "idle" ? <span style={small}>Looking it up…</span> : null}
        </form>
        {message ? <s-banner tone={message.tone}>{message.text}</s-banner> : null}

        {panel ? (
          <PanelView
            panel={panel}
            lotByItem={lotByItem}
            countsByLot={countsByLot}
            titleOf={titleOf}
            distributor={distributor}
            tags={tags}
            tagsError={tagsFetcher.data && !tagsFetcher.data.ok ? tagsFetcher.data.error : null}
            onQuickAdd={(barcode) => setPanel({ kind: "quickAdd", barcode })}
            onPick={(product) => setPanel({ kind: "product", product })}
            onSearch={searchByName}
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
            {pending.length} count{pending.length === 1 ? " isn't" : "s aren't"} confirmed by Shopify yet, so the stock may not have gone in.
            Press Retry; it never adds stock twice.
            {pending.map((c) => (
              <div key={c.handle} style={{ marginTop: 4 }}>
                {describeCount(c, lots, titleOf)}{" "}
                <s-button
                  onClick={() =>
                    setOutbox((o) => [
                      ...o,
                      { id: c.handle.slice(3), label: describeCount(c, lots, titleOf), body: { intent: "retry", countHandle: c.handle, today: today() } },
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

      <s-section heading="Received on this invoice">
        {lots.length ? (
          <ReceivedTable
            data={data}
            countsByLot={countsByLot}
            titleOf={titleOf}
            onFix={(count) => {
              setPanel({ kind: "fix", count });
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
            onCost={(lot) => {
              setPanel({ kind: "cost", lot });
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />
        ) : (
          <s-paragraph>Nothing yet. Scan the first product from a box.</s-paragraph>
        )}
      </s-section>

      <CloseSection data={data} onDone={() => revalidator.revalidate()} />

      {r.history.length ? (
        <s-section heading="History">
          <s-unordered-list>
            {[...r.history].reverse().map((h, i) => (
              <s-list-item key={i}>{describeHistory(h, lots, titleOf)}</s-list-item>
            ))}
          </s-unordered-list>
        </s-section>
      ) : null}
    </s-page>
  );
}

function describeCount(c: ReceivingCount, lots: ReceivingLot[], titleOf: (itemId: string) => string): string {
  const lot = lots.find((l) => l.handle === c.lotHandle);
  return `${lot ? titleOf(lot.itemId) : c.lotHandle}: ${c.quantity > 0 ? "+" : ""}${c.quantity} by ${c.enteredBy}, ${time(c.enteredAt)}`;
}

function describeHistory(h: HistoryEntry, lots: ReceivingLot[], titleOf: (itemId: string) => string): string {
  const product = (lotHandle: string) => {
    const lot = lots.find((l) => l.handle === lotHandle);
    return lot ? titleOf(lot.itemId) : lotHandle;
  };
  const who = `${h.by}, ${time(h.at)}`;
  switch (h.what) {
    case "close":
      return h.previous
        ? `Freight changed from $${h.previous.freight} to $${h.freight}, discount from $${h.previous.invoiceDiscount} to $${h.invoiceDiscount} (${who})`
        : `Closed with freight $${h.freight}${Number(h.invoiceDiscount) > 0 ? ` and discount $${h.invoiceDiscount}` : ""} (${who})`;
    case "reopen":
      return `Reopened (${who})`;
    case "cost":
      return `${product(h.lotHandle)}: cost ${h.old ? `$${h.old}` : "none"} → $${h.new} (${who})`;
    case "count":
      return `${product(h.lotHandle)}: ${h.kind === "count" ? "counted after close" : "count fixed after close"}, units ${h.old} → ${h.new} (${who})`;
  }
}

/** Sends one save and shows "Not saved" with Retry until it goes through. */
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
      Not saved: {item.label}. {failed} <s-button onClick={submit}>Retry</s-button> <s-button onClick={() => onDone(item.id)}>Dismiss</s-button>
    </s-banner>
  );
}

function PanelView(props: {
  panel: Panel;
  lotByItem: Map<string, ReceivingLot>;
  countsByLot: Map<string, ReceivingCount[]>;
  titleOf: (itemId: string) => string;
  distributor: string;
  tags: string[] | null;
  tagsError: string | null;
  onQuickAdd: (barcode: string) => void;
  onPick: (product: ReceivingProduct) => void;
  onSearch: () => void;
  onCancel: () => void;
  onSend: (label: string, body: ReceivingAction) => void;
}) {
  const { panel } = props;
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") props.onCancel();
  };

  if (panel.kind === "pick") {
    return (
      <div style={box} onKeyDown={keys}>
        <div>More than one product has the code {panel.code}. Which one is in the box?</div>
        {panel.items.map((p) => (
          <div key={p.itemId} style={{ marginTop: 6 }}>
            <s-button onClick={() => props.onPick(p)}>
              {p.title} {p.sku ? `(SKU ${p.sku})` : ""}
            </s-button>
          </div>
        ))}
        <div style={{ marginTop: 8 }}>
          <s-button onClick={props.onCancel}>Cancel</s-button>
        </div>
      </div>
    );
  }

  if (panel.kind === "notFound") {
    return (
      <div style={box} onKeyDown={keys}>
        <div style={{ fontWeight: 600 }}>No product has the code {panel.code}.</div>
        <div style={small}>If the label didn't scan right, search for the product by name. A product the store doesn't have yet is added with Quick add.</div>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <s-button variant="primary" onClick={() => props.onQuickAdd(panel.code)}>
            Quick add
          </s-button>
          <s-button onClick={props.onSearch}>Search by name</s-button>
          <s-button onClick={props.onCancel}>Cancel</s-button>
        </div>
      </div>
    );
  }

  if (panel.kind === "quickAdd") return <QuickAddPanel barcode={panel.barcode} {...props} keys={keys} />;
  if (panel.kind === "fix") return <FixPanel count={panel.count} {...props} keys={keys} />;
  if (panel.kind === "cost") return <CostPanel lot={panel.lot} {...props} keys={keys} />;
  return <ProductPanel product={panel.product} {...props} keys={keys} />;
}

type PanelProps = Parameters<typeof PanelView>[0] & { keys: (e: React.KeyboardEvent) => void };

function useFocus() {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // After the scanner's Enter has finished, so the next keys land here.
    const t = setTimeout(() => ref.current?.focus(), 50);
    return () => clearTimeout(t);
  }, []);
  return ref;
}

const enterSaves = (save: () => void) => (e: React.KeyboardEvent) => {
  if (e.key === "Enter") {
    e.preventDefault();
    save();
  }
};

function ProductPanel({ product, lotByItem, countsByLot, onSend, onCancel, keys }: PanelProps & { product: ReceivingProduct }) {
  const lot = lotByItem.get(product.itemId);
  const lotCounts = lot ? (countsByLot.get(lot.handle) ?? []) : [];
  const start = startingCost({ lotCost: lot?.enteredCost?.amount, offerCost: product.offer?.unitCost.amount, shopifyCost: product.shopifyCost });
  const firstCount = !lot || (!lotCounts.length && lot.shelfCount === undefined);
  const [qty, setQty] = useState("");
  const [cost, setCost] = useState(start.cost);
  const [shelf, setShelf] = useState("");
  const [error, setError] = useState("");
  const qtyRef = useFocus();
  const blocked = !product.tracked
    ? `Shopify doesn't track stock for this product. Turn on "Track quantity" on it in Admin first.`
    : product.onHand === null
      ? "This product isn't stocked at the receiving location. Add it there in Admin first."
      : null;

  const save = () => {
    if (blocked) return;
    const n = Number(qty);
    if (qty.trim() === "" || !Number.isInteger(n) || n <= 0) return setError("Type how many are in this box: a whole number above 0.");
    const c = price(cost);
    if (!c) return setError("Type the cost per unit from the invoice line, like 2.50.");
    let shelfCount: number | undefined;
    if (firstCount && shelf.trim() !== "") {
      shelfCount = Number(shelf);
      if (!Number.isInteger(shelfCount) || shelfCount < 0) return setError("A shelf count is a whole number, 0 or more.");
    }
    const costNote = lot?.enteredCost && lot.enteredCost.amount !== c ? `, cost ${lot.enteredCost.amount} → ${c}` : "";
    onSend(`+${n} ${product.title}${costNote}${shelfCount !== undefined ? `, shelf ${shelfCount}` : ""}`, {
      intent: "count",
      id: newId(),
      itemId: product.itemId,
      vendorItemId: product.offer?.vendorItemId,
      kind: "count",
      quantity: n,
      cost: c,
      shelfCount,
      today: today(),
    });
  };

  const sourceNote = {
    lot: "this invoice's cost so far",
    offer: `this distributor's last cost${product.offer?.priceDate ? ` (${product.offer.priceDate})` : ""}`,
    shopify: "Shopify's cost per item",
    none: "no cost on file: type it from the invoice",
  }[start.source];

  return (
    <div style={box} onKeyDown={keys}>
      <div style={{ fontWeight: 600 }}>{product.title}</div>
      <div style={small}>
        {product.barcodes.length ? <span style={mono}>{product.barcodes.join(", ")}</span> : null}
        {product.offer?.vendorItemId ? (
          <>
            {" "}
            · item <span style={mono}>{product.offer.vendorItemId}</span>
          </>
        ) : null}{" "}
        · Shopify on-hand {product.onHand ?? "—"}
      </div>
      <div style={small}>
        {lot
          ? `On this invoice so far: ${lot.quantityReceived}${lotCounts.length ? ` (${lotCounts.map((c) => `${c.quantity > 0 ? "+" : ""}${c.quantity} ${c.enteredBy}`).join(", ")})` : ""}`
          : "Not received on this invoice yet."}
      </div>
      {blocked ? (
        <div style={errorText}>{blocked}</div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
          style={{ display: "flex", gap: 16, alignItems: "flex-end", flexWrap: "wrap", marginTop: 8 }}
        >
          <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            How many in this box
            <input ref={qtyRef} type="number" min={1} step={1} value={qty} onChange={(e) => setQty(e.target.value)} onKeyDown={enterSaves(save)} style={{ width: 100, fontSize: 16 }} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 2 }} title="Free goods (no charge on the invoice): type 0. A $0 cost never changes this distributor's offer.">
            Cost per unit ($)
            <input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} onKeyDown={enterSaves(save)} style={{ width: 100, fontSize: 16 }} />
            <span style={small}>{sourceNote}</span>
          </label>
          {firstCount ? (
            <label style={{ display: "flex", flexDirection: "column", gap: 2 }} title="Optional. What is on the shelf now, before this delivery. If it differs from Shopify, on-hand is corrected first.">
              On the shelf now (optional)
              <input type="number" min={0} step={1} value={shelf} onChange={(e) => setShelf(e.target.value)} onKeyDown={enterSaves(save)} style={{ width: 100 }} />
              <span style={small}>Shopify says {product.onHand ?? "—"}</span>
            </label>
          ) : null}
          <s-button variant="primary" onClick={save}>
            Save count
          </s-button>
          <s-button onClick={onCancel}>Cancel</s-button>
        </form>
      )}
      {error ? <div style={errorText}>{error}</div> : null}
    </div>
  );
}

function QuickAddPanel({ barcode: scanned, distributor, tags, tagsError, onSend, onCancel, keys }: PanelProps & { barcode: string }) {
  const [barcode, setBarcode] = useState(scanned);
  const [title, setTitle] = useState("");
  const [retail, setRetail] = useState("");
  const [cost, setCost] = useState("");
  const [qty, setQty] = useState("");
  const [picked, setPicked] = useState<TagPick[]>([]);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const titleRef = useFocus();

  const pickedKeys = new Set(picked.map((t) => tagKey(t.name)));
  const suggestions = tags ? similarTags(typed, tags, 8).filter((t) => !pickedKeys.has(tagKey(t))) : [];
  const exact = tags?.find((t) => tagKey(t) === tagKey(typed));
  const canCreate = !!typed.trim() && !exact && !pickedKeys.has(tagKey(typed)) && !typed.includes(",");
  const addTag = (pick: TagPick) => {
    setPicked((p) => [...p, pick]);
    setTyped("");
  };

  const save = () => {
    if (!barcode.trim()) return setError("Scan or type the barcode.");
    if (!title.trim()) return setError("Type the product's title.");
    const r = price(retail);
    if (!r) return setError("Type the retail price, like 6.99.");
    const c = price(cost);
    if (!c) return setError("Type the cost per unit from the invoice line, like 2.50.");
    const n = Number(qty);
    if (qty.trim() === "" || !Number.isInteger(n) || n <= 0) return setError("Type how many are in this box: a whole number above 0.");
    if (typed.trim()) return setError(`Pick "${typed.trim()}" from the tag list, choose Create tag, or clear it.`);
    onSend(`Quick add ${title.trim()} +${n}`, {
      intent: "quickAdd",
      id: newId(),
      barcode: barcode.trim(),
      title: title.trim(),
      price: r,
      cost: c,
      quantity: n,
      tags: picked,
      today: today(),
    });
  };

  const field = { display: "flex", flexDirection: "column", gap: 2, fontSize: 13 } as const;
  return (
    <div style={box} onKeyDown={keys}>
      <div style={{ fontWeight: 600 }}>Quick add a new product</div>
      <div style={small}>
        It is created in Shopify with vendor {distributor}, the barcode as its SKU, and no stock, then this box's count is received on this
        invoice.
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 12, marginTop: 8 }}>
        <label style={field}>
          Barcode
          <input value={barcode} onChange={(e) => setBarcode(e.target.value)} style={mono} />
        </label>
        <label style={{ ...field, gridColumn: "span 2" }}>
          Title
          <input ref={titleRef} value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label style={field}>
          Retail price ($)
          <input inputMode="decimal" value={retail} onChange={(e) => setRetail(e.target.value)} />
        </label>
        <label style={field}>
          Cost per unit ($)
          <input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} />
        </label>
        <label style={field}>
          How many in this box
          <input type="number" min={1} step={1} value={qty} onChange={(e) => setQty(e.target.value)} />
        </label>
      </div>
      <div style={{ marginTop: 10, fontSize: 13 }}>
        Tags{" "}
        {picked.map((t) => (
          <span key={t.name} style={{ display: "inline-block", background: "#e3e3e3", borderRadius: 10, padding: "1px 8px", margin: "0 4px 4px 0" }}>
            {t.name}
            {t.create ? " (new)" : ""}{" "}
            <button type="button" style={linkButton} onClick={() => setPicked((p) => p.filter((x) => x.name !== t.name))} aria-label={`Remove ${t.name}`}>
              ×
            </button>
          </span>
        ))}
        <div style={{ position: "relative", marginTop: 4 }}>
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (exact && !pickedKeys.has(tagKey(exact))) addTag({ name: exact });
              }
            }}
            placeholder={tags ? "Type to find a tag" : tagsError ? "Tags couldn't be loaded" : "Loading the store's tags…"}
            disabled={!tags}
            style={{ width: 260 }}
          />
          {typed.trim() ? (
            <div style={{ border: "1px solid #ddd", background: "#fff", borderRadius: 6, padding: 6, marginTop: 4, width: 320 }}>
              {suggestions.map((t) => (
                <div key={t}>
                  <button type="button" style={{ ...linkButton, fontSize: 13 }} onClick={() => addTag({ name: t })}>
                    {t}
                  </button>
                </div>
              ))}
              {!suggestions.length ? <div style={small}>No tag like that in the store.</div> : null}
              {canCreate ? (
                <div style={{ marginTop: 6, borderTop: "1px solid #eee", paddingTop: 6 }}>
                  {suggestions.length ? <div style={small}>Check the tags above first: a new tag is only for something the store has never tagged.</div> : null}
                  <s-button onClick={() => addTag({ name: typed.trim().replace(/\s+/g, " "), create: true })}>Create tag "{typed.trim()}"</s-button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        {tagsError ? <div style={errorText}>{tagsError}</div> : null}
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
        <s-button variant="primary" onClick={save}>
          Create and receive
        </s-button>
        <s-button onClick={onCancel}>Cancel</s-button>
      </div>
      {error ? <div style={errorText}>{error}</div> : null}
    </div>
  );
}

function FixPanel({ count: c, countsByLot, titleOf, lotByItem, onSend, onCancel, keys }: PanelProps & { count: ReceivingCount }) {
  const [qty, setQty] = useState("");
  const [error, setError] = useState("");
  const ref = useFocus();
  const taken = (countsByLot.get(c.lotHandle) ?? []).filter((x) => x.kind === "correction" && x.corrects === c.handle).reduce((s, x) => s - x.quantity, 0);
  const current = c.quantity - taken;
  const lot = [...lotByItem.values()].find((l) => l.handle === c.lotHandle);
  const save = () => {
    const n = Number(qty);
    if (qty.trim() === "" || !Number.isInteger(n) || n < 0) return setError("Type the right number for this box: 0 or more.");
    if (n >= current) return setError(n === current ? "That's what it already says." : "To add more, scan the product and add a new count.");
    if (!lot) return setError("This count's product wasn't found. Reload the page.");
    onSend(`fix ${titleOf(lot.itemId)} ${current} → ${n} (${n - current})`, {
      intent: "count",
      id: newId(),
      itemId: lot.itemId,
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
        {lot ? ` on ${titleOf(lot.itemId)}` : ""}. The difference is taken back out of stock, with your name.
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}
      >
        <label>
          Right number for this box{" "}
          <input ref={ref} type="number" min={0} step={1} value={qty} onChange={(e) => setQty(e.target.value)} onKeyDown={enterSaves(save)} style={{ width: 90 }} />
        </label>
        <s-button variant="primary" onClick={save}>
          Save fix
        </s-button>
        <s-button onClick={onCancel}>Cancel</s-button>
      </form>
      {error ? <div style={errorText}>{error}</div> : null}
    </div>
  );
}

function CostPanel({ lot, titleOf, onSend, onCancel, keys }: PanelProps & { lot: ReceivingLot }) {
  const [cost, setCost] = useState(lot.enteredCost?.amount ?? "");
  const [error, setError] = useState("");
  const ref = useFocus();
  const save = () => {
    const c = price(cost);
    if (!c) return setError("Type the cost per unit from the invoice line, like 2.50.");
    if (c === lot.enteredCost?.amount) return onCancel();
    onSend(`cost ${titleOf(lot.itemId)} ${lot.enteredCost?.amount ?? "none"} → ${c}`, { intent: "cost", lotHandle: lot.handle, cost: c });
  };
  return (
    <div style={box} onKeyDown={keys}>
      <div>
        Change the cost of {titleOf(lot.itemId)} on this invoice. It applies to all {lot.quantityReceived} units and updates the
        distributor's cost for it. The change is logged with your name.
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}
      >
        <label>
          Cost per unit ($) <input ref={ref} inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} onKeyDown={enterSaves(save)} style={{ width: 100 }} />
        </label>
        <s-button variant="primary" onClick={save}>
          Save cost
        </s-button>
        <s-button onClick={onCancel}>Cancel</s-button>
      </form>
      {error ? <div style={errorText}>{error}</div> : null}
    </div>
  );
}

function ReceivedTable(props: {
  data: Data;
  countsByLot: Map<string, ReceivingCount[]>;
  titleOf: (itemId: string) => string;
  onFix: (count: ReceivingCount) => void;
  onCost: (lot: ReceivingLot) => void;
}) {
  const { data, countsByLot, titleOf } = props;
  const closed = data.receipt.status === "closed";
  return (
    <>
      <style>{`
        .zei-received th, .zei-received td { padding: 8px 12px 8px 0; vertical-align: top; }
        .zei-received th { font-weight: 600; white-space: nowrap; }
        .zei-received td.num, .zei-received th.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
      `}</style>
      <table className="zei-received" style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
        <thead>
          <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
            <th>Product</th>
            <th>Counts</th>
            <th className="num">Units</th>
            <th className="num">Cost</th>
            {closed ? <th className="num">Unit cost with freight</th> : null}
            <th className="num">On hand</th>
          </tr>
        </thead>
        <tbody>
          {data.lots.map((lot) => {
            const list = countsByLot.get(lot.handle) ?? [];
            return (
              <tr key={lot.handle} style={{ borderBottom: "1px solid #eee" }}>
                <td>
                  {titleOf(lot.itemId)}
                  {lot.vendorItemId ? <div style={{ ...small, ...mono }}>{lot.vendorItemId}</div> : null}
                  {lot.shelfCount !== undefined ? (
                    <div style={small}>
                      Shelf count {lot.shelfCount} (Shopify had {lot.onHandBefore ?? "?"})
                    </div>
                  ) : null}
                </td>
                <td>
                  {list.map((c) => (
                    <div key={c.handle} style={{ whiteSpace: "nowrap" }}>
                      {c.quantity > 0 ? "+" : ""}
                      {c.quantity} {c.enteredBy} <span style={small}>{time(c.enteredAt)}</span>
                      {c.status === "pending" ? <span style={{ ...small, color: "#b42318" }}> not confirmed</span> : null}
                      {c.kind === "count" && c.status === "posted" && data.staff ? (
                        <>
                          {" "}
                          <button type="button" style={linkButton} onClick={() => props.onFix(c)}>
                            Fix
                          </button>
                        </>
                      ) : null}
                    </div>
                  ))}
                </td>
                <td className="num">{lot.quantityReceived}</td>
                <td className="num">
                  {lot.enteredCost ? `$${lot.enteredCost.amount}` : "—"}{" "}
                  {data.staff ? (
                    <button type="button" style={linkButton} onClick={() => props.onCost(lot)}>
                      Change
                    </button>
                  ) : null}
                </td>
                {closed ? <td className="num">{lot.unitCostPaid ? `$${lot.unitCostPaid.amount}` : "—"}</td> : null}
                <td className="num">{data.onHand[lot.itemId] ?? "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

/**
 * Close invoice (flow step 5) and Reopen (step 6). Close asks for freight and
 * an optional invoice discount, spreads them over the lots by value, and
 * needs the paper confirmation. On a closed invoice the same form changes
 * freight or the discount (logged with the values replaced, C5).
 */
function CloseSection({ data, onDone }: { data: Data; onDone: () => void }) {
  const { receipt: r, lots, staff } = data;
  const closed = r.status === "closed";
  const fetcher = useFetcher<ActionData>();
  const reopen = useFetcher<ActionData>();
  const [freight, setFreight] = useState(r.freight?.amount ?? "");
  const [discount, setDiscount] = useState(r.invoiceDiscount?.amount ?? "");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);

  const units = lots.reduce((s, l) => s + l.quantityReceived, 0);
  const subtotal = lots.reduce((s, l) => s + l.quantityReceived * Number(l.enteredCost?.amount ?? 0), 0);
  const f = price(freight || "0");
  const d = discount.trim() ? price(discount) : "0.00";
  const total = f && d ? subtotal + Number(f) - Number(d) : null;
  const pendingCount = data.counts.filter((c) => c.status === "pending").length;

  useEffect(() => {
    const out = fetcher.data;
    if (fetcher.state !== "idle" || !out) return;
    if (!out.ok) return setError(out.error);
    const result = out.intent === "close" && "result" in out ? out.result : null;
    if (result && !result.ok) return setError(result.reason);
    setError("");
    setConfirmed(false);
    setEditing(false);
    onDone();
  }, [fetcher.state, fetcher.data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (reopen.state === "idle" && reopen.data?.ok) onDone();
  }, [reopen.state, reopen.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = () => {
    if (!f) return setError("Type the freight like 12.50, or 0 when there is none.");
    if (!d) return setError("Type the invoice discount like 5.00, or leave it empty.");
    if (!confirmed) return setError("Tick the box to confirm the paper invoice is checked.");
    setError("");
    const body: ReceivingAction = { intent: "close", freight: f, invoiceDiscount: d === "0.00" ? "" : d, confirmed };
    fetcher.submit(body as never, { method: "post", encType: "application/json" });
  };

  const form = (
    <div style={{ marginTop: 8 }}>
      <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 13 }}>
          Freight on the invoice ($)
          <input inputMode="decimal" value={freight} placeholder="0.00" onChange={(e) => setFreight(e.target.value)} style={{ width: 110 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 13 }} title="Only for a discount printed for the whole invoice, not per line">
          Invoice discount ($, optional)
          <input inputMode="decimal" value={discount} placeholder="0.00" onChange={(e) => setDiscount(e.target.value)} style={{ width: 110 }} />
        </label>
        <div style={{ fontSize: 13, fontVariantNumeric: "tabular-nums" }}>
          {lots.length} product{lots.length === 1 ? "" : "s"} · {units} units · products ${subtotal.toFixed(2)}
          {total !== null ? ` · total $${total.toFixed(2)}` : ""}
        </div>
      </div>
      <div style={small}>
        Freight and the discount are spread over the products by line value (cost × units) into each unit cost. Most discounts are already
        in the line prices; use the discount box only for one printed for the whole invoice.
      </div>
      <label style={{ display: "block", marginTop: 8, fontSize: 13 }}>
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I've checked the paper invoice and
        everything physically received has been received here.
      </label>
      {pendingCount ? (
        <div style={errorText}>
          {pendingCount} count{pendingCount === 1 ? " is" : "s are"} not confirmed yet. Retry {pendingCount === 1 ? "it" : "them"} above
          before closing.
        </div>
      ) : null}
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <s-button variant="primary" onClick={submit} disabled={fetcher.state !== "idle" || !staff || !!pendingCount}>
          {fetcher.state !== "idle" ? "Saving…" : closed ? "Save freight and discount" : "Close invoice"}
        </s-button>
        {closed ? <s-button onClick={() => setEditing(false)}>Cancel</s-button> : null}
      </div>
      {error ? <div style={errorText}>{error}</div> : null}
    </div>
  );

  if (!closed) {
    return (
      <s-section heading="Close invoice">
        <s-paragraph>When every box is done and the paper invoice is checked off, close the invoice. Closing adds no stock.</s-paragraph>
        {form}
      </s-section>
    );
  }
  return (
    <s-section heading="Closed">
      <s-paragraph>
        Closed by {r.closedBy ?? "?"}
        {r.closedAt ? ` on ${when(r.closedAt)}` : ""} with freight ${r.freight?.amount ?? "0.00"}
        {r.invoiceDiscount ? ` and invoice discount $${r.invoiceDiscount.amount}` : ""}. Counts, fixes and cost changes can still be made
        above; each one is logged.
      </s-paragraph>
      {editing ? (
        form
      ) : (
        <div style={{ display: "flex", gap: 8 }}>
          <s-button onClick={() => setEditing(true)} disabled={!staff}>
            Change freight or discount
          </s-button>
          <s-button
            onClick={() => reopen.submit({ intent: "reopen" } as never, { method: "post", encType: "application/json" })}
            disabled={!staff || reopen.state !== "idle"}
          >
            {reopen.state !== "idle" ? "Reopening…" : "Reopen (move back to open invoices)"}
          </s-button>
        </div>
      )}
      {reopen.data && !reopen.data.ok ? <div style={errorText}>{reopen.data.error}</div> : null}
    </s-section>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
