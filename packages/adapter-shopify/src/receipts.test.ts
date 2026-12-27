import { describe, expect, it } from "vitest";
import { openInvoice, type RecordStore } from "@zei-ops/core";
import { acmeReceipt } from "../../core/src/testing/receiptFixture";
import type { DistributorRecord } from "./offers";
import { getReceipt, listReceipts, receiptBills, setReceiptPaid, receiptFields, receiptStore, receivedSoFar } from "./receipts";
import { uploadFile } from "./files";
import type { AdminGraphql } from "./setup/runSetup";

const acme: DistributorRecord = { id: "gid://shopify/Metaobject/1", handle: "acme-wholesale", name: "Acme Wholesale" };

/** In-memory stand-in for the receipt and lot metaobject endpoints. */
function fakeStore({ ignoreFilter = false } = {}) {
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
        const status = ignoreFilter ? undefined : vars.query.split(":")[1];
        const nodes = [...objects.values()]
          .filter((o) => !status || o.fields.some((f) => f.key === "status" && f.value === status))
          .map(withRefs);
        return { metaobjects: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } };
      }
      case "LotsForInvoice":
        return {
          metaobjects: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { handle: "lot-acme-wholesale-88213-v1001", quantity: { value: "12" } },
              { handle: "lot-acme-wholesale-88213-v1002", quantity: { value: "6" } },
              { handle: "lot-acme-wholesale-88213-1", quantity: { value: "9" } },
              { handle: "lot-northside-88213-v1001", quantity: { value: "4" } },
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
    const r = acmeReceipt({
      firstScanFile: "gid://shopify/GenericFile/9",
      status: "closed",
      freight: { amount: "5.40", currencyCode: "USD" },
      invoiceDiscount: { amount: "1.00", currencyCode: "USD" },
      closedBy: "Ben",
      closedAt: "2026-12-16T10:00:00Z",
      history: [{ what: "close", freight: "5.40", invoiceDiscount: "1.00", by: "Ben", at: "2026-12-16T10:00:00Z" }],
    });
    await receiptStore(graphql, acme).upsertReceipt(r);
    const back = await getReceipt(graphql, r.handle);
    const { id, firstScanUrl, ...rest } = back!;
    expect(rest).toEqual(r);
    expect(firstScanUrl).toBe("https://cdn/x.pdf");
  });

  it("labels the receipt and leaves empty fields out", () => {
    const fields = new Map(receiptFields(acmeReceipt(), acme).map((f) => [f.key, f.value]));
    expect(fields.get("label")).toBe("Acme Wholesale · INV 88213 · 2026-12-10");
    expect(fields.get("invoice_date")).toBe("2026-12-10");
    expect(fields.get("history")).toBe("[]");
    expect(fields.has("freight")).toBe(false);
    expect(fields.has("closed_by")).toBe(false);
  });

  it("refuses a receipt for another distributor", () => {
    expect(() => receiptFields(acmeReceipt({ distributorHandle: "northside" }), acme)).toThrow();
  });

  it("opening an invoice that already has a receipt opens it and writes nothing", async () => {
    const { graphql, calls } = fakeStore();
    const store = receiptStore(graphql, acme) as RecordStore;
    const open = { distributorHandle: "acme-wholesale", invoiceNumber: "88213", invoiceDate: "2026-12-10", at: "t" };
    await openInvoice(store, { ...open, by: "Ben" });
    calls.length = 0;
    const again = await openInvoice(store, { ...open, by: "Ana" });
    expect(again.existed).toBe(true);
    expect(again.receipt.startedBy).toBe("Ben");
    expect(calls).toEqual(["ReceiptByHandle"]);
  });

  it("lists receipts by status", async () => {
    const { graphql } = fakeStore();
    const store = receiptStore(graphql, acme);
    await store.upsertReceipt(acmeReceipt());
    await store.upsertReceipt(acmeReceipt({ handle: "receipt-acme-wholesale-90001", invoiceNumber: "90001", status: "closed" }));
    expect((await listReceipts(graphql, "open")).map((r) => r.handle)).toEqual(["receipt-acme-wholesale-88213"]);
    expect((await listReceipts(graphql, "closed")).map((r) => r.handle)).toEqual(["receipt-acme-wholesale-90001"]);
  });

  it("lists receipts by status even when the store ignores the status filter", async () => {
    const { graphql } = fakeStore({ ignoreFilter: true });
    const store = receiptStore(graphql, acme);
    await store.upsertReceipt(acmeReceipt());
    await store.upsertReceipt(acmeReceipt({ handle: "receipt-acme-wholesale-90001", invoiceNumber: "90001", status: "closed" }));
    expect((await listReceipts(graphql, "open")).map((r) => r.handle)).toEqual(["receipt-acme-wholesale-88213"]);
    expect((await listReceipts(graphql, "closed")).map((r) => r.handle)).toEqual(["receipt-acme-wholesale-90001"]);
  });

  it("sums only this receipt's lots for products received so far", async () => {
    const { graphql } = fakeStore();
    expect(await receivedSoFar(graphql, acmeReceipt())).toEqual({ products: 2, units: 18 });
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

describe("bills", () => {
  /** One receipt whose fields a write changes, as Shopify does. */
  function store(fields: Record<string, string> = {}) {
    const writes: { key: string; value: string }[][] = [];
    const graphql: AdminGraphql = async (query, vars: any = {}) => {
      const f = (key: string) => (fields[key] ? { value: fields[key] } : null);
      if (query.includes("query ReceiptPaid")) return { metaobjectByHandle: vars.handle === "receipt-acme-1" ? { id: "1", paidAt: f("paid_at") } : null };
      if (query.includes("query ReceiptBills")) {
        const node = { handle: "receipt-acme-1", distributor: { reference: { handle: "acme" } }, number: { value: "1" }, date: { value: "2026-12-01" }, freight: { value: '{"amount":"5.0","currency_code":"USD"}' }, discount: null, status: { value: "closed" }, paidAt: f("paid_at"), paidBy: f("paid_by") };
        return { metaobjects: { pageInfo: { hasNextPage: !vars.after, endCursor: "c" }, nodes: vars.after ? [node] : [] } };
      }
      writes.push(vars.fields);
      for (const x of vars.fields) fields[x.key] = x.value;
      return { metaobjectUpsert: { metaobject: { id: "1", handle: vars.handle }, userErrors: [] } };
    };
    return { graphql, writes };
  }

  it("marks a bill paid and back, writing only the paid fields and only once", async () => {
    const s = store();
    const paid = { at: "2026-12-27T15:00:00.000Z", by: "Ana" };
    await setReceiptPaid(s.graphql, "receipt-acme-1", paid);
    await setReceiptPaid(s.graphql, "receipt-acme-1", { ...paid, by: "Ben" });
    expect(await receiptBills(s.graphql)).toEqual([{ handle: "receipt-acme-1", distributorHandle: "acme", invoiceNumber: "1", invoiceDate: "2026-12-01", freight: { amount: "5.00", currencyCode: "USD" }, invoiceDiscount: undefined, status: "closed", paidAt: paid.at, paidBy: "Ana" }]);
    await setReceiptPaid(s.graphql, "receipt-acme-1", null);
    expect((await receiptBills(s.graphql))[0]!.paidAt).toBeUndefined();
    expect(s.writes.map((w) => w.map((f) => f.key))).toEqual([["paid_at", "paid_by"], ["paid_at", "paid_by"]]);
  });

  it("never makes a receipt", async () => {
    const s = store();
    await expect(setReceiptPaid(s.graphql, "receipt-acme-2", { at: "t", by: "Ana" })).rejects.toThrow(/no longer exists/);
    expect(s.writes).toEqual([]);
  });
});
