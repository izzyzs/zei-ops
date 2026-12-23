import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import QRCode from "qrcode";
import { SignInRefused } from "@zei-ops/request-form";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";
import { catalogFor, catalogRefreshRunning, formUrl, linkFor, refreshCatalog, staffFor } from "../requestForm.server";

/**
 * Request form setup (build step 4a), inside Admin: the QR code staff scan to
 * open the form on their phones, the staff list with each person's PIN, and
 * the catalog copy the form searches. Saved requests are not shown here; they
 * are under Content → Metaobjects → Customer request.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const link = await linkFor(session.shop).current();
  const url = link ? formUrl(link.secret) : null;
  const qr = url ? await QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M" }) : null;
  return {
    url,
    qr,
    linkMadeAt: link?.createdAt ?? null,
    staff: await staffFor(session.shop).all(),
    catalogSize: await catalogFor(session.shop).size(),
    refreshing: catalogRefreshRunning(session.shop),
  };
};

type Action =
  | { intent: "new-link" }
  | { intent: "add-staff"; name: string; pin: string }
  | { intent: "set-active"; staffId: string; active: boolean }
  | { intent: "set-pin"; staffId: string; pin: string }
  | { intent: "refresh-catalog" };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const body = (await request.json()) as Action;
  const shop = session.shop;
  try {
    switch (body.intent) {
      case "new-link":
        await linkFor(shop).renew();
        return { ok: true as const, message: "New QR code made. The old one no longer works, and phones must sign in again." };
      case "add-staff": {
        const s = await staffFor(shop).add(String(body.name ?? ""), String(body.pin ?? ""));
        return { ok: true as const, message: `${s.name} added.` };
      }
      case "set-active":
        await staffFor(shop).setActive(String(body.staffId), Boolean(body.active));
        return { ok: true as const, message: body.active ? "Switched on." : "Switched off. Their phones are signed out." };
      case "set-pin":
        await staffFor(shop).setPin(String(body.staffId), String(body.pin ?? ""));
        return { ok: true as const, message: "PIN changed. Their phones are signed out." };
      case "refresh-catalog": {
        // Held open until done, so the host doesn't stop the app mid-refresh. A large store takes several minutes.
        const r = await refreshCatalog(shop, adminGraphql(admin));
        return { ok: true as const, message: `Catalog refreshed: ${r.variants.toLocaleString()} variants${r.removed ? `, ${r.removed.toLocaleString()} gone products removed` : ""}.` };
      }
      default:
        return { ok: false as const, error: "Unknown action" };
    }
  } catch (e) {
    if (e instanceof Response) throw e;
    if (e instanceof SignInRefused) return { ok: false as const, error: e.message };
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
};

type ActionData = Awaited<ReturnType<typeof action>>;

const box = { border: "1px solid #ccc", borderRadius: 8, padding: 16, margin: "12px 0", background: "#fff" } as const;
const small = { fontSize: 12, color: "#616161" } as const;
const linkButton = { background: "none", border: "none", padding: 0, color: "#005bd3", cursor: "pointer", fontSize: 13 } as const;

export default function RequestFormSetup() {
  const { url, qr, linkMadeAt, staff, catalogSize, refreshing } = useLoaderData<typeof loader>();
  const act = useFetcher<ActionData>();
  const [name, setName] = useState("");
  const [pin, setPin] = useState("");
  const [pinFor, setPinFor] = useState<string | null>(null);
  const [newPin, setNewPin] = useState("");
  const send = (body: Action) => act.submit(body as never, { method: "post", encType: "application/json" });
  const busy = act.state !== "idle";

  useEffect(() => {
    if (act.state === "idle" && act.data?.ok) {
      setName("");
      setPin("");
      setPinFor(null);
      setNewPin("");
    }
  }, [act.state, act.data]);

  const print = () => {
    if (!qr || !url) return;
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(
      `<html><head><title>Request form</title></head><body style="font-family:sans-serif;text-align:center;padding:40px">` +
        `<h1>Customer requests</h1><p style="font-size:20px">Scan with your phone's camera</p>` +
        `<div style="width:320px;margin:24px auto">${qr}</div><p>Then pick your name and enter your PIN.</p></body></html>`,
    );
    w.document.close();
    w.focus();
    w.print();
  };

  return (
    <s-page heading="Request form">
      {act.data && (
        <s-banner tone={act.data.ok ? "success" : "critical"}>{act.data.ok ? act.data.message : act.data.error}</s-banner>
      )}

      <s-section heading="QR code">
        <div style={box}>
          {qr && url ? (
            <div style={{ display: "flex", gap: 24, alignItems: "center", flexWrap: "wrap" }}>
              <div style={{ width: 180 }} dangerouslySetInnerHTML={{ __html: qr }} />
              <div>
                <p>Post this in the back room. Staff scan it with their phone camera, pick their name and enter their PIN once; the phone then stays signed in for about four months.</p>
                <p style={small}>Made {linkMadeAt ? new Date(linkMadeAt).toLocaleString() : ""}. Keep the address private: <code style={{ wordBreak: "break-all" }}>{url}</code></p>
                <div style={{ display: "flex", gap: 12, marginTop: 8 }}>
                  <button type="button" onClick={print}>Print</button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm("Make a new QR code? The printed one stops working and every phone has to sign in again.")) send({ intent: "new-link" });
                    }}
                  >
                    Make a new QR code
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div>
              <p>No QR code yet. Make one, print it and post it where staff can scan it.</p>
              <button type="button" disabled={busy} onClick={() => send({ intent: "new-link" })}>Make QR code</button>
            </div>
          )}
        </div>
      </s-section>

      <s-section heading="Staff">
        <div style={box}>
          <p style={small}>Everyone who logs requests. A PIN is 4 to 8 digits. Switching someone off, or giving them a new PIN, signs their phones out.</p>
          <table style={{ width: "100%", borderCollapse: "collapse", margin: "8px 0" }}>
            <tbody>
              {staff.map((s) => (
                <tr key={s.staffId} style={{ borderTop: "1px solid #eee", color: s.active ? undefined : "#8a8a8a" }}>
                  <td style={{ padding: "6px 0" }}>{s.name}{s.active ? "" : " (off)"}</td>
                  <td style={{ textAlign: "right" }}>
                    {pinFor === s.staffId ? (
                      <span style={{ display: "inline-flex", gap: 6 }}>
                        <input inputMode="numeric" autoComplete="off" placeholder="New PIN" value={newPin} onChange={(e) => setNewPin(e.target.value.replace(/\D/g, "").slice(0, 8))} style={{ width: 90 }} />
                        <button type="button" disabled={busy || newPin.length < 4} onClick={() => send({ intent: "set-pin", staffId: s.staffId, pin: newPin })}>Save</button>
                        <button type="button" style={linkButton} onClick={() => setPinFor(null)}>Cancel</button>
                      </span>
                    ) : (
                      <span style={{ display: "inline-flex", gap: 16 }}>
                        {s.active && <button type="button" style={linkButton} onClick={() => setPinFor(s.staffId)}>New PIN</button>}
                        <button type="button" style={linkButton} disabled={busy} onClick={() => send({ intent: "set-active", staffId: s.staffId, active: !s.active })}>
                          {s.active ? "Switch off" : "Switch on"}
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
              {staff.length === 0 && (
                <tr>
                  <td style={small}>No one yet.</td>
                </tr>
              )}
            </tbody>
          </table>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send({ intent: "add-staff", name, pin });
            }}
            style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}
          >
            <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            <input inputMode="numeric" autoComplete="off" placeholder="PIN" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 8))} style={{ width: 90 }} />
            <button type="submit" disabled={busy || !name.trim() || pin.length < 4}>Add</button>
          </form>
        </div>
      </s-section>

      <s-section heading="Catalog copy">
        <div style={box}>
          <p>
            The form searches a copy of your products ({catalogSize.toLocaleString()} variants), kept current as products change and refreshed every night.
            {refreshing ? " A refresh is running now." : ""}
          </p>
          <button type="button" disabled={busy || refreshing} onClick={() => send({ intent: "refresh-catalog" })}>
            {act.state !== "idle" && act.json && (act.json as { intent?: string }).intent === "refresh-catalog" ? "Refreshing… (keep this page open)" : "Refresh now"}
          </button>
        </div>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
