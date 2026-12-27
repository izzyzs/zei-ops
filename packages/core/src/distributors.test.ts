import { describe, expect, it } from "vitest";
import { checkDistributor, matchVendorSpelling, type DistributorForm } from "./distributors";
import { distributorHandle } from "./handles";

const blank: DistributorForm = { name: "", orderMinimum: "", orderingPattern: "", orderIntervalDays: "", daysToPay: "", noPaybackTarget: "", website: "", notes: "" };
const existing = [
  { handle: "acme-wholesale", name: "Acme Wholesale" },
  { handle: "northside-distributors", name: "Northside Distributors" },
];

describe("Distributors page rules", () => {
  it("cleans a full form", () => {
    expect(
      checkDistributor(
        { name: "  Harbor Beauty Supply ", orderMinimum: "$1,250.5", orderingPattern: "every 2 weeks", orderIntervalDays: "14", daysToPay: "30", noPaybackTarget: "yes", website: "harbor.example.com", notes: " Rep: Sam\n" },
        existing,
      ),
    ).toEqual({ name: "Harbor Beauty Supply", orderMinimum: "1250.50", orderingPattern: "every 2 weeks", orderIntervalDays: 14, daysToPay: 30, noPaybackTarget: true, website: "https://harbor.example.com/", notes: "Rep: Sam" });
  });

  it("keeps 0 days to pay apart from not said, and refuses anything else", () => {
    expect(checkDistributor({ ...blank, name: "Harbor", daysToPay: "0" }, existing)).toEqual({ name: "Harbor", daysToPay: 0 });
    for (const daysToPay of ["-1", "30 days", "1.5", "366"]) expect(() => checkDistributor({ ...blank, name: "Harbor", daysToPay }, existing)).toThrow(/Days to pay/);
  });

  it("needs only a name", () => {
    expect(checkDistributor({ ...blank, name: "Harbor" }, existing)).toEqual({ name: "Harbor" });
  });

  it("refuses an empty or symbol-only name", () => {
    expect(() => checkDistributor(blank, existing)).toThrow(/name/);
    expect(() => checkDistributor({ ...blank, name: "!!!" }, existing)).toThrow(/letter or digit/);
  });

  it("refuses a name another distributor has, ignoring case and spacing", () => {
    expect(() => checkDistributor({ ...blank, name: "acme  WHOLESALE" }, existing)).toThrow(/already exists/);
  });

  it("refuses a new name whose handle is taken", () => {
    expect(() => checkDistributor({ ...blank, name: "Acme-Wholesale!" }, existing)).toThrow(/already exists/);
  });

  it("lets an edit keep its own name, and refuses another's", () => {
    expect(checkDistributor({ ...blank, name: "ACME Wholesale" }, existing, "acme-wholesale").name).toBe("ACME Wholesale");
    expect(() => checkDistributor({ ...blank, name: "Northside Distributors" }, existing, "acme-wholesale")).toThrow(/already exists/);
  });

  it("refuses the reserved opening-stock distributor", () => {
    expect(() => checkDistributor({ ...blank, name: "Unknown opening stock" }, existing)).toThrow(/reserved/);
  });

  it("checks the order minimum, pattern, interval and website", () => {
    expect(() => checkDistributor({ ...blank, name: "H", orderMinimum: "abc" }, existing)).toThrow(/amount/);
    expect(() => checkDistributor({ ...blank, name: "H", orderMinimum: "-5" }, existing)).toThrow(/negative/);
    expect(() => checkDistributor({ ...blank, name: "H", orderingPattern: "daily" }, existing)).toThrow(/pattern/);
    expect(() => checkDistributor({ ...blank, name: "H", orderIntervalDays: "0" }, existing)).toThrow(/whole number/);
    expect(() => checkDistributor({ ...blank, name: "H", orderIntervalDays: "2.5" }, existing)).toThrow(/whole number/);
    expect(() => checkDistributor({ ...blank, name: "H", website: "not a site" }, existing)).toThrow(/web address/);
  });

  it("refuses a rename to an unusable, reserved or look-alike name", () => {
    expect(() => checkDistributor({ ...blank, name: "!!!" }, existing, "acme-wholesale")).toThrow(/letter or digit/);
    expect(() => checkDistributor({ ...blank, name: "Unknown opening stock" }, existing, "acme-wholesale")).toThrow(/reserved/);
    expect(() => checkDistributor({ ...blank, name: "Northside-Distributors!" }, existing, "acme-wholesale")).toThrow(/already exists/);
  });

  it("keeps inner spacing, and snaps a name to the store's Vendor spelling", () => {
    expect(checkDistributor({ ...blank, name: " Acme  Supply " }, existing).name).toBe("Acme  Supply");
    expect(matchVendorSpelling("acme wholesale", ["ACME  Wholesale", "Other"])).toBe("ACME  Wholesale");
    expect(matchVendorSpelling("ACME  Wholesale", ["acme wholesale", "ACME  Wholesale"])).toBe("ACME  Wholesale");
    expect(matchVendorSpelling(" New One ", ["Other"])).toBe("New One");
  });

  it("makes the handle from the name", () => {
    expect(distributorHandle("Joy Import & Wholesale")).toBe("joy-import-and-wholesale");
  });
});
