import { useEffect, useMemo, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { checkDistributor, distributorHandle, DistributorError, matchVendorSpelling, ORDERING_PATTERNS, type DistributorDetails, type DistributorForm } from "@zei-ops/core";
import { addDistributor, deleteDistributor, editDistributor, listDistributors, loadProductVendors, type DistributorEntry } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore } from "../zei.server";

/**
 * Distributors: the list of distributors the store buys from, with Add and
 * Edit, so a new distributor is set up in the app instead of under Content →
 * Metaobjects. A distributor's name is also the Vendor on its products
 * (Quick add sets it; the cost import finds products by it), so Add offers
 * the store's existing Vendor names. The handle is made once from the name
 * and never changes. Delete is offered only for a distributor nothing points
 * to yet (no invoices, costs or orders), to undo a mistake.
 */

const FIELDS = ["name", "orderMinimum", "orderingPattern", "orderIntervalDays", "daysToPay", "noPaybackTarget", "website", "notes"] as const;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const [distributors, vendors] = await Promise.all([listDistributors(graphql), loadProductVendors(graphql)]);
  return { distributors, vendors };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const graphql = adminGraphql(admin);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const handle = String(form.get("handle") ?? "");
  try {
    assertWritableStore(session.shop);
    if (intent === "delete") {
      await deleteDistributor(graphql, handle);
      return { ok: true as const, intent, message: "Distributor deleted." };
    }
    const typed = Object.fromEntries(FIELDS.map((k) => [k, String(form.get(k) ?? "")])) as unknown as DistributorForm;
    const [existing, vendors] = await Promise.all([listDistributors(graphql), loadProductVendors(graphql)]);
    // A name that matches a product Vendor but for case or spacing takes the Vendor's spelling.
    typed.name = matchVendorSpelling(typed.name, vendors);
    if (intent === "add") {
      const details = checkDistributor(typed, existing);
      await addDistributor(graphql, distributorHandle(details.name), details);
      return { ok: true as const, intent, message: `${details.name} added.` };
    }
    if (intent === "edit") {
      const details = checkDistributor(typed, existing, handle);
      // What the form was loaded with, so only the fields this person changed are written.
      const before = JSON.parse(String(form.get("before") ?? "null")) as DistributorDetails | null;
      if (!before?.name) throw new Error("Reload the page and try again.");
      await editDistributor(graphql, handle, details, before);
      return { ok: true as const, intent, message: `${details.name} saved.` };
    }
    throw new Error("Unknown action.");
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, intent, error: e instanceof DistributorError || e instanceof Error ? e.message : String(e) };
  }
};

const blank: DistributorForm = { name: "", orderMinimum: "", orderingPattern: "", orderIntervalDays: "", daysToPay: "", noPaybackTarget: "", website: "", notes: "" };
const toForm = (d: DistributorEntry): DistributorForm => ({
  name: d.name,
  orderMinimum: d.orderMinimum ?? "",
  orderingPattern: d.orderingPattern ?? "",
  orderIntervalDays: d.orderIntervalDays ? String(d.orderIntervalDays) : "",
  daysToPay: d.daysToPay === undefined ? "" : String(d.daysToPay),
  noPaybackTarget: d.noPaybackTarget ? "yes" : "",
  website: d.website ?? "",
  notes: d.notes ?? "",
});
const sameName = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();
const money = (amount?: string) => (amount ? `$${Number(amount).toFixed(2)}` : "");

const field = { display: "flex", flexDirection: "column", gap: 4, fontSize: 13 } as const;
const input = { fontSize: 15, padding: "6px 8px" } as const;
const cell = { padding: "6px 8px", borderBottom: "1px solid #e3e3e3", textAlign: "left", verticalAlign: "top" } as const;
const small = { fontSize: 12, color: "#616161" } as const;
const linkButton = { background: "none", border: "none", padding: 0, color: "#005bd3", cursor: "pointer", fontSize: 13 } as const;

export default function Distributors() {
  const { distributors, vendors } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  // null: no form open; "": adding; otherwise the handle being edited.
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<DistributorForm>(blank);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const busy = fetcher.state !== "idle";
  const result = fetcher.state === "idle" ? fetcher.data : undefined;
  useEffect(() => {
    if (result?.ok) {
      setEditing(null);
      setConfirmDelete(null);
    }
  }, [result]);

  const current = editing ? distributors.find((d) => d.handle === editing) : undefined;
  // Vendor names on products that aren't a distributor yet, for the Add picker.
  const freeVendors = useMemo(() => vendors.filter((v) => !distributors.some((d) => sameName(d.name, v))).sort((a, b) => a.localeCompare(b)), [vendors, distributors]);
  const typed = form.name.trim();
  const vendorKnown = !!typed && vendors.some((v) => sameName(v, typed));
  const renamed = !!current && !!typed && current.name !== typed;

  function open(d?: DistributorEntry) {
    setEditing(d ? d.handle : "");
    setForm(d ? toForm(d) : blank);
    setConfirmDelete(null);
  }
  function save() {
    const data = new FormData();
    data.set("intent", editing ? "edit" : "add");
    if (editing) data.set("handle", editing);
    for (const k of FIELDS) data.set(k, form[k]);
    if (current) {
      const { name, orderMinimum, orderingPattern, orderIntervalDays, daysToPay, noPaybackTarget, website, notes } = current;
      data.set("before", JSON.stringify({ name, orderMinimum, orderingPattern, orderIntervalDays, daysToPay, noPaybackTarget, website, notes }));
    }
    fetcher.submit(data, { method: "post" });
  }
  function remove(handle: string) {
    const data = new FormData();
    data.set("intent", "delete");
    data.set("handle", handle);
    fetcher.submit(data, { method: "post" });
  }
  const set = (k: keyof DistributorForm) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <s-page heading="Distributors">
      <s-button slot="primary-action" variant="primary" onClick={() => open()} disabled={editing === ""}>
        Add distributor
      </s-button>

      {result?.ok ? <s-banner tone="success">{result.message}</s-banner> : null}
      {result && !result.ok && result.intent === "delete" ? <s-banner tone="critical">{result.error}</s-banner> : null}

      {editing !== null ? (
        <s-section heading={editing ? `Edit ${current?.name ?? ""}` : "Add distributor"}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy && typed) save();
            }}
            style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 16 }}
          >
            <label style={field}>
              Name (same as the Vendor on its products)
              <input value={form.name} onChange={set("name")} list="zei-vendors" style={input} autoFocus maxLength={255} />
              <datalist id="zei-vendors">
                {freeVendors.map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </label>
            <label style={field}>
              Order minimum ($, optional)
              <input value={form.orderMinimum} onChange={set("orderMinimum")} inputMode="decimal" style={input} />
            </label>
            <label style={field}>
              Ordering pattern (optional)
              <select value={form.orderingPattern} onChange={set("orderingPattern")} style={input}>
                <option value="">Not set</option>
                {ORDERING_PATTERNS.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <label style={field}>
              Days between orders (optional)
              <input value={form.orderIntervalDays} onChange={set("orderIntervalDays")} inputMode="numeric" style={input} />
            </label>
            <label style={field}>
              Days to pay an invoice (0 if paid upfront or on delivery)
              <input value={form.daysToPay} onChange={set("daysToPay")} inputMode="numeric" style={input} />
            </label>
            <label style={{ ...field, flexDirection: "row", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={form.noPaybackTarget === "yes"}
                onChange={(e) => {
                  const on = e.target.checked;
                  setForm((f) => ({ ...f, noPaybackTarget: on ? "yes" : "" }));
                }}
              />
              No payback target (its orders fill gaps between larger ones)
            </label>
            <label style={field}>
              Website (optional)
              <input value={form.website} onChange={set("website")} style={input} />
            </label>
            <label style={{ ...field, gridColumn: "1 / -1" }}>
              Notes (rep, phone, terms; optional)
              <textarea value={form.notes} onChange={set("notes")} rows={3} style={input} />
            </label>
            <button type="submit" hidden />
          </form>
          {typed && !vendorKnown && !renamed ? (
            <s-banner tone="info">
              No product has "{typed}" as its Vendor yet. That's fine for a new distributor: products made with Quick add on its invoices get
              this Vendor. If its products already use a different spelling, pick that name from the list instead.
            </s-banner>
          ) : null}
          {renamed ? (
            <s-banner tone="warning">
              Renaming doesn't change the Vendor on products that say "{current!.name}", and Quick add and the cost import go by this name. Change
              those products' Vendor in Shopify too (bulk edit), or keep the old name. Past invoices keep their old label.
            </s-banner>
          ) : null}
          {result && !result.ok && result.intent !== "delete" ? <s-banner tone="critical">{result.error}</s-banner> : null}
          <div style={{ marginTop: 16, display: "flex", gap: 12 }}>
            <s-button variant="primary" onClick={save} disabled={busy || !typed}>
              {busy ? "Saving…" : editing ? "Save" : "Add distributor"}
            </s-button>
            <s-button onClick={() => setEditing(null)} disabled={busy}>
              Cancel
            </s-button>
          </div>
        </s-section>
      ) : null}

      <s-section heading={`${distributors.length} distributor${distributors.length === 1 ? "" : "s"}`}>
        {!distributors.length ? (
          <s-paragraph>No distributors yet. Press Add distributor; you'll pick it when you open an invoice.</s-paragraph>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr>
                <th style={cell}>Name</th>
                <th style={cell}>Ordering</th>
                <th style={cell}>Order minimum</th>
                <th style={cell}>Time to pay</th>
                <th style={cell}>Website</th>
                <th style={cell}>Notes</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {distributors.map((d) => (
                <tr key={d.handle}>
                  <td style={cell}>{d.name}</td>
                  <td style={cell}>
                    {[d.orderingPattern, d.orderIntervalDays ? `every ${d.orderIntervalDays} days` : ""].filter(Boolean).join(", ")}
                  </td>
                  <td style={cell}>{money(d.orderMinimum)}</td>
                  <td style={cell}>
                    {d.daysToPay === undefined ? "" : d.daysToPay ? `${d.daysToPay} days` : "None"}
                    {d.noPaybackTarget ? <div style={small}>No payback target</div> : null}
                  </td>
                  <td style={cell}>
                    {d.website && /^https?:\/\//i.test(d.website) ? (
                      <a href={d.website} target="_blank" rel="noreferrer noopener">
                        {d.website.replace(/^https?:\/\//i, "").replace(/\/$/, "")}
                      </a>
                    ) : null}
                  </td>
                  <td style={{ ...cell, whiteSpace: "pre-wrap", maxWidth: 280 }}>{d.notes}</td>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    {d.reserved ? (
                      <span style={small}>Opening stock (set by the app)</span>
                    ) : (
                      <span style={{ display: "inline-flex", gap: 12 }}>
                        <button type="button" style={linkButton} onClick={() => open(d)} disabled={busy}>
                          Edit
                        </button>
                        {!d.inUse ? (
                          confirmDelete === d.handle ? (
                            <>
                              <button type="button" style={{ ...linkButton, color: "#8e1f0b" }} onClick={() => remove(d.handle)} disabled={busy}>
                                Yes, delete
                              </button>
                              <button type="button" style={linkButton} onClick={() => setConfirmDelete(null)} disabled={busy}>
                                Keep
                              </button>
                            </>
                          ) : (
                            <button type="button" style={linkButton} onClick={() => setConfirmDelete(d.handle)} disabled={busy}>
                              Delete
                            </button>
                          )
                        ) : null}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p style={{ ...small, marginTop: 12 }}>
          Delete shows only for a distributor with no invoices, costs or orders yet. Once it has any, it stays so their history keeps its name.
        </p>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
