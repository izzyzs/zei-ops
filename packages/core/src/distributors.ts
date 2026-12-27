/**
 * Distributors page rules: checking what a person typed before a distributor
 * is added or edited. No Shopify here.
 *
 * A distributor's name is also the Vendor value on its products (each product
 * carries one distributor in Vendor), so names are unique ignoring case and
 * spacing. The handle is a slug of the name, made once when the distributor
 * is added and never changed by a rename, because receipt, lot and offer
 * handles start with it.
 */

import { slugify } from "./handles";
import { toMicros, fromMicros } from "./money";

export const ORDERING_PATTERNS = ["weekly", "every 2 weeks", "monthly", "every 2 months", "rep visit", "as needed"] as const;
export type OrderingPattern = (typeof ORDERING_PATTERNS)[number];

/** Reserved for opening lots at go-live; never added, edited or deleted from the page. */
export const OPENING_STOCK_DISTRIBUTOR = "unknown-opening-stock";

export interface DistributorDetails {
  name: string;
  /** Dollars, e.g. "250.00". */
  orderMinimum?: string;
  orderingPattern?: OrderingPattern;
  orderIntervalDays?: number;
  /** Days from the invoice date until it is due; 0 when paid upfront or on delivery. Left out when nobody has said. */
  daysToPay?: number;
  /** Orders from here have no payback target, because they fill gaps between larger ones. */
  noPaybackTarget?: boolean;
  website?: string;
  notes?: string;
}

/** What the form sends: every field as typed. */
export interface DistributorForm {
  name: string;
  orderMinimum: string;
  orderingPattern: string;
  orderIntervalDays: string;
  daysToPay: string;
  /** "yes" or blank. */
  noPaybackTarget: string;
  website: string;
  notes: string;
}

export interface ExistingDistributor {
  handle: string;
  name: string;
}

export class DistributorError extends Error {}

const sameName = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * The name to save: when it matches one of the store's Vendor names except
 * for case or spacing, that Vendor's exact spelling, so the distributor and
 * its products never carry two spellings.
 */
export function matchVendorSpelling(name: string, vendors: string[]): string {
  const exact = vendors.find((v) => v === name.trim());
  if (exact) return exact;
  return vendors.find((v) => sameName(v, name)) ?? name.trim();
}

/**
 * Checks a form and returns clean details. `editing` is the handle of the
 * distributor being edited (left out when adding), so it doesn't clash with
 * its own name.
 */
export function checkDistributor(form: DistributorForm, existing: ExistingDistributor[], editing?: string): DistributorDetails {
  // Trimmed only: inner spacing is kept, because the name must match its products' Vendor exactly.
  const name = form.name.trim();
  if (!name) throw new DistributorError("Type the distributor's name.");
  if (name.length > 255) throw new DistributorError("The name is too long (255 characters at most).");
  // The handle a name would get. An edit keeps its old handle, but its new name must still pass every check Add makes.
  const slug = slugify(name);
  if (!slug) throw new DistributorError("The name needs at least one letter or digit.");
  if (slug === OPENING_STOCK_DISTRIBUTOR) throw new DistributorError("That name is reserved for opening stock.");
  const clash = existing.find((d) => d.handle !== editing && (sameName(d.name, name) || d.handle === slug || slugify(d.name) === slug));
  if (clash) throw new DistributorError(`"${clash.name}" already exists.`);

  const out: DistributorDetails = { name };

  const min = form.orderMinimum.trim().replace(/^\$/, "").replace(/,/g, "");
  if (min) {
    let micros: bigint;
    try {
      micros = toMicros(min);
    } catch {
      throw new DistributorError("The order minimum must be an amount, like 250 or 250.00.");
    }
    if (micros < 0n) throw new DistributorError("The order minimum can't be negative.");
    out.orderMinimum = fromMicros(micros, 2);
  }

  const pattern = form.orderingPattern.trim();
  if (pattern) {
    if (!(ORDERING_PATTERNS as readonly string[]).includes(pattern)) throw new DistributorError("Pick an ordering pattern from the list.");
    out.orderingPattern = pattern as OrderingPattern;
  }

  const days = form.orderIntervalDays.trim();
  if (days) {
    if (!/^\d+$/.test(days) || Number(days) < 1 || Number(days) > 3650) throw new DistributorError("The order interval must be a whole number of days, 1 or more.");
    out.orderIntervalDays = Number(days);
  }

  const toPay = form.daysToPay.trim();
  if (toPay) {
    if (!/^\d+$/.test(toPay) || Number(toPay) > 365) throw new DistributorError("Days to pay must be a whole number from 0 to 365. Type 0 when you pay upfront or on delivery.");
    out.daysToPay = Number(toPay);
  }
  if (form.noPaybackTarget === "yes") out.noPaybackTarget = true;

  let site = form.website.trim();
  if (site) {
    if (!/^https?:\/\//i.test(site)) site = `https://${site}`;
    let url: URL;
    try {
      url = new URL(site);
    } catch {
      throw new DistributorError("The website isn't a web address.");
    }
    if (!url.hostname.includes(".")) throw new DistributorError("The website isn't a web address.");
    out.website = url.toString();
  }

  const notes = form.notes.trim();
  if (notes) out.notes = notes;
  return out;
}
