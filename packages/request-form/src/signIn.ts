/**
 * The request form's light sign-in (docs/architecture.md, Staff request form):
 * a QR code whose address carries a secret, then a name and a PIN once per
 * phone. The phone is remembered by a signed cookie, so no session table is
 * needed. Switching a name off, giving it a new PIN, or making a new QR code
 * signs those phones out for good.
 */

import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Sql } from "@zei-ops/ledger-postgres";

/** How long a phone stays signed in. "A few months" in the spec. */
export const REMEMBER_DAYS = 120;
/** Wrong PINs in a row before a name is locked for a while. */
export const MAX_TRIES = 5;
export const LOCK_MINUTES = 15;

/* ---------- PINs ---------- */

export class SignInRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInRefused";
  }
}

export function checkPinShape(pin: string): void {
  if (!/^\d{4,8}$/.test(pin)) throw new SignInRefused("A PIN is 4 to 8 digits.");
}

// Async, so checking a PIN never blocks the app's other work.
const scryptAsync = promisify(scrypt) as (pin: string, salt: Buffer, length: number) => Promise<Buffer>;

export async function hashPin(pin: string): Promise<string> {
  checkPinShape(pin);
  const salt = randomBytes(16);
  const hash = await scryptAsync(pin, salt, 32);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export async function pinMatches(pin: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "hex");
  const got = await scryptAsync(pin, Buffer.from(salt, "hex"), want.length);
  return timingSafeEqual(want, got);
}

/* ---------- The form's link (QR code) ---------- */

export interface FormLinks {
  /** The shop and link version for a secret from an address, or null if it's not (or no longer) a form link. */
  find(secret: string): Promise<{ shop: string; version: number } | null>;
}

/**
 * The shop's form link. The secret is kept as it is, so the Admin page can
 * show the QR code again for reprinting; it only opens the sign-in screen,
 * which still needs a name and PIN.
 */
export function formLink(sql: Sql, shop: string) {
  return {
    async current(): Promise<{ secret: string; version: number; createdAt: string } | null> {
      const rows = await sql.all<{ secret: string; version: number; created_at: string }>(`SELECT secret, version, created_at FROM request_form_link WHERE shop = ?`, [shop]);
      return rows[0] ? { secret: rows[0].secret, version: Number(rows[0].version), createdAt: rows[0].created_at } : null;
    },
    /** Makes a new secret, replacing any old one: the old QR code stops working and signed-in phones are signed out. */
    async renew(now = new Date()): Promise<{ secret: string; version: number }> {
      const secret = randomBytes(24).toString("base64url");
      return sql.transaction(async (tx) => {
        const rows = await tx.all<{ version: number }>(`SELECT version FROM request_form_link WHERE shop = ?`, [shop]);
        const version = rows[0] ? Number(rows[0].version) + 1 : 1;
        await tx.run(
          `INSERT INTO request_form_link (shop, secret, version, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (shop) DO UPDATE SET secret = excluded.secret, version = excluded.version, created_at = excluded.created_at`,
          [shop, secret, version, now.toISOString()],
        );
        return { secret, version };
      });
    },
  };
}

export function formLinks(sql: Sql): FormLinks {
  return {
    async find(secret) {
      if (!/^[A-Za-z0-9_-]{20,64}$/.test(secret)) return null;
      const rows = await sql.all<{ shop: string; version: number }>(`SELECT shop, version FROM request_form_link WHERE secret = ?`, [secret]);
      return rows[0] ? { shop: rows[0].shop, version: Number(rows[0].version) } : null;
    },
  };
}

/* ---------- Staff list ---------- */

export interface StaffMember {
  staffId: string;
  name: string;
  active: boolean;
  /** Goes up when the name is switched off or gets a new PIN, which signs its phones out for good. */
  signInVersion: number;
}

const cleanName = (name: string) => name.replace(/\s+/g, " ").trim().slice(0, 60);

export function staffList(sql: Sql, shop: string) {
  const all = async (): Promise<StaffMember[]> =>
    (await sql.all<{ staff_id: string; name: string; active: number; sign_in_version: number }>(`SELECT staff_id, name, active, sign_in_version FROM request_staff WHERE shop = ? ORDER BY name`, [shop])).map(
      (r) => ({ staffId: r.staff_id, name: r.name, active: Number(r.active) === 1, signInVersion: Number(r.sign_in_version) }),
    );
  return {
    all,
    /** The names offered on the sign-in screen. */
    async active(): Promise<StaffMember[]> {
      return (await all()).filter((s) => s.active);
    },
    async get(staffId: string): Promise<StaffMember | null> {
      return (await all()).find((s) => s.staffId === staffId) ?? null;
    },
    async add(name: string, pin: string, now = new Date()): Promise<StaffMember> {
      const clean = cleanName(name);
      if (!clean) throw new SignInRefused("Enter a name.");
      if ((await all()).some((s) => s.active && s.name.toLowerCase() === clean.toLowerCase())) throw new SignInRefused(`${clean} is already on the list.`);
      const staffId = randomUUID();
      await sql.run(
        `INSERT INTO request_staff (shop, staff_id, name, pin_hash, active, failed_tries, locked_until, created_at) VALUES (?, ?, ?, ?, 1, 0, NULL, ?)`,
        [shop, staffId, clean, await hashPin(pin), now.toISOString()],
      );
      return { staffId, name: clean, active: true, signInVersion: 1 };
    },
    /** Switching off also ends the name's sign-ins, so switching it back on doesn't let an old phone in. */
    async setActive(staffId: string, active: boolean): Promise<void> {
      await sql.run(
        active
          ? `UPDATE request_staff SET active = 1 WHERE shop = ? AND staff_id = ?`
          : `UPDATE request_staff SET active = 0, sign_in_version = sign_in_version + 1 WHERE shop = ? AND staff_id = ?`,
        [shop, staffId],
      );
    },
    /** Also ends the name's sign-ins: each phone needs the new PIN. */
    async setPin(staffId: string, pin: string): Promise<void> {
      await sql.run(`UPDATE request_staff SET pin_hash = ?, failed_tries = 0, locked_until = NULL, sign_in_version = sign_in_version + 1 WHERE shop = ? AND staff_id = ?`, [await hashPin(pin), shop, staffId]);
    },
    /**
     * Checks a PIN. After MAX_TRIES wrong PINs in a row the name is locked for
     * LOCK_MINUTES, so a 4-digit PIN can't be guessed by trying them all. Each
     * try is counted in one statement before the PIN is compared, so tries
     * sent at the same moment can't slip past the limit.
     */
    async checkPin(staffId: string, pin: string, now = new Date()): Promise<StaffMember> {
      const at = now.toISOString();
      const lockedMessage = `Too many wrong PINs. Try again in ${LOCK_MINUTES} minutes, or ask the manager.`;
      const counted = await sql.run(
        `UPDATE request_staff SET failed_tries = failed_tries + 1
         WHERE shop = ? AND staff_id = ? AND active = 1 AND (locked_until IS NULL OR locked_until <= ?)`,
        [shop, staffId, at],
      );
      const rows = await sql.all<{ name: string; pin_hash: string; active: number; failed_tries: number; locked_until: string | null; sign_in_version: number }>(
        `SELECT name, pin_hash, active, failed_tries, locked_until, sign_in_version FROM request_staff WHERE shop = ? AND staff_id = ?`,
        [shop, staffId],
      );
      const row = rows[0];
      if (!row || Number(row.active) !== 1) throw new SignInRefused("Pick your name again.");
      if (counted === 0) throw new SignInRefused(lockedMessage);
      const tries = Number(row.failed_tries);
      // Tries beyond the limit (sent at the same moment) aren't compared at all.
      if (tries <= MAX_TRIES && /^\d{4,8}$/.test(pin) && (await pinMatches(pin, row.pin_hash))) {
        await sql.run(`UPDATE request_staff SET failed_tries = 0, locked_until = NULL WHERE shop = ? AND staff_id = ?`, [shop, staffId]);
        return { staffId, name: row.name, active: true, signInVersion: Number(row.sign_in_version) };
      }
      if (tries >= MAX_TRIES) {
        const until = new Date(now.getTime() + LOCK_MINUTES * 60_000).toISOString();
        await sql.run(`UPDATE request_staff SET failed_tries = 0, locked_until = ? WHERE shop = ? AND staff_id = ?`, [until, shop, staffId]);
        throw new SignInRefused(lockedMessage);
      }
      throw new SignInRefused("Wrong PIN.");
    },
  };
}

/* ---------- The phone's cookie ---------- */

export interface PhoneSession {
  shop: string;
  staffId: string;
  /** The form link's version at sign-in: a new QR code signs every phone out. */
  linkVersion: number;
  /** The name's sign-in version at sign-in: switching it off or a new PIN signs its phones out. */
  staffVersion: number;
  /** Expiry, in ms since 1970. */
  exp: number;
}

/** A signing key for phone cookies, derived from an app secret so no new setting is needed. */
export function cookieKey(appSecret: string): Buffer {
  if (!appSecret) throw new Error("No app secret to sign request-form cookies with");
  return createHmac("sha256", appSecret).update("zei-ops request form cookie v1").digest();
}

export function signSession(s: PhoneSession, key: Buffer): string {
  const body = Buffer.from(JSON.stringify(s)).toString("base64url");
  const mac = createHmac("sha256", key).update(body).digest("base64url");
  return `${body}.${mac}`;
}

/** The session in a cookie value, or null if it's forged, expired or malformed. */
export function readSession(value: string | undefined, key: Buffer, now = Date.now()): PhoneSession | null {
  if (!value) return null;
  const [body, mac] = value.split(".");
  if (!body || !mac) return null;
  const want = createHmac("sha256", key).update(body).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString()) as PhoneSession;
    if (typeof s.shop !== "string" || typeof s.staffId !== "string" || typeof s.linkVersion !== "number" || typeof s.staffVersion !== "number" || typeof s.exp !== "number") return null;
    return s.exp > now ? s : null;
  } catch {
    return null;
  }
}

export function newSession(shop: string, staffId: string, linkVersion: number, staffVersion: number, now = Date.now()): PhoneSession {
  return { shop, staffId, linkVersion, staffVersion, exp: now + REMEMBER_DAYS * 24 * 60 * 60 * 1000 };
}
