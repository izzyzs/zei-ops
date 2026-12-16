import { useAppBridge } from "@shopify/app-bridge-react";
import type { InvoiceResult, ReviewRow } from "@zei-ops/core";

/**
 * The line review table shared by Import invoice and Start receipt (O5): each
 * shipped line gets a product or Skip, with the flags that say why it needs a
 * look. Start receipt also asks for a quantity the reader couldn't read.
 */

export const SKIP = "__skip";

export type Picked = { itemId: string; title: string };

export interface LineReviewProps {
  invoice: InvoiceResult;
  rows: ReviewRow[];
  filter: "all" | "todo";
  choice: Record<number, string>;
  onChoice: (lineIndex: number, value: string) => void;
  extra: Record<number, Picked>;
  onPicked: (lineIndex: number, picked: Picked) => void;
  /** Start receipt only: typed quantities for lines read without one. */
  quantities?: Record<number, string>;
  onQuantity?: (lineIndex: number, value: string) => void;
}

/** Rows the "Lines that need a look" filter shows. */
export function needsLook(row: ReviewRow, invoice: InvoiceResult, askQuantity: boolean): boolean {
  return row.shipped && (!row.preselect || (askQuantity && invoice.lines[row.lineIndex]!.quantity == null));
}

export function LineReview(props: LineReviewProps) {
  const { invoice, rows, filter, choice, extra, quantities } = props;
  const shopify = useAppBridge();
  const askQuantity = !!props.onQuantity;

  async function pickOther(lineIndex: number) {
    // The product picker, not the variant picker: products here have one
    // "Default Title" variant, so the variant picker shows rows with no name.
    const picked = await shopify.resourcePicker({ type: "product", multiple: false, filter: { variants: false } });
    const p: any = picked?.[0];
    const v: any = p?.variants?.[0];
    if (!v?.id) return;
    const itemId = String(v.id).split("/").pop()!;
    const title = [p.title, v.title && v.title !== "Default Title" ? v.title : null].filter(Boolean).join(" · ") || itemId;
    props.onPicked(lineIndex, { itemId, title });
  }

  const visible = rows.filter((r) => filter === "all" || needsLook(r, invoice, askQuantity));

  return (
    <>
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
            {askQuantity ? <th className="num">Line</th> : null}
            {askQuantity ? <th className="num">Page</th> : null}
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
            const unreadQty = askQuantity && r.shipped && line.quantity == null;
            return (
              <tr key={r.lineIndex} style={{ borderBottom: "1px solid #eee", verticalAlign: "top", opacity: r.shipped ? 1 : 0.55 }}>
                {askQuantity ? <td className="num">{r.lineIndex + 1}</td> : null}
                {askQuantity ? <td className="num">{line.source?.page ?? "—"}</td> : null}
                <td className="code">{line.vendor_item_id ?? "—"}</td>
                <td>
                  {line.description}
                  {r.flags.map((f) => (
                    <div key={f}>
                      <s-badge tone="warning">{f}</s-badge>
                    </div>
                  ))}
                </td>
                <td className="num">
                  {unreadQty ? (
                    <input
                      type="number"
                      min={0}
                      step={1}
                      placeholder="From page"
                      aria-label={`Quantity for line ${r.lineIndex + 1}`}
                      value={quantities?.[r.lineIndex] ?? ""}
                      onChange={(e) => props.onQuantity!(r.lineIndex, e.target.value)}
                      style={{ width: 80 }}
                    />
                  ) : (
                    (line.quantity ?? "?")
                  )}
                </td>
                <td className="num">{line.unit_cost ?? "?"}</td>
                <td className="num">{r.unitCost ?? "—"}</td>
                <td>
                  {!r.shipped ? (
                    <s-badge>
                      Not shipped{line.backordered ? ` (${line.backordered} backordered)` : ""}
                      {askQuantity ? ", nothing to count" : ", price ignored"}
                    </s-badge>
                  ) : (
                    <>
                      <select
                        value={choice[r.lineIndex] ?? ""}
                        onChange={(e) => props.onChoice(r.lineIndex, e.target.value)}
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
    </>
  );
}
