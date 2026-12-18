import { describe, expect, it } from "vitest";
import { buildRequest, unconfirmedToClose } from "@zei-ops/core";
import { closeRequests, openRequests, PhotoRefused, requestFields, requestFormWriter } from "./customerRequests";
import type { Fetcher } from "./files";
import type { AdminGraphql } from "./setup/runSetup";

type Obj = { handle: string; fields: { key: string; value: string | null }[] };

/** In-memory stand-in for the customer_request endpoints and Shopify Files. Logs every operation. */
function fakeShopify() {
  const objects = new Map<string, Obj>();
  const calls: string[] = [];
  const graphql: AdminGraphql = async (query, vars: any) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)![1]!;
    calls.push(op);
    switch (op) {
      case "StageUpload":
        return { stagedUploadsCreate: { stagedTargets: [{ url: "https://upload", resourceUrl: "https://staged/1", parameters: [{ name: "key", value: "k" }] }], userErrors: [] } };
      case "CreateFile":
        expect(vars.files[0].contentType).toBe("IMAGE");
        return { fileCreate: { files: [{ id: "gid://shopify/MediaImage/9" }], userErrors: [] } };
      case "UpsertCustomerRequest": {
        expect(query).toContain(`type: "customer_request"`);
        const prev = objects.get(vars.handle);
        const fields = new Map((prev?.fields ?? []).map((f) => [f.key, f]));
        for (const f of vars.fields) fields.set(f.key, f);
        objects.set(vars.handle, { handle: vars.handle, fields: [...fields.values()] });
        return { metaobjectUpsert: { metaobject: { id: "gid://shopify/Metaobject/1" }, userErrors: [] } };
      }
      case "OpenCustomerRequests":
        return {
          metaobjects: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [...objects.values()].filter((o) => o.fields.some((f) => f.key === "status" && f.value === "open")),
          },
        };
      default:
        throw new Error(`Unexpected operation ${op}`);
    }
  };
  const fetcher: Fetcher = async () => ({ ok: true, status: 204, text: async () => "" });
  return { graphql, fetcher, objects, calls };
}

const who = (handle: string, requestedAt = "2026-12-18T15:00:00.000Z") => ({ handle, requestedBy: "Dana", requestedAt });
const jpeg = (bytes = 1000) => ({ filename: "IMG 0042.HEIC.jpg", mimeType: "image/jpeg", data: new Blob([new Uint8Array(bytes)]) });

describe("requestFields", () => {
  it("writes the spec's field keys, and leaves out empty ones", () => {
    const r = buildRequest({ itemId: "1001", quantity: 2 }, who("req-a"));
    expect(requestFields(r)).toEqual([
      { key: "quantity", value: "2" },
      { key: "requested_by", value: "Dana" },
      { key: "requested_at", value: "2026-12-18T15:00:00.000Z" },
      { key: "status", value: "open" },
      { key: "variant", value: "gid://shopify/ProductVariant/1001" },
    ]);
  });
});

describe("Q1: the request form writes only the request and its photo", () => {
  it("a not-in-catalog request with a photo: one staged upload, one file, one upsert, nothing else", async () => {
    const s = fakeShopify();
    const form = requestFormWriter(s.graphql, s.fetcher);
    const photo = await form.uploadPhoto(jpeg());
    await form.add(buildRequest({ photoFile: photo, freeText: "rice water shampoo", customerContact: "555-0100" }, who("req-b")));
    expect(s.calls).toEqual(["StageUpload", "CreateFile", "UpsertCustomerRequest"]);
    const saved = s.objects.get("req-b")!.fields;
    expect(saved).toContainEqual({ key: "photo", value: "gid://shopify/MediaImage/9" });
  });

  it("a catalog request: one upsert, nothing else", async () => {
    const s = fakeShopify();
    await requestFormWriter(s.graphql, s.fetcher).add(buildRequest({ itemId: "1001" }, who("req-c")));
    expect(s.calls).toEqual(["UpsertCustomerRequest"]);
  });

  it("a retry with the same handle updates the same record, never a second one", async () => {
    const s = fakeShopify();
    const form = requestFormWriter(s.graphql, s.fetcher);
    const r = buildRequest({ itemId: "1001" }, who("req-d"));
    await form.add(r);
    await form.add(r);
    expect(s.objects.size).toBe(1);
  });

  it("refuses files that aren't photos, and photos that weren't shrunk, before uploading anything", async () => {
    const s = fakeShopify();
    const form = requestFormWriter(s.graphql, s.fetcher);
    await expect(form.uploadPhoto({ ...jpeg(), mimeType: "application/pdf" })).rejects.toThrow(PhotoRefused);
    await expect(form.uploadPhoto(jpeg(6 * 1024 * 1024))).rejects.toThrow(PhotoRefused);
    await expect(form.uploadPhoto(jpeg(0))).rejects.toThrow(PhotoRefused);
    expect(s.calls).toEqual([]);
  });

  it("only adds open requests", async () => {
    const s = fakeShopify();
    const r = { ...buildRequest({ itemId: "1001" }, who("req-e")), status: "closed" as const };
    await expect(requestFormWriter(s.graphql, s.fetcher).add(r)).rejects.toThrow();
    expect(s.calls).toEqual([]);
  });

  it("Q3: the writer has no way to read a request back", () => {
    const s = fakeShopify();
    expect(Object.keys(requestFormWriter(s.graphql, s.fetcher)).sort()).toEqual(["add", "uploadPhoto"]);
  });
});

describe("Q2: the nightly close", () => {
  it("closes an unconfirmed request on day 45 by writing only its status", async () => {
    const s = fakeShopify();
    const form = requestFormWriter(s.graphql, s.fetcher);
    await form.add(buildRequest({ freeText: "rice water shampoo" }, who("req-vague", "2026-11-01T12:00:00.000Z")));
    await form.add(buildRequest({ itemId: "1001" }, who("req-item", "2026-11-01T12:00:00.000Z")));

    const open = await openRequests(s.graphql);
    expect(unconfirmedToClose(open, new Date("2026-12-15T12:00:00.000Z"), 45)).toEqual([]);
    const due = unconfirmedToClose(open, new Date("2026-12-16T12:00:00.000Z"), 45);
    expect(due.map((r) => r.handle)).toEqual(["req-vague"]);

    s.calls.length = 0;
    expect(await closeRequests(s.graphql, due.map((r) => r.handle))).toEqual({ closed: ["req-vague"], failed: [] });
    expect(s.calls).toEqual(["UpsertCustomerRequest"]);
    const vague = new Map(s.objects.get("req-vague")!.fields.map((f) => [f.key, f.value]));
    expect(vague.get("status")).toBe("closed");
    expect(vague.get("free_text")).toBe("rice water shampoo");
    expect((await openRequests(s.graphql)).map((r) => r.handle)).toEqual(["req-item"]);
  });
});
