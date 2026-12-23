/**
 * What the request form's page does, without the web framework: what to show
 * for an address and cookie, and what each button does. The app's route only
 * turns these answers into a page and HTTP responses, so the whole form can
 * be tested here (Q1, Q3).
 *
 * Q3: no answer from here ever carries a saved request or a customer contact.
 * A save answers only "saved"; search answers only catalog products.
 */

import { buildRequest, requestHandle, RequestInvalid, type CustomerRequest } from "@zei-ops/core";
import type { CatalogMatch } from "./catalog";
import { newSession, readSession, signSession, SignInRefused, type FormLinks, type PhoneSession } from "./signIn";

export const COOKIE = "zei_request_form";

/** What the form may write: the adapter's request-form writer has this shape (Q1). */
export interface FormWriter {
  uploadPhoto(photo: { filename: string; mimeType: string; data: Blob }): Promise<string>;
  add(r: CustomerRequest): Promise<void>;
}

export interface FormDeps {
  links: FormLinks;
  staff: (shop: string) => {
    active(): Promise<{ staffId: string; name: string }[]>;
    get(staffId: string): Promise<{ staffId: string; name: string; active: boolean; signInVersion: number } | null>;
    checkPin(staffId: string, pin: string, now?: Date): Promise<{ staffId: string; name: string; signInVersion: number }>;
  };
  catalog: (shop: string) => { search(text: string, limit?: number): Promise<CatalogMatch[]>; byCode(code: string, limit?: number): Promise<CatalogMatch[]> };
  /** Checked before any write: the store must be on the deployment's allowlist. Throws if not. */
  assertWritable: (shop: string) => void;
  writer: (shop: string) => Promise<FormWriter>;
  cookieKey: Buffer;
  /** Whether cookies need HTTPS (true when hosted). */
  secureCookie: boolean;
  now?: () => Date;
}

export type FormView =
  | { view: "gone" }
  | { view: "signin"; staff: { staffId: string; name: string }[] }
  | { view: "form"; name: string };

export type FormAnswer =
  | { kind: "signed-in" }
  | { kind: "signed-out" }
  | { kind: "matches"; matches: CatalogMatch[] }
  | { kind: "saved" }
  | { kind: "error"; error: string; signIn?: boolean };

export interface Reply<T> {
  status: number;
  body: T;
  /** A Set-Cookie header value to send, if any. */
  setCookie?: string;
}

function cookieValue(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

const cookieHeader = (value: string, maxAgeSeconds: number, secure: boolean) =>
  `${COOKIE}=${value}; Path=/r; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;

const field = (form: FormData, key: string) => {
  const v = form.get(key);
  return typeof v === "string" ? v : undefined;
};

export function requestFormHandler(deps: FormDeps) {
  const now = () => deps.now?.() ?? new Date();

  /** The signed-in person for this link and cookie, if the cookie is still good. */
  async function signedIn(link: { shop: string; version: number }, cookies: string | null): Promise<{ session: PhoneSession; name: string } | null> {
    const session = readSession(cookieValue(cookies, COOKIE), deps.cookieKey, now().getTime());
    if (!session || session.shop !== link.shop || session.linkVersion !== link.version) return null;
    const person = await deps.staff(link.shop).get(session.staffId);
    if (!person || !person.active || person.signInVersion !== session.staffVersion) return null;
    return { session, name: person.name };
  }

  return {
    async view(secret: string, cookies: string | null): Promise<Reply<FormView>> {
      const link = await deps.links.find(secret);
      if (!link) return { status: 404, body: { view: "gone" } };
      const who = await signedIn(link, cookies);
      if (who) return { status: 200, body: { view: "form", name: who.name } };
      const staff = (await deps.staff(link.shop).active()).map((s) => ({ staffId: s.staffId, name: s.name }));
      return { status: 200, body: { view: "signin", staff } };
    },

    async act(secret: string, cookies: string | null, form: FormData): Promise<Reply<FormAnswer>> {
      const link = await deps.links.find(secret);
      if (!link) return { status: 404, body: { kind: "error", error: "This QR code no longer works. Ask the manager for the new one." } };
      const intent = field(form, "intent");

      if (intent === "signin") {
        try {
          const person = await deps.staff(link.shop).checkPin(field(form, "staffId") ?? "", field(form, "pin") ?? "", now());
          const session = newSession(link.shop, person.staffId, link.version, person.signInVersion, now().getTime());
          const maxAge = Math.floor((session.exp - now().getTime()) / 1000);
          return { status: 200, body: { kind: "signed-in" }, setCookie: cookieHeader(signSession(session, deps.cookieKey), maxAge, deps.secureCookie) };
        } catch (e) {
          if (e instanceof SignInRefused) return { status: 400, body: { kind: "error", error: e.message, signIn: true } };
          throw e;
        }
      }

      if (intent === "signout") return { status: 200, body: { kind: "signed-out" }, setCookie: cookieHeader("", 0, deps.secureCookie) };

      const who = await signedIn(link, cookies);
      if (!who) return { status: 401, body: { kind: "error", error: "Sign in again.", signIn: true } };

      if (intent === "search") {
        const q = (field(form, "q") ?? "").slice(0, 100);
        const catalog = deps.catalog(link.shop);
        const matches = field(form, "scan") === "1" ? await catalog.byCode(q) : await catalog.search(q, 20);
        return { status: 200, body: { kind: "matches", matches } };
      }

      if (intent === "save") {
        try {
          const handle = requestHandle(field(form, "id") ?? "");
          // Check everything except the photo before writing anything.
          const photo = form.get("photo");
          const hasPhoto = typeof photo === "object" && photo !== null && (photo as Blob).size > 0;
          const draft = {
            itemId: field(form, "itemId"),
            barcode: field(form, "barcode"),
            link: field(form, "link"),
            freeText: field(form, "freeText"),
            quantity: field(form, "quantity"),
            customerContact: field(form, "customerContact"),
          };
          const who2 = { handle, requestedBy: who.name, requestedAt: now().toISOString() };
          buildRequest({ ...draft, ...(hasPhoto ? { photoFile: "pending" } : {}) }, who2);
          deps.assertWritable(link.shop);
          const writer = await deps.writer(link.shop);
          let photoFile: string | undefined;
          if (hasPhoto) {
            const file = photo as File;
            photoFile = await writer.uploadPhoto({ filename: file.name || "photo.jpg", mimeType: file.type, data: file });
          }
          await writer.add(buildRequest({ ...draft, photoFile }, who2));
          return { status: 200, body: { kind: "saved" } };
        } catch (e) {
          if (e instanceof RequestInvalid || (e instanceof Error && e.name === "PhotoRefused")) return { status: 400, body: { kind: "error", error: e.message } };
          console.error("Request form save failed", e);
          return { status: 502, body: { kind: "error", error: "Not saved: the store didn't answer. Try Save again." } };
        }
      }

      return { status: 400, body: { kind: "error", error: "Unknown action" } };
    },
  };
}
