import { useState } from "react";
import { emptyRow, sheetToResult, type ExtractionResult, type InvoiceSheet, type SheetRow } from "@zei-ops/core";

/**
 * The invoice sheet by hand: typed from the paper when AI reading fails, or a
 * reading with its mistakes corrected. Nothing is saved here; the sheet goes
 * to the same line review as a reading.
 */

const COLUMNS: { key: keyof SheetRow; label: string; width: number; numeric?: boolean; hint?: string }[] = [
  { key: "code", label: "Item code", width: 110 },
  { key: "barcode", label: "Barcode", width: 130 },
  { key: "description", label: "Description", width: 260 },
  { key: "quantity", label: "Qty shipped", width: 80, numeric: true },
  { key: "price", label: "Price", width: 80, numeric: true },
  { key: "packSize", label: "Units per price", width: 80, numeric: true, hint: "1" },
  { key: "amount", label: "Amount", width: 90, numeric: true, hint: "Qty × price" },
];

const HEADER: { key: Exclude<keyof InvoiceSheet, "rows">; label: string; type?: string }[] = [
  { key: "invoiceNumber", label: "Invoice number" },
  { key: "invoiceDate", label: "Invoice date", type: "date" },
  { key: "subtotal", label: "Subtotal" },
  { key: "freight", label: "Freight" },
  { key: "adjustments", label: "Invoice discount (as −) or other charges" },
  { key: "total", label: "Invoice total" },
];

export interface SheetEditorProps {
  initial: InvoiceSheet;
  distributorName: string;
  busy: boolean;
  onDone: (result: ExtractionResult) => void;
  onCancel: () => void;
}

export function SheetEditor({ initial, distributorName, busy, onDone, onCancel }: SheetEditorProps) {
  const [sheet, setSheet] = useState(initial);
  const [problems, setProblems] = useState<string[]>([]);

  const setRow = (index: number, key: keyof SheetRow, value: string) =>
    setSheet((s) => ({ ...s, rows: s.rows.map((r, i) => (i === index ? { ...r, [key]: value } : r)) }));

  function done() {
    const out = sheetToResult(sheet, distributorName);
    if ("problems" in out) return setProblems(out.problems);
    setProblems([]);
    onDone(out.result);
  }

  return (
    <>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        {HEADER.map((f) => (
          <label key={f.key} style={{ display: "flex", flexDirection: "column", fontSize: 13 }}>
            {f.label}
            <input
              type={f.type ?? "text"}
              inputMode={f.type || f.key === "invoiceNumber" ? undefined : "decimal"}
              value={sheet[f.key]}
              onChange={(e) => setSheet((s) => ({ ...s, [f.key]: e.target.value }))}
            />
          </label>
        ))}
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr>
              <th />
              {COLUMNS.map((c) => (
                <th key={c.key} style={{ textAlign: c.numeric ? "right" : "left", padding: 4, whiteSpace: "nowrap" }}>
                  {c.label}
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, i) => (
              <tr key={i}>
                <td style={{ padding: 4, color: "#666" }}>{i + 1}</td>
                {COLUMNS.map((c) => (
                  <td key={c.key} style={{ padding: 4 }}>
                    <input
                      aria-label={`${c.label}, line ${i + 1}`}
                      placeholder={c.hint}
                      value={row[c.key]}
                      inputMode={c.numeric ? "decimal" : undefined}
                      onChange={(e) => setRow(i, c.key, e.target.value)}
                      style={{ width: c.width, textAlign: c.numeric ? "right" : "left" }}
                    />
                  </td>
                ))}
                <td style={{ padding: 4 }}>
                  <s-button
                    variant="tertiary"
                    accessibilityLabel={`Remove line ${i + 1}`}
                    onClick={() => setSheet((s) => ({ ...s, rows: s.rows.filter((_, j) => j !== i) }))}
                  >
                    Remove
                  </s-button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {problems.length ? (
        <s-banner tone="critical">
          {problems.map((p) => (
            <div key={p}>{p}</div>
          ))}
        </s-banner>
      ) : null}
      <div style={{ display: "flex", gap: 12, marginTop: 12 }}>
        <s-button onClick={() => setSheet((s) => ({ ...s, rows: [...s.rows, emptyRow()] }))}>Add line</s-button>
        <s-button variant="primary" onClick={done} disabled={busy}>
          {busy ? "Matching…" : "Review lines"}
        </s-button>
        <s-button variant="tertiary" onClick={onCancel}>
          Cancel
        </s-button>
      </div>
    </>
  );
}
