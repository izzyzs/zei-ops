import { useState } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigate, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { planLineAmount, sumMoney, type PlanStatus } from "@zei-ops/core";
import { loadPurchaseOrder } from "../buildOrder.server";
import { askOrders } from "../orderApi";
import { authenticate } from "../shopify.server";
import { adminGraphql, staffName } from "../zei.server";

/** One saved order as a purchase order: print it, download it as Excel, and say when it was sent, arrived or was called off. */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  try {
    const po = await loadPurchaseOrder(session.shop, adminGraphql(admin), new URL(request.url).searchParams.get("plan") ?? "");
    return { ok: true as const, po, staff: staffName(session) };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
};

const money = (v: string | null | undefined) => (v ? `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "");
const day = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const CSS = `
.po table { width: 100%; border-collapse: collapse; font-size: 13px; }
.po th, .po td { border: 1px solid #999; padding: 4px 6px; text-align: left; vertical-align: top; }
.po .n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.po .wide { overflow-x: auto; }
.po .steps { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
.po .steps input { font-size: 16px; padding: 7px 10px; width: 150px; }
@media print { @page { size: landscape; margin: 10mm; } .noprint { display: none !important; } .po .wide { overflow: visible; } .po thead { display: table-header-group; } .po tr { break-inside: avoid; } }`;

const STEPS: Record<PlanStatus, { to: PlanStatus; label: string; main?: boolean }[]> = {
  draft: [{ to: "sent", label: "Mark as sent", main: true }, { to: "cancelled", label: "Cancel this order" }],
  sent: [{ to: "received", label: "Mark as received", main: true }, { to: "draft", label: "Set back to draft" }, { to: "cancelled", label: "Cancel this order" }],
  received: [{ to: "sent", label: "Undo received" }],
  cancelled: [{ to: "draft", label: "Set back to draft" }],
};
const SAYS: Record<PlanStatus, string> = {
  draft: "Draft. Mark it as sent when you place the order: its units then count as on order for 30 days. Nothing is sent to the distributor from here.",
  sent: "Sent. Its units count as on order until they arrive on an invoice, for up to 30 days. Mark it received when the delivery is in.",
  received: "Received. Nothing counts as on order any more.",
  cancelled: "Cancelled. Nothing counts as on order.",
};

export default function PurchaseOrderPage() {
  const data = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  const [stepping, setStepping] = useState(false);
  const navigate = useNavigate();
  const [name, setName] = useState(data.ok ? data.staff : "");
  const [id, setId] = useState("");
  const [making, setMaking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!data.ok) {
    return (
      <s-page heading="Purchase order">
        <s-section>
          <s-banner tone="critical">{data.error}</s-banner>
          <s-button onClick={() => navigate("/app/orders")}>All orders</s-button>
        </s-section>
      </s-page>
    );
  }
  const { po } = data;
  const busy = stepping || revalidator.state !== "idle";
  // Set back to draft by mistake: the old date can come back, so invoices opened since still count.
  const again = po.status === "draft" && po.sentDay ? po.sentDay : null;
  const amounts = po.lines.map((l) => planLineAmount({ approvedQty: l.quantity, unitCost: l.unitCost, dozenPrice: l.dozenPrice }));
  const total = sumMoney(amounts.flatMap((a) => (a ? [a] : [])));
  const unknown = amounts.filter((a) => !a).length;
  const showArrived = po.status === "sent" || po.status === "received";

  async function step(to: PlanStatus, keepSentDate = false) {
    setStepping(true);
    setProblem(null);
    try {
      await askOrders({ intent: "status", handle: po.handle, version: po.version, to, keepSentDate });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setStepping(false);
      revalidator.revalidate();
    }
  }

  async function download() {
    setMaking(true);
    setProblem(null);
    try {
      const res = await fetch("/app/purchase-order-file", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ plan: po.handle, name, id }) });
      if (!res.ok) throw new Error("The file couldn't be made. Try again.");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `PO ${po.distributor.replace(/[^\w .-]+/g, "")} ${po.plannedDate}.xlsx`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setMaking(false);
    }
  }

  return (
    <s-page heading={`Purchase order: ${po.distributor}`}>
      <s-section>
        <div className="po">
          <style>{CSS}</style>
          <div className="noprint">
            <div className="steps">
              <s-button variant="tertiary" onClick={() => navigate("/app/orders")}>
                All orders
              </s-button>
              {po.status === "draft" ? <s-button onClick={() => navigate(`/app/order?plan=${encodeURIComponent(po.handle)}`)}>Edit</s-button> : null}
              {again ? (
                <s-button disabled={busy} onClick={() => void step("sent", true)}>
                  Sent on {day(again)}, as before
                </s-button>
              ) : null}
              {STEPS[po.status].map((s) => (
                <s-button key={s.to} variant={s.main ? "primary" : "secondary"} disabled={busy} onClick={() => void step(s.to)}>
                  {again && s.to === "sent" ? "Mark as sent today" : s.label}
                </s-button>
              ))}
            </div>
            <s-paragraph>{SAYS[po.status]}</s-paragraph>
            {problem ? <s-banner tone="critical">{problem}</s-banner> : null}
            <div className="steps" style={{ marginTop: 12 }}>
              <input aria-label="Employee name" placeholder="Employee name" value={name} onChange={(e) => setName(e.target.value)} />
              <input aria-label="I.D." placeholder="I.D." value={id} onChange={(e) => setId(e.target.value)} />
              <s-button onClick={() => window.print()}>Print</s-button>
              <s-button loading={making} disabled={making} onClick={download}>
                Download Excel
              </s-button>
            </div>
          </div>
          <h2 style={{ textAlign: "center", margin: "8px 0" }}>PURCHASE ORDER LIST</h2>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 32px", marginBottom: 8 }}>
            <span>
              <b>Date:</b> {day(po.today)}
            </span>
            <span>
              <b>Company ordered from:</b> {po.distributor}
            </span>
            <span>
              <b>Ordered by:</b> {po.storeName}
              {name ? `, ${name}` : ""}
              {id ? ` (${id})` : ""}
            </span>
            <span>
              <b>Quantity:</b> {po.lines.reduce((n, l) => n + l.quantity, 0)}
            </span>
            <span>
              <b>Sub total:</b> {money(total)}
              {unknown ? ` (${unknown} without a price)` : ""}
            </span>
          </div>
          <div className="wide">
            <table>
              <thead>
                <tr>
                  <th>Item #</th>
                  <th>Description</th>
                  <th>Color</th>
                  <th>Size</th>
                  <th className="n">QTY</th>
                  <th className="n">Dz price</th>
                  <th className="n">Item price</th>
                  <th className="n">Amount</th>
                  {showArrived ? <th className="n noprint">Arrived</th> : null}
                </tr>
              </thead>
              <tbody>
                {po.lines.map((l, i) => (
                  <tr key={l.itemId}>
                    <td>{l.itemNumber}</td>
                    <td>{l.title}</td>
                    <td>{l.color}</td>
                    <td>{l.size}</td>
                    <td className="n">{l.quantity}</td>
                    <td className="n">{money(l.dozenPrice)}</td>
                    <td className="n">{money(l.unitCost)}</td>
                    <td className="n">{money(amounts[i])}</td>
                    {showArrived ? <td className="n noprint">{l.arrived ?? ""}</td> : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {po.lines.length === 0 ? <p>Nothing on this order has a quantity yet.</p> : null}
          {po.notes ? <p style={{ whiteSpace: "pre-wrap" }}>{po.notes}</p> : null}
        </div>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
