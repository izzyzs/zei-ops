import { crc32, deflateRawSync } from "node:zlib";
import { planLineAmount } from "@zei-ops/core";
import type { PurchaseOrder } from "./buildOrder.server";

/**
 * A purchase order as an Excel file, laid out like the blank purchase order
 * the store already uses: company, item number, description, color, size,
 * quantity, dozen price, item price, amount, employee name, I.D. and date,
 * with totals on top. Amounts are formulas, so the file adds itself up when
 * a quantity is changed in it.
 */

type Cell = { text: string; style?: number } | { number: number; style?: number } | { formula: string; value: number; style?: number } | null;

const xml = (t: string) => t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const col = (n: number) => String.fromCharCode(65 + n);

function rowXml(n: number, cells: Cell[], height?: number): string {
  const body = cells
    .map((c, i) => {
      if (!c) return "";
      const at = `r="${col(i)}${n}"${c.style ? ` s="${c.style}"` : ""}`;
      if ("text" in c) return `<c ${at} t="inlineStr"><is><t xml:space="preserve">${xml(c.text)}</t></is></c>`;
      if ("formula" in c) return `<c ${at}><f>${xml(c.formula)}</f><v>${c.value}</v></c>`;
      return `<c ${at}><v>${c.number}</v></c>`;
    })
    .join("");
  return `<row r="${n}"${height ? ` ht="${height}" customHeight="1"` : ""}>${body}</row>`;
}

// Cell styles, by index in cellXfs below.
const S = { bold: 1, title: 2, head: 3, headYellow: 4, money: 5, moneyBold: 6, text: 7, center: 8 } as const;

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/></numFmts>
<fonts count="3"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><name val="Arial"/></font><font><b/><sz val="16"/><name val="Arial"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="9"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center"/></xf>
<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>
<xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>
<xf numFmtId="49" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center"/></xf></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

const HEADERS = ["Company", "Item #", "Description", "Color", "Size", "QTY", "Dz price", "Item Price", "Amount", "Employee Name", "I.D", "Today's Date"];
const WIDTHS = [18, 21, 44, 11, 9, 8, 10, 10, 13, 16, 8, 13];
const FIRST = 8;

export function purchaseOrderSheet(po: PurchaseOrder, by: { name: string; id: string }): string {
  const last = FIRST + Math.max(po.lines.length, 1) - 1;
  const t = (text: string, style: number = S.text): Cell => ({ text, style });
  let units = 0;
  let total = 0;
  const lines = po.lines.map((l, i) => {
    const n = FIRST + i;
    const amount = Number(planLineAmount({ approvedQty: l.quantity, unitCost: l.unitCost, dozenPrice: l.dozenPrice }) ?? 0);
    units += l.quantity;
    total += amount;
    const dozen = l.dozenPrice ? Number(l.dozenPrice) : null;
    return rowXml(n, [
      t(po.distributor), t(l.itemNumber), t(l.title), t(l.color), t(l.size), { number: l.quantity, style: S.center },
      dozen === null ? t("", S.money) : { number: dozen, style: S.money },
      dozen !== null ? { formula: `G${n}/12`, value: dozen / 12, style: S.money } : l.unitCost ? { number: Number(l.unitCost), style: S.money } : t("", S.money),
      l.unitCost || dozen !== null ? { formula: `F${n}*H${n}`, value: amount, style: S.money } : t("", S.money),
      t(by.name), t(by.id), t(po.today),
    ]);
  });
  const rows = [
    rowXml(1, [t("PURCHASE ORDER LIST", S.title)], 24),
    rowXml(2, [t("Date:", S.bold), t(po.today, 0), t("Company ordered from", S.bold), t(po.distributor, S.bold), null, null, null, t("BY", 0), t(by.name, 0)]),
    rowXml(3, [t("Sub Total", S.bold), { formula: `SUM(I${FIRST}:I${last})`, value: total, style: S.moneyBold }, null, null, null, t("spoke to", S.bold)]),
    rowXml(4, [t("Tax", S.bold), null, t("Item Quantity Ordered", S.bold), { formula: `SUM(F${FIRST}:F${last})`, value: units, style: S.bold }]),
    rowXml(5, [t("Freight", S.bold), null, t("Ordered by", S.bold), t(po.storeName, S.bold)]),
    rowXml(6, [t("TOTAL:", S.bold), { formula: "B3+B4+B5", value: total, style: S.moneyBold }]),
    rowXml(7, HEADERS.map((h, i) => t(h, i > 8 ? S.headYellow : S.head)), 32),
    ...lines,
  ];
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0"><pane ySplit="7" topLeftCell="A8" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${WIDTHS.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols><sheetData>${rows.join("")}</sheetData><mergeCells count="2"><mergeCell ref="A1:I1"/><mergeCell ref="D2:G2"/></mergeCells><pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/><pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/></worksheet>`;
}

export function purchaseOrderXlsx(po: PurchaseOrder, by: { name: string; id: string }): Buffer {
  const head = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const pkg = "http://schemas.openxmlformats.org/package/2006";
  const ct = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  return zip({
    "[Content_Types].xml": `${head}<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${ct}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${ct}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${ct}.styles+xml"/></Types>`,
    "_rels/.rels": `${head}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `${head}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets><sheet name="Purchase order" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">'Purchase order'!$7:$7</definedName></definedNames><calcPr fullCalcOnLoad="1"/></workbook>`,
    "xl/_rels/workbook.xml.rels": `${head}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    "xl/styles.xml": STYLES,
    "xl/worksheets/sheet1.xml": purchaseOrderSheet(po, by),
  });
}

/** A plain zip file: each entry deflated, then the directory. */
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const path = Buffer.from(name);
    const data = Buffer.from(text);
    const packed = deflateRawSync(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(0x21, 8); // 1980-01-01, the earliest date a zip can hold
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, path, packed]);
    const central = Buffer.alloc(14);
    central.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00"), common, central, path]));
    parts.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}
