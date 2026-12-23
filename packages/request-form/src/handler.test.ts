import { describe, expect, it } from "vitest";
import type { CustomerRequest } from "@zei-ops/core";
import { catalogCopy } from "./catalog";
import { COOKIE, requestFormHandler, type FormWriter } from "./handler";
import { cookieKey, formLink, formLinks, staffList } from "./signIn";
import { requestFormSql } from "./testing";

const SHOP = "acme.myshopify.com";
const CONTACT = "555-0100-secret";
const DESCRIPTION = "rice water shampoo for curls";

async function setup({ writable = true } = {}) {
  const sql = await requestFormSql();
  const { secret } = await formLink(sql, SHOP).renew();
  const dana = await staffList(sql, SHOP).add("Dana", "4821");
  await catalogCopy(sql, SHOP).upsert([{ itemId: "1001", productId: "501", title: "Acme Edge Control", vendor: "Acme Wholesale", barcode: "0999", sku: "0999" }]);
  const calls: string[] = [];
  const saved: CustomerRequest[] = [];
  const writer: FormWriter = {
    async uploadPhoto(p) {
      calls.push(`uploadPhoto:${p.mimeType}`);
      return "gid://shopify/MediaImage/9";
    },
    async add(r) {
      calls.push(`add:${r.handle}`);
      saved.push(r);
    },
  };
  const handler = requestFormHandler({
    links: formLinks(sql),
    staff: (shop) => staffList(sql, shop),
    catalog: (shop) => catalogCopy(sql, shop),
    assertWritable: (shop) => {
      if (!writable) throw new Error(`Store ${shop} is not on ZEI_OPS_ALLOWED_STORES`);
    },
    writer: async () => writer,
    cookieKey: cookieKey("app-secret"),
    secureCookie: true,
    now: () => new Date("2026-12-18T15:00:00Z"),
  });
  const replies: unknown[] = [];
  const form = (fields: Record<string, string | Blob>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    return f;
  };
  const act = async (cookies: string | null, fields: Record<string, string | Blob>) => {
    const r = await handler.act(secret, cookies, form(fields));
    replies.push(r);
    return r;
  };
  const view = async (cookies: string | null) => {
    const r = await handler.view(secret, cookies);
    replies.push(r);
    return r;
  };
  const signIn = async () => {
    const r = await act(null, { intent: "signin", staffId: dana.staffId, pin: "4821" });
    return r.setCookie!.split(";")[0]!;
  };
  return { sql, secret, dana, handler, act, view, signIn, calls, saved, replies };
}

const photo = () => new File([new Uint8Array([0xff, 0xd8, 0xff, 0])], "IMG_1.jpg", { type: "image/jpeg" });
const ID = "20261218-ab12cd34ef56";

describe("sign-in", () => {
  it("shows the active names, then remembers the phone with a secure cookie", async () => {
    const s = await setup();
    expect((await s.view(null)).body).toEqual({ view: "signin", staff: [{ staffId: s.dana.staffId, name: "Dana" }] });
    const r = await s.act(null, { intent: "signin", staffId: s.dana.staffId, pin: "4821" });
    expect(r.setCookie).toMatch(new RegExp(`^${COOKIE}=.+; Path=/r; HttpOnly; SameSite=Lax; Max-Age=10368000; Secure$`));
    expect((await s.view(await s.signIn())).body).toEqual({ view: "form", name: "Dana" });
  });

  it("a wrong PIN signs no one in", async () => {
    const s = await setup();
    const r = await s.act(null, { intent: "signin", staffId: s.dana.staffId, pin: "0000" });
    expect(r.status).toBe(400);
    expect(r.setCookie).toBeUndefined();
  });

  it("an old QR code shows nothing, and a new one signs phones out", async () => {
    const s = await setup();
    const cookie = await s.signIn();
    const { secret } = await formLink(s.sql, SHOP).renew();
    expect((await s.view(cookie)).body).toEqual({ view: "gone" });
    expect((await s.handler.view(secret, cookie)).body).toMatchObject({ view: "signin" });
  });

  it("switching a name back on doesn't let the old phone in: it needs the PIN again", async () => {
    const s = await setup();
    const cookie = await s.signIn();
    const staff = staffList(s.sql, SHOP);
    await staff.setActive(s.dana.staffId, false);
    await staff.setActive(s.dana.staffId, true);
    expect((await s.view(cookie)).body).toMatchObject({ view: "signin", staff: [{ name: "Dana" }] });
    expect((await s.act(cookie, { intent: "save", id: ID, itemId: "1001" })).status).toBe(401);
    expect((await s.view(await s.signIn())).body).toEqual({ view: "form", name: "Dana" });
  });

  it("a new PIN signs that person's phones out, and no one else's", async () => {
    const s = await setup();
    const staff = staffList(s.sql, SHOP);
    const lee = await staff.add("Lee", "1111");
    const danas = await s.signIn();
    const lees = (await s.act(null, { intent: "signin", staffId: lee.staffId, pin: "1111" })).setCookie!.split(";")[0]!;
    await staff.setPin(s.dana.staffId, "9999");
    expect((await s.view(danas)).body).toMatchObject({ view: "signin" });
    expect((await s.act(danas, { intent: "save", id: ID, itemId: "1001" })).status).toBe(401);
    expect((await s.view(lees)).body).toEqual({ view: "form", name: "Lee" });
  });

  it("switching a name off signs that phone out", async () => {
    const s = await setup();
    const cookie = await s.signIn();
    await staffList(s.sql, SHOP).setActive(s.dana.staffId, false);
    expect((await s.view(cookie)).body).toMatchObject({ view: "signin", staff: [] });
    expect((await s.act(cookie, { intent: "save", id: ID, itemId: "1001" })).status).toBe(401);
  });

  it("nothing but sign-in works without a cookie", async () => {
    const s = await setup();
    expect((await s.act(null, { intent: "search", q: "edge" })).status).toBe(401);
    expect((await s.act(null, { intent: "save", id: ID, itemId: "1001" })).status).toBe(401);
    expect(s.calls).toEqual([]);
  });
});

describe("search", () => {
  it("finds catalog products by words or an exact scan", async () => {
    const s = await setup();
    const cookie = await s.signIn();
    expect((await s.act(cookie, { intent: "search", q: "edge" })).body).toMatchObject({ kind: "matches", matches: [{ itemId: "1001" }] });
    expect((await s.act(cookie, { intent: "search", q: "0999", scan: "1" })).body).toMatchObject({ matches: [{ itemId: "1001" }] });
    expect((await s.act(cookie, { intent: "search", q: "099", scan: "1" })).body).toEqual({ kind: "matches", matches: [] });
  });
});

describe("Q1: saving writes only the request and its photo", () => {
  it("a catalog request is one add, saved under the signed-in name", async () => {
    const s = await setup();
    const cookie = await s.signIn();
    expect((await s.act(cookie, { intent: "save", id: ID, itemId: "1001", quantity: "2" })).body).toEqual({ kind: "saved" });
    expect(s.calls).toEqual([`add:req-${ID}`]);
    expect(s.saved[0]).toMatchObject({ itemId: "1001", quantity: 2, requestedBy: "Dana", status: "open" });
  });

  it("a not-in-catalog request uploads the photo, then adds the request with it", async () => {
    const s = await setup();
    const cookie = await s.signIn();
    await s.act(cookie, { intent: "save", id: ID, freeText: DESCRIPTION, customerContact: CONTACT, photo: photo() });
    expect(s.calls).toEqual(["uploadPhoto:image/jpeg", `add:req-${ID}`]);
    expect(s.saved[0]).toMatchObject({ photoFile: "gid://shopify/MediaImage/9", freeText: DESCRIPTION, customerContact: CONTACT });
  });

  it("an invalid request writes nothing, not even its photo", async () => {
    const s = await setup();
    const cookie = await s.signIn();
    expect((await s.act(cookie, { intent: "save", id: ID, quantity: "0", photo: photo() })).status).toBe(400);
    expect((await s.act(cookie, { intent: "save", id: "short", itemId: "1001" })).status).toBe(400);
    expect((await s.act(cookie, { intent: "save", id: ID, customerContact: CONTACT })).status).toBe(400);
    expect(s.calls).toEqual([]);
  });

  it("a store not on the allowlist gets nothing written", async () => {
    const s = await setup({ writable: false });
    const cookie = await s.signIn();
    expect((await s.act(cookie, { intent: "save", id: ID, itemId: "1001", photo: photo() })).status).toBe(502);
    expect(s.calls).toEqual([]);
  });
});

describe("Q3: no answer carries a saved request or a customer contact", () => {
  it("across sign-in, views, search and saves", async () => {
    const s = await setup();
    const cookie = await s.signIn();
    await s.act(cookie, { intent: "save", id: ID, freeText: DESCRIPTION, customerContact: CONTACT, link: "example.com/rice", photo: photo() });
    await s.act(cookie, { intent: "save", id: "20261218-ab12cd34ef57", itemId: "1001", customerContact: CONTACT });
    await s.act(cookie, { intent: "save", id: "20261218-ab12cd34ef58", freeText: DESCRIPTION, quantity: "oops", customerContact: CONTACT });
    await s.act(cookie, { intent: "search", q: "rice" });
    await s.act(cookie, { intent: "search", q: CONTACT });
    await s.view(cookie);
    await s.view(null);
    expect(s.saved).toHaveLength(2);
    for (const reply of s.replies) {
      const text = JSON.stringify(reply);
      for (const secret of [CONTACT, DESCRIPTION, "example.com/rice", "MediaImage", "req-", "requestedBy", "Dana\",\"requested"]) {
        expect(text, `reply leaks ${secret}: ${text}`).not.toContain(secret);
      }
    }
    // A save answers with nothing but "saved".
    expect(s.replies.filter((r: any) => r.body.kind === "saved").map((r: any) => r.body)).toEqual([{ kind: "saved" }, { kind: "saved" }]);
  });
});
