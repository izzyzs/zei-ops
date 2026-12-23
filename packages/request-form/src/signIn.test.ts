import { describe, expect, it } from "vitest";
import {
  cookieKey,
  hashPin,
  newSession,
  pinMatches,
  readSession,
  REMEMBER_DAYS,
  signSession,
  SignInRefused,
} from "./signIn";

const SHOP = "acme.myshopify.com";

describe("PINs", () => {
  it("are stored hashed and checked", async () => {
    const stored = await hashPin("4821");
    expect(stored).not.toContain("4821");
    expect(await pinMatches("4821", stored)).toBe(true);
    expect(await pinMatches("4822", stored)).toBe(false);
  });

  it("are 4 to 8 digits", async () => {
    for (const pin of ["123", "123456789", "12a4", ""]) await expect(hashPin(pin)).rejects.toThrow(SignInRefused);
  });
});



describe("the phone's cookie", () => {
  const key = cookieKey("app-secret");
  it(`remembers the phone for ${REMEMBER_DAYS} days`, () => {
    const now = Date.parse("2026-12-18T15:00:00Z");
    const s = newSession(SHOP, "staff-1", 3, 1, now);
    const cookie = signSession(s, key);
    expect(readSession(cookie, key, now + 1000)).toEqual(s);
    expect(readSession(cookie, key, now + REMEMBER_DAYS * 86_400_000 + 1)).toBeNull();
  });

  it("refuses a forged or edited cookie, or one signed with another key", () => {
    const s = newSession(SHOP, "staff-1", 3, 1);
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
