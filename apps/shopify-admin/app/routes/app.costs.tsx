import { useEffect, useRef, useState } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigation, useSubmit } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";
import { loadProductCosts, type ProductCostsResult, type ProductCostsView } from "../productCosts.server";

/**
 * Product costs: scan or search for a product and see each distributor's
 * latest offer and every lot, with units left and cost. Only reads. A link
 * to /app/costs?item=<variant id> opens a product directly.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const params = new URL(request.url).searchParams;
  try {
    return { ok: true as const, result: await loadProductCosts(session.shop, adminGraphql(admin), { item: params.get("item"), code: params.get("code") }) };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
};

const small = { fontSize: 12, color: "#616161" } as const;
const mono = { fontFamily: "ui-monospace, monospace" } as const;
const num = { textAlign: "right", fontVariantNumeric: "tabular-nums" } as const;
const table = { width: "100%", borderCollapse: "collapse", fontSize: 13 } as const;
const headRow = { textAlign: "left", borderBottom: "1px solid #ddd" } as const;
const row = { borderBottom: "1px solid #eee" } as const;
const money = (amount: string | null) => (amount === null ? "–" : `$${Number(amount).toFixed(2)}`);
const day = (d: string) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "No date");

export default function ProductCostsPage() {
  const data = useLoaderData<typeof loader>();
  const submit = useSubmit();
  const busy = useNavigation().state !== "idle";
  const shopify = useAppBridge();
  const scanRef = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const result: ProductCostsResult = data.ok ? data.result : { kind: "none" };

  // Ready for the next scan once an answer is in.
  useEffect(() => scanRef.current?.focus(), [data]);

  const openItem = (item: string) => submit({ item }, { method: "get" });

  function onScan(e: React.FormEvent) {
    e.preventDefault();
    if (!code.trim()) return;
    submit({ code: code.trim() }, { method: "get" });
    setCode(""); // right away, so a scan before the answer starts on an empty box
  }

  async function searchByName() {
    const picked = await shopify.resourcePicker({ type: "product", multiple: false, filter: { variants: false } });
    const v: any = (picked?.[0] as any)?.variants?.[0];
    if (v?.id) openItem(String(v.id).split("/").pop()!);
  }

  return (
    <s-page heading="Product costs">
      <s-section heading="Product">
        <form onSubmit={onScan} style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            ref={scanRef}
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Scan a barcode, or type a barcode or SKU and press Enter"
            aria-label="Barcode or SKU"
            style={{ flex: 1, minWidth: 0, fontSize: 16, padding: "8px 10px", ...mono }}
          />
          <s-button onClick={searchByName}>Search by name</s-button>
          {busy ? <span style={small}>Looking it up…</span> : null}
        </form>
        {!data.ok ? <s-banner tone="critical">{data.error}</s-banner> : null}
        {result.kind === "missing" ? (
          <s-banner tone="warning">No product found for {result.code}. Search by name if the label didn't scan right.</s-banner>
        ) : null}
        {result.kind === "choices" ? (
          <div style={{ marginTop: 12 }}>
            <div>More than one product has that code. Which one?</div>
            {result.items.map((p) => (
              <div key={p.itemId} style={{ marginTop: 6 }}>
                <s-button onClick={() => openItem(p.itemId)}>{p.title}</s-button> <span style={small}>{p.sku ? `SKU ${p.sku}` : ""}</span>
              </div>
            ))}
          </div>
        ) : null}
        {result.kind === "product" ? <Summary view={result.view} /> : null}
      </s-section>
      {result.kind === "product" ? (
        <>
          <Offers view={result.view} />
          <Lots key={result.view.itemId} view={result.view} />
        </>
      ) : null}
    </s-page>
  );
}

function Summary({ view }: { view: ProductCostsView }) {
  return (
    <div style={{ marginTop: 12 }}>
      <div style={{ fontWeight: 600 }}>{view.title}</div>
      <div style={small}>
        {view.sku ? `SKU ${view.sku} · ` : ""}
        {view.onHand ?? "–"} on hand · sells for {money(view.price)} · Cost per item in Shopify {view.costPerItem === null ? "not set" : money(view.costPerItem)}
      </div>
    </div>
  );
}

function Offers({ view }: { view: ProductCostsView }) {
  const nameOf = (handle: string) => view.names[handle] ?? (handle || "Unknown distributor");
  return (
    <s-section heading="Latest offer from each distributor">
      {view.offers.length === 0 ? (
        <div style={small}>No offers yet. They are saved when the product is received or an invoice is imported.</div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={table}>
            <thead>
              <tr style={headRow}>
                <th>Distributor</th>
                <th style={num}>Unit cost</th>
                <th style={{ paddingLeft: 16 }}>Price date</th>
                <th>From</th>
                <th>Item number</th>
                <th style={num}>Pack</th>
                <th style={num}>Minimum</th>
              </tr>
            </thead>
            <tbody>
              {view.offers.map(({ offer, others, oldPrice }) => (
                <tr key={offer.handle} style={{ ...row, color: offer.status === "discontinued" ? "#8a8a8a" : undefined }}>
                  <td>
                    {nameOf(offer.distributorHandle)}
                    {offer.status === "discontinued" ? " (discontinued)" : ""}
                    {others.map((o) => (
                      <div key={o.handle} style={small}>
                        Also {money(o.unitCost.amount)} on {day(o.priceDate)}
                        {o.vendorItemId ? `, item ${o.vendorItemId}` : ""}
                        {o.status === "discontinued" ? " (discontinued)" : ""}
                      </div>
                    ))}
                  </td>
                  <td style={num}>{money(offer.unitCost.amount)}</td>
                  <td style={{ paddingLeft: 16 }}>
                    {day(offer.priceDate)}
                    {oldPrice ? <div style={{ fontSize: 12, color: "#8a6116" }}>Over 90 days old</div> : null}
                  </td>
                  <td>{offer.priceSource}</td>
                  <td style={mono}>{offer.vendorItemId ?? ""}</td>
                  <td style={num}>{offer.packSize ?? ""}</td>
                  <td style={num}>{offer.moq ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </s-section>
  );
}

function Lots({ view }: { view: ProductCostsView }) {
  const [hideUsed, setHideUsed] = useState(false);
  const used = view.lots.filter((l) => l.left === 0).length;
  const shown = hideUsed ? view.lots.filter((l) => l.left !== 0) : view.lots;
  return (
    <s-section heading="Lots">
      {view.unlotted > 0 ? (
        <s-banner tone="info">
          {view.unlotted} unit{view.unlotted === 1 ? " is" : "s are"} in stock with no lot, so with no cost.
        </s-banner>
      ) : null}
      {view.unlotted < 0 ? (
        <s-banner tone="warning">
          {-view.unlotted} more unit{view.unlotted === -1 ? " was" : "s were"} sold than the lots held at the time, so that many fewer are in stock than the lots show.
        </s-banner>
      ) : null}
      {view.lots.length === 0 ? (
        <div style={small}>No lots yet. One is saved for each invoice the product is received on.</div>
      ) : (
        <>
          {used ? (
            <label style={{ fontSize: 13 }}>
              <input type="checkbox" checked={hideUsed} onChange={(e) => setHideUsed(e.target.checked)} /> Hide lots that are used up ({used})
            </label>
          ) : null}
          <div style={{ overflowX: "auto" }}>
            <table style={table}>
              <thead>
                <tr style={headRow}>
                  <th>Received</th>
                  <th>Distributor</th>
                  <th>Invoice</th>
                  <th style={num}>Units in</th>
                  <th style={num}>Units left</th>
                  <th style={num}>Unit cost</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((l) => (
                  <tr key={l.lotHandle} style={{ ...row, color: l.left === 0 ? "#8a8a8a" : undefined }}>
                    <td>{day(l.dateReceived)}</td>
                    <td>{l.opening && !l.invoiceNumber ? "Opening stock" : `${view.names[l.distributorHandle] ?? (l.distributorHandle || "Unknown distributor")}${l.opening ? " (opening stock)" : ""}`}</td>
                    <td style={mono}>{l.invoiceNumber ?? ""}</td>
                    <td style={num}>{l.received}</td>
                    <td style={num}>{l.left ?? "Not known"}</td>
                    <td style={num}>
                      {l.unitCost === null ? "Not known yet" : money(l.unitCost)}
                      {l.estimated && l.unitCost !== null ? <span style={small}> (estimate)</span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </s-section>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
