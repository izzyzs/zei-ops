import { describe, expect, it } from "vitest";
import { startReceipt } from "@zei-ops/core";
import { acmeReceipt } from "../../core/src/testing/receiptFixture";
import type { DistributorRecord } from "./offers";
import { checkedLineCount, getReceipt, listReceipts, receiptFields, receiptStore } from "./receipts";
import { uploadFile } from "./files";
import type { AdminGraphql } from "./setup/runSetup";

const acme: DistributorRecord = { id: "gid://shopify/Metaobject/1", handle: "acme-wholesale", name: "Acme Wholesale" };

/** In-memory stand-in for the receipt and lot metaobject endpoints. */
function fakeStore() {
  const objects = new Map<string, { id: string; handle: string; fields: { key: string; value: string | null; reference?: unknown }[] }>();
  const calls: string[] = [];
  let n = 100;
  const withRefs = (o: { id: string; handle: string; fields: { key: string; value: string | null }[] }) => ({
    ...o,
    fields: o.fields.map((f) =>
      f.key === "distributor" ? { ...f, reference: { handle: "acme-wholesale" } } : f.key === "first_scan" ? { ...f, reference: { url: "https://cdn/x.pdf" } } : f,
    ),
  });
  const graphql: AdminGraphql = async (query, vars: any) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)![1]!;
    calls.push(op);
    switch (op) {
      case "UpsertReceipt": {
        const prev = objects.get(vars.handle);
        const o = { id: prev?.id ?? `gid://shopify/Metaobject/${++n}`, handle: vars.handle, fields: vars.fields };
        objects.set(vars.handle, o);
        return { metaobjectUpsert: { metaobject: { id: o.id, handle: o.handle }, userErrors: [] } };
      }
      case "ReceiptByHandle": {
        const o = objects.get(vars.handle);
        return { metaobjectByHandle: o ? withRefs(o) : null };
      }
      case "Receipts": {
        const status = vars.query.split(":")[1];
        const nodes = [...objects.values()].filter((o) => o.fields.some((f) => f.key === "status" && f.value === status)).map(withRefs);
        return { metaobjects: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } };
      }
      case "LotsForInvoice":
        return {
          metaobjects: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { handle: "lot-acme-wholesale-88213-1", status: { value: "checked" } },
              { handle: "lot-acme-wholesale-88213-2", status: { value: "open" } },
              { handle: "lot-acme-wholesale-88213-x1009", status: { value: "not_on_invoice" } },
              { handle: "lot-northside-88213-1", status: { value: "checked" } },
            ],
          },
        };
      default:
        throw new Error(`Unexpected operation ${op}`);
    }
  };
  return { graphql, objects, calls };
}

describe("receipt records", () => {
  it("writes every field the spec lists and reads the same receipt back", async () => {
    const { graphql } = fakeStore();
    const r = acmeReceipt({ stamp: { boxes: 2, deliveryService: "UPS", receivedBy: "Ana", date: "2026-12-15" }, firstScanFile: "gid://shopify/GenericFile/9" });
    await receiptStore(graphql, acme).upsertReceipt(r);
    const back = await getReceipt(graphql, r.handle);
    const { id, firstScanUrl, ...rest } = back!;
    expect(rest).toEqual(r);
    expect(firstScanUrl).toBe("https://cdn/x.pdf");
  });

  it("keeps matched products as variant references inside the lines json, and labels the receipt", () => {
    const fields = new Map(receiptFields(acmeReceipt(), acme).map((f) => [f.key, f.value]));
    expect(fields.get("label")).toBe("Acme Wholesale · INV 88213 · 2026-12-10");
    const lines = JSON.parse(fields.get("lines")!);
    expect(lines.cost_factor).toBe("1.000000");
    expect(lines.lines[0]).toMatchObject({ line_number: 1, page: 1, variant: "gid://shopify/ProductVariant/1001" });
    expect(fields.get("invoice_total")).toBe('{"amount":"54.00","currency_code":"USD"}');
    expect(fields.has("boxes")).toBe(false);
  });

  it("refuses a receipt for another distributor", () => {
    expect(() => receiptFields(acmeReceipt({ distributorHandle: "northside" }), acme)).toThrow();
  });

  it("starting an invoice that already has a receipt opens it and writes nothing", async () => {
    const { graphql, calls } = fakeStore();
    const store = receiptStore(graphql, acme);
    await startReceipt(store, acmeReceipt({ startedBy: "Ben" }));
    calls.length = 0;
    const again = await startReceipt(store, acmeReceipt({ startedBy: "Ana" }));
    expect(again.existed).toBe(true);
    expect(again.receipt.startedBy).toBe("Ben");
    expect(calls).toEqual(["ReceiptByHandle"]);
  });

  it("lists receipts by status", async () => {
    const { graphql } = fakeStore();
    const store = receiptStore(graphql, acme);
    await store.upsertReceipt(acmeReceipt());
    await store.upsertReceipt(acmeReceipt({ handle: "receipt-acme-wholesale-90001", invoiceNumber: "90001", status: "finished" }));
    expect((await listReceipts(graphql, "open")).map((r) => r.handle)).toEqual(["receipt-acme-wholesale-88213"]);
    expect((await listReceipts(graphql, "finished")).map((r) => r.handle)).toEqual(["receipt-acme-wholesale-90001"]);
  });

  it("counts only this receipt's checked invoice lines", async () => {
    const { graphql } = fakeStore();
    expect(await checkedLineCount(graphql, acmeReceipt())).toBe(1);
  });
});

describe("uploadFile", () => {
  it("stages, uploads with the target's parameters, then creates the file", async () => {
    const calls: string[] = [];
    const graphql: AdminGraphql = async (query, vars: any) => {
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)![1]!;
      calls.push(op);
      if (op === "StageUpload") {
        expect(vars.input[0]).toMatchObject({ filename: "ACME 88213.pdf", mimeType: "application/pdf", resource: "FILE", fileSize: "3" });
        return { stagedUploadsCreate: { stagedTargets: [{ url: "https://up", resourceUrl: "https://res/1", parameters: [{ name: "key", value: "k" }] }], userErrors: [] } };
      }
      expect(vars.files[0]).toEqual({ originalSource: "https://res/1", contentType: "FILE", filename: "ACME 88213.pdf" });
      return { fileCreate: { files: [{ id: "gid://shopify/GenericFile/9" }], userErrors: [] } };
    };
    const posted: FormData[] = [];
    const id = await uploadFile(graphql, { filename: "ACME 88213.pdf", mimeType: "application/pdf", data: new Blob(["pdf"]) }, async (url, init) => {
      expect(url).toBe("https://up");
      posted.push(init.body);
      return { ok: true, status: 204, text: async () => "" };
    });
    expect(id).toBe("gid://shopify/GenericFile/9");
    expect(calls).toEqual(["StageUpload", "CreateFile"]);
    expect(posted[0]!.get("key")).toBe("k");
    expect(posted[0]!.get("file")).toBeInstanceOf(Blob);
  });

  it("stops when the upload fails, before creating a file", async () => {
    const calls: string[] = [];
    const graphql: AdminGraphql = async (query) => {
      calls.push(/(?:query|mutation)\s+(\w+)/.exec(query)![1]!);
      return { stagedUploadsCreate: { stagedTargets: [{ url: "https://up", resourceUrl: "r", parameters: [] }], userErrors: [] } };
    };
    await expect(
      uploadFile(graphql, { filename: "a.pdf", mimeType: "application/pdf", data: new Blob(["x"]) }, async () => ({ ok: false, status: 403, text: async () => "denied" })),
    ).rejects.toThrow(/403/);
    expect(calls).toEqual(["StageUpload"]);
  });
});
