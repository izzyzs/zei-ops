import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { useAppBridge } from "@shopify/app-bridge-react";
import { ADJUST_REASON_LABELS, type AdjustResult, type AdjustStockReason } from "@zei-ops/core";
import { variantTitles } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore, staffName } from "../zei.server";
import { recentAdjustments } from "../ledger.server";
import { runAdjust, type AdjustAction, type AdjustProduct } from "../adjust.server";

/**
 * Adjust stock (build step 5a): a manual stock change with a reason, so the
 * reason reaches the cost ledger. Scan or search for a product, enter the
 * new count or the change, pick damaged, lost or stolen, or recount, and
 * save. Edits made straight in Admin or POS still reach the ledger through
 * the nightly check, as unexplained.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const rows = await recentAdjustments(session.shop);
  const titles = await variantTitles(adminGraphql(admin), [...new Set(rows.map((r) => r.itemId))]);
  return { rows, titles: Object.fromEntries(titles), staff: staffName(session) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const body = (await request.json()) as AdjustAction;
  try {
    if (body.intent === "save" || body.intent === "retry") assertWritableStore(session.shop);
    const result = await runAdjust({ graphql: adminGraphql(admin), shop: session.shop, staff: staffName(session) }, body);
    return { ok: true as const, ...result };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, intent: body.intent, error: e instanceof Error ? e.message : String(e) };
  }
};

type ActionData = Awaited<ReturnType<typeof action>>;

const small = { fontSize: 12, color: "#616161" } as const;
const mono = { fontFamily: "ui-monospace, monospace" } as const;
const box = { border: "1px solid #ccc", borderRadius: 8, padding: 12, margin: "12px 0", background: "#fafafa" } as const;
const linkButton = { background: "none", border: "none", padding: 0, color: "#005bd3", cursor: "pointer", fontSize: 12 } as const;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const newId = () => crypto.randomUUID().replace(/-/g, "");
const REASONS = Object.entries(ADJUST_REASON_LABELS) as [AdjustStockReason, string][];
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

export default function AdjustStockPage() {
  const { rows, titles, staff } = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();
  const lookup = useFetcher<ActionData>();
  const saver = useFetcher<ActionData>();
  const scanRef = useRef<HTMLInputElement>(null);
  const qtyRef = useRef<HTMLInputElement>(null);

  const [code, setCode] = useState("");
  const [choices, setChoices] = useState<AdjustProduct[] | null>(null);
  const [product, setProduct] = useState<AdjustProduct | null>(null);
  const [mode, setMode] = useState<"count" | "change">("count");
  const [qty, setQty] = useState("");
  const [reason, setReason] = useState<AdjustStockReason | "">("");
  const [note, setNote] = useState("");
  const [saveId, setSaveId] = useState(newId);
  const [message, setMessage] = useState<{ tone: "info" | "success" | "warning" | "critical"; text: string } | null>(null);

  const focusScan = () => setTimeout(() => scanRef.current?.focus(), 0);
  const open = (p: AdjustProduct) => {
    setProduct(p);
    setChoices(null);
    setQty("");
    setReason("");
    setNote("");
    setSaveId(newId());
    setTimeout(() => qtyRef.current?.focus(), 0);
  };

  // A lookup's answer: one product opens, several ask which, none says so.
  useEffect(() => {
    const d = lookup.data;
    if (!d || lookup.state !== "idle") return;
    if (!d.ok) return setMessage({ tone: "critical", text: d.error });
    if (!("items" in d)) return;
    const items = d.items as AdjustProduct[];
    if (items.length === 1) open(items[0]!);
    else if (items.length > 1) setChoices(items);
    else setMessage({ tone: "warning", text: "No product has that barcode or SKU. Search by name if the label didn't scan right." });
  }, [lookup.data, lookup.state]);

  // A save's or retry's answer.
  useEffect(() => {
    const d = saver.data;
    if (!d || saver.state !== "idle") return;
    revalidator.revalidate();
    if (!d.ok) return setMessage({ tone: "critical", text: d.error });
    if (!("result" in d)) return;
    const r = d.result as AdjustResult;
    const p = "product" in d ? (d.product as AdjustProduct | null) : null;
    if (r.status === "saved") {
      setMessage({ tone: "success", text: `Saved.${p ? ` ${p.title} now has ${p.onHand} on hand.` : ""}` });
      setProduct(null);
      setCode("");
      focusScan();
    } else if (r.status === "refused") {
      setMessage({
        tone: "warning",
        text: r.stale
          ? "The count changed in Shopify since it was shown (a sale or another edit), so nothing was saved. Check the new count below and enter it again."
          : `Shopify refused the change, so nothing was saved: ${r.message}`,
      });
      if (p) open(p);
    } else {
      setMessage({ tone: "warning", text: `Shopify didn't answer, so it isn't known yet whether the change was made. Press Retry in the list below; it can't change stock twice. (${r.message})` });
      setProduct(null);
    }
  }, [saver.data, saver.state]);

  function onScan(e: React.FormEvent) {
    e.preventDefault();
    const c = code.trim();
    if (!c) return;
    setMessage(null);
    setProduct(null);
    lookup.submit({ intent: "lookup", code: c }, { method: "post", encType: "application/json" });
  }

  async function searchByName() {
    const picked = await shopify.resourcePicker({ type: "product", multiple: false, filter: { variants: false } });
    const v: any = (picked?.[0] as any)?.variants?.[0];
    if (!v?.id) return;
    setMessage(null);
    lookup.submit({ intent: "product", itemId: String(v.id).split("/").pop()! }, { method: "post", encType: "application/json" });
  }

  const n = qty.trim() === "" ? NaN : Number(qty);
  const delta = product && Number.isInteger(n) ? (mode === "count" ? n - (product.onHand ?? 0) : n) : null;
  const problem = !product
    ? null
    : !product.tracked
      ? 'Shopify doesn\'t track stock for this product. Turn on "Track quantity" in Admin first.'
      : product.onHand === null
        ? "This product isn't stocked at the store's location. Add it there in Admin first."
        : delta === null
          ? "Enter a whole number."
          : delta === 0
            ? mode === "count"
              ? "That is already the count."
              : "Enter a change other than 0."
            : !reason
              ? "Pick a reason."
              : reason !== "correction" && delta > 0
                ? `${ADJUST_REASON_LABELS[reason]} can only remove units. Use Recount to add units.`
                : (product.onHand ?? 0) + delta < 0
                  ? "That would leave less than 0 on hand."
                  : null;

  function save() {
    if (!product || problem || delta === null || !reason) return;
    saver.submit(
      {
        intent: "save",
        id: saveId,
        itemId: product.itemId,
        mode,
        quantity: n,
        reason,
        onHandShown: product.onHand ?? 0,
        availableShown: product.available ?? 0,
        ...(note.trim() ? { note: note.trim() } : {}),
      },
      { method: "post", encType: "application/json" },
    );
  }

  const saving = saver.state !== "idle";

  return (
    <s-page heading="Adjust stock">
      <s-section>
        <div style={small}>
          For damaged, lost or stolen units, and recounts. The reason is kept with the change, so margins show where stock went. Received stock goes on an
          invoice in Receive stock, not here.
        </div>
        {!staff ? <s-banner tone="critical">Your Shopify sign-in didn't give a staff name. Reload the app.</s-banner> : null}
      </s-section>

      <s-section heading="Product">
        <form onSubmit={onScan} style={{ display: "flex", gap: 8, alignItems: "center" }}>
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

        {choices ? (
          <div style={box}>
            <div>More than one product has that code. Which one?</div>
            {choices.map((p) => (
              <div key={p.itemId} style={{ marginTop: 6 }}>
                <s-button onClick={() => open(p)}>{p.title}</s-button> <span style={small}>{p.sku ? `SKU ${p.sku} · ` : ""}{p.onHand ?? "–"} on hand</span>
              </div>
            ))}
          </div>
        ) : null}

        {product ? (
          <div
            style={box}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setProduct(null);
                focusScan();
              }
            }}
          >
            <div style={{ fontWeight: 600 }}>{product.title}</div>
            <div style={small}>
              {product.sku ? `SKU ${product.sku} · ` : ""}
              <strong>{product.onHand ?? "–"}</strong> on hand
              {product.available !== null && product.available !== product.onHand ? ` (${product.available} available, the rest is on open orders)` : ""}
            </div>

            <div style={{ display: "flex", gap: 16, marginTop: 10 }}>
              <label>
                <input type="radio" checked={mode === "count"} onChange={() => setMode("count")} /> New count
              </label>
              <label>
                <input type="radio" checked={mode === "change"} onChange={() => setMode("change")} /> Change (+ or −)
              </label>
            </div>
            <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 8 }}>
              <input
                ref={qtyRef}
                type="number"
                step={1}
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                aria-label={mode === "count" ? "New count" : "Change"}
                placeholder={mode === "count" ? "Units on the shelf" : "e.g. -2"}
                style={{ width: 140, fontSize: 16 }}
              />
              {delta !== null && delta !== 0 ? (
                <span style={small}>
                  {signed(delta)} → {(product.onHand ?? 0) + delta} on hand
                </span>
              ) : null}
            </div>

            <div style={{ marginTop: 10 }}>
              <div style={small}>Reason (required)</div>
              <div style={{ display: "flex", gap: 16 }}>
                {REASONS.map(([value, label]) => (
                  <label key={value}>
                    <input type="radio" name="reason" checked={reason === value} onChange={() => setReason(value)} /> {label}
                  </label>
                ))}
              </div>
            </div>

            <div style={{ marginTop: 10 }}>
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={500}
                placeholder="Note (optional), e.g. box crushed in delivery"
                aria-label="Note"
                style={{ width: "100%", fontSize: 14, padding: "6px 8px" }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") save();
                }}
              />
            </div>

            {problem && qty.trim() !== "" ? <div style={{ color: "#b42318", marginTop: 6 }}>{problem}</div> : null}
            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
              <s-button variant="primary" onClick={save} disabled={!!problem || saving || !staff}>
                {saving ? "Saving…" : "Save"}
              </s-button>
              <s-button
                onClick={() => {
                  setProduct(null);
                  focusScan();
                }}
              >
                Cancel
              </s-button>
            </div>
          </div>
        ) : null}
      </s-section>

      <s-section heading="Recent changes">
        {rows.length === 0 ? (
          <div style={small}>No changes yet.</div>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
                <th>When</th>
                <th>Product</th>
                <th>Change</th>
                <th>Reason</th>
                <th>By</th>
                <th>Note</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} style={{ borderBottom: "1px solid #eee", color: r.status === "cancelled" ? "#8a8a8a" : undefined }}>
                  <td>{when(r.createdAt)}</td>
                  <td>{titles[r.itemId] ?? r.itemId}</td>
                  <td style={mono}>{signed(r.delta)}</td>
                  <td>{ADJUST_REASON_LABELS[r.reason as AdjustStockReason] ?? r.reason}</td>
                  <td>{r.enteredBy ?? ""}</td>
                  <td>{r.note ?? ""}</td>
                  <td>
                    {r.status === "confirmed" ? (
                      "Saved"
                    ) : r.status === "cancelled" ? (
                      "Not saved (Shopify refused)"
                    ) : (
                      <>
                        Not confirmed{" "}
                        <button
                          type="button"
                          style={linkButton}
                          disabled={saving}
                          onClick={() => saver.submit({ intent: "retry", key: r.key }, { method: "post", encType: "application/json" })}
                        >
                          Retry
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
