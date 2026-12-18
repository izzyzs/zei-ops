import { describe, expect, it } from "vitest";
import {
  cookieKey,
  formLink,
  formLinks,
  hashPin,
  LOCK_MINUTES,
  MAX_TRIES,
  newSession,
  pinMatches,
  readSession,
  REMEMBER_DAYS,
  signSession,
  SignInRefused,
  staffList,
} from "./signIn";
import { requestFormSql } from "./testing";

const SHOP = "acme.myshopify.com";

describe("PINs", () => {
  it("are stored hashed and checked", () => {
    const stored = hashPin("4821");
    expect(stored).not.toContain("4821");
    expect(pinMatches("4821", stored)).toBe(true);
    expect(pinMatches("4822", stored)).toBe(false);
  });

  it("are 4 to 8 digits", () => {
    for (const pin of ["123", "123456789", "12a4", ""]) expect(() => hashPin(pin)).toThrow(SignInRefused);
  });
});

describe("the form link", () => {
  it("finds the shop by the secret, and shows the current one again for reprinting", async () => {
    const sql = await requestFormSql();
    const { secret, version } = await formLink(sql, SHOP).renew();
    expect(version).toBe(1);
    expect(await formLinks(sql).find(secret)).toEqual({ shop: SHOP, version: 1 });
    expect((await formLink(sql, SHOP).current())!.secret).toBe(secret);
    expect(secret.length).toBeGreaterThanOrEqual(32);
  });

  it("a new QR code stops the old one working", async () => {
    const sql = await requestFormSql();
    const old = await formLink(sql, SHOP).renew();
    const next = await formLink(sql, SHOP).renew();
    expect(next.version).toBe(2);
    expect(await formLinks(sql).find(old.secret)).toBeNull();
    expect(await formLinks(sql).find(next.secret)).toEqual({ shop: SHOP, version: 2 });
  });

  it("refuses made-up secrets", async () => {
    const sql = await requestFormSql();
    await formLink(sql, SHOP).renew();
    expect(await formLinks(sql).find("x".repeat(32))).toBeNull();
    expect(await formLinks(sql).find("../etc")).toBeNull();
  });
});

describe("the staff list", () => {
  it("offers only active names and checks their PIN", async () => {
    const sql = await requestFormSql();
    const staff = staffList(sql, SHOP);
    const dana = await staff.add("  Dana  ", "4821");
    const lee = await staff.add("Lee", "1111");
    await staff.setActive(lee.staffId, false);
    expect((await staff.active()).map((s) => s.name)).toEqual(["Dana"]);
    expect((await staff.checkPin(dana.staffId, "4821")).name).toBe("Dana");
    await expect(staff.checkPin(lee.staffId, "1111")).rejects.toThrow(SignInRefused);
  });

  it("refuses a second active person with the same name", async () => {
    const sql = await requestFormSql();
    const staff = staffList(sql, SHOP);
    await staff.add("Dana", "4821");
    await expect(staff.add("dana", "1234")).rejects.toThrow(SignInRefused);
  });

  it(`locks a name for ${LOCK_MINUTES} minutes after ${MAX_TRIES} wrong PINs, even against the right PIN`, async () => {
    const sql = await requestFormSql();
    const staff = staffList(sql, SHOP);
    const dana = await staff.add("Dana", "4821");
    const t0 = new Date("2026-12-18T15:00:00Z");
    for (let i = 0; i < MAX_TRIES; i++) await expect(staff.checkPin(dana.staffId, "0000", t0)).rejects.toThrow(SignInRefused);
    await expect(staff.checkPin(dana.staffId, "4821", new Date(t0.getTime() + 60_000))).rejects.toThrow(/Too many/);
    const later = new Date(t0.getTime() + (LOCK_MINUTES + 1) * 60_000);
    expect((await staff.checkPin(dana.staffId, "4821", later)).name).toBe("Dana");
  });

  it("a new PIN replaces the old one and clears a lock", async () => {
    const sql = await requestFormSql();
    const staff = staffList(sql, SHOP);
    const dana = await staff.add("Dana", "4821");
    for (let i = 0; i < MAX_TRIES; i++) await expect(staff.checkPin(dana.staffId, "0000")).rejects.toThrow();
    await staff.setPin(dana.staffId, "9999");
    await expect(staff.checkPin(dana.staffId, "4821")).rejects.toThrow("Wrong PIN.");
    expect((await staff.checkPin(dana.staffId, "9999")).name).toBe("Dana");
  });

  it("keeps each shop's staff apart", async () => {
    const sql = await requestFormSql();
    await staffList(sql, SHOP).add("Dana", "4821");
    expect(await staffList(sql, "other.myshopify.com").all()).toEqual([]);
  });
});

describe("the phone's cookie", () => {
  const key = cookieKey("app-secret");
  it(`remembers the phone for ${REMEMBER_DAYS} days`, () => {
    const now = Date.parse("2026-12-18T15:00:00Z");
    const s = newSession(SHOP, "staff-1", 3, now);
    const cookie = signSession(s, key);
    expect(readSession(cookie, key, now + 1000)).toEqual(s);
    expect(readSession(cookie, key, now + REMEMBER_DAYS * 86_400_000 + 1)).toBeNull();
  });

  it("refuses a forged or edited cookie, or one signed with another key", () => {
    const s = newSession(SHOP, "staff-1", 3);
    const cookie = signSession(s, key);
    const [body, mac] = cookie.split(".");
    const edited = Buffer.from(JSON.stringify({ ...s, staffId: "staff-2" })).toString("base64url");
    expect(readSession(`${edited}.${mac}`, key)).toBeNull();
    expect(readSession(`${body}.`, key)).toBeNull();
    expect(readSession(cookie, cookieKey("other-secret"))).toBeNull();
    expect(readSession("garbage", key)).toBeNull();
    expect(readSession(undefined, key)).toBeNull();
  });
});
