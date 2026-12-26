import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { purchaseOrderSheet, purchaseOrderXlsx } from "../apps/shopify-admin/app/purchaseOrderFile";
import type { PurchaseOrder } from "../apps/shopify-admin/app/buildOrder.server";

const line = (over: object) => ({ itemId: "1", itemNumber: "A-1", title: "Gel", color: "", size: "", quantity: 12, arrived: null, ...over });
const po: PurchaseOrder = {
  handle: "plan-acme-2026-12-26-1", version: "v", status: "draft", plannedDate: "2026-12-26", storeName: "Corner Store", distributor: "Acme Wholesale", today: "2026-12-26",
  lines: [line({ unitCost: "2.50" }), line({ title: 'Wax <8oz> & "comb"', dozenPrice: "10.00", unitCost: "0.83", quantity: 24, color: "Red", size: "8 oz" }), line({ title: "No price yet" })],
};

describe("purchase order file", () => {
  it("has a row per line, a dozen price as typed, and totals that add up", () => {
    const x = purchaseOrderSheet(po, { name: "Dana", id: "7" });
    expect(x).toContain("<f>SUM(I8:I10)</f><v>50</v>");
    expect(x).toContain("<f>SUM(F8:F10)</f><v>48</v>");
    expect(x).toContain("<f>G9/12</f>");
    expect(x).toContain("<f>F9*H9</f><v>20</v>");
    expect(x).toContain("Wax &lt;8oz&gt; &amp; &quot;comb&quot;");
    expect(x).not.toContain("<f>F10*H10</f>"); // no price: left for a person to fill in
  });

  it("is a zip file other programs can open", () => {
    const file = join(mkdtempSync(join(tmpdir(), "po-")), "po.xlsx");
    writeFileSync(file, purchaseOrderXlsx(po, { name: "Dana", id: "7" }));
    const list = execFileSync("python3", ["-c", "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip(), len(z.namelist()))", file]).toString();
    expect(list.trim()).toBe("None 6");
  });
});
