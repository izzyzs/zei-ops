import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs, MetaFunction } from "react-router";
import { data, useFetcher, useLoaderData, useRevalidator } from "react-router";
import type { CatalogMatch, FormAnswer } from "@zei-ops/request-form";
import { formHandler } from "../requestFormPage.server";
import { links } from "../requestForm.server";

/**
 * The staff request form (build step 4a): its own page on staff phones,
 * outside Admin, opened from the QR code. Sign in once per phone with a name
 * and PIN; then type or scan, or describe an item that isn't in the catalog,
 * and save. Add-only: nothing saved is ever shown back (Q3).
 */

export const meta: MetaFunction = () => [
  { title: "Customer request" },
  // The address carries the form's secret: keep it out of search engines and out of image requests' Referer.
  { name: "robots", content: "noindex, nofollow" },
  { name: "referrer", content: "no-referrer" },
  { name: "theme-color", content: "#1a1a1a" },
];

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const reply = await formHandler().view(params.secret ?? "", request.headers.get("cookie"));
  return data(reply.body, { status: reply.status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
};

export const headers: HeadersFunction = ({ loaderHeaders, actionHeaders }) => {
  const h = new Headers(loaderHeaders);
  actionHeaders.forEach((v, k) => h.append(k, v));
  return h;
};

/** Largest body accepted: one shrunk photo (5 MB at most) plus the fields. */
const MAX_BODY = 6 * 1024 * 1024;

export const action = async ({ request, params }: ActionFunctionArgs) => {
  // Refuse before reading the body: an unknown address, or a body too big to be one photo.
  const length = Number(request.headers.get("content-length") ?? NaN);
  if (!Number.isFinite(length)) return data({ kind: "error", error: "Not saved: try again." }, { status: 411 });
  if (length > MAX_BODY) return data({ kind: "error", error: "The photo is too big. Take it again." }, { status: 413 });
  if (!(await links().find(params.secret ?? ""))) return data({ kind: "error", error: "This QR code no longer works." }, { status: 404 });
  const reply = await formHandler().act(params.secret ?? "", request.headers.get("cookie"), await request.formData());
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (reply.setCookie) headers.append("Set-Cookie", reply.setCookie);
  return data(reply.body, { status: reply.status, headers });
};

/* ---------- styles: plain CSS, phone first ---------- */

const css = `
.rf{font-family:Inter,-apple-system,system-ui,sans-serif;max-width:520px;margin:0 auto;padding:16px 16px 120px;color:#1a1a1a;font-size:17px}
.rf h1{font-size:22px;margin:4px 0 12px}
.rf input,.rf select,.rf button{font:inherit}
.rf .in{width:100%;box-sizing:border-box;padding:12px;border:1px solid #bbb;border-radius:10px;background:#fff}
.rf .row{display:flex;gap:8px;align-items:center}
.rf .btn{padding:12px 16px;border-radius:10px;border:1px solid #1a1a1a;background:#fff;color:#1a1a1a;white-space:nowrap}
.rf .primary{background:#1a1a1a;color:#fff;width:100%;padding:16px;font-weight:600;border:none}
.rf .primary:disabled{background:#8a8a8a}
.rf .link{background:none;border:none;color:#005bd3;padding:0;text-decoration:underline}
.rf .muted{color:#616161;font-size:14px}
.rf .card{border:1px solid #ddd;border-radius:12px;padding:12px;margin:10px 0;background:#fff}
.rf .match{display:flex;gap:10px;align-items:center;width:100%;text-align:left;background:#fff;border:1px solid #ddd;border-radius:12px;padding:8px;margin:6px 0}
.rf .match img,.rf .ph{width:48px;height:48px;object-fit:cover;border-radius:8px;background:#eee;flex:none}
.rf .chosen{border:2px solid #1a1a1a}
.rf .msg{padding:12px;border-radius:10px;margin:10px 0}
.rf .ok{background:#e3f1df;color:#0c5132}
.rf .bad{background:#fbeae5;color:#8e1f0b}
.rf .warn{background:#fff5d6;color:#5e4200}
.rf label{display:block;margin:14px 0 6px;font-weight:600}
.rf .qty{display:flex;align-items:center;gap:12px}
.rf .qty button{width:48px;height:48px;border-radius:24px;border:1px solid #1a1a1a;background:#fff;font-size:22px}
.rf .qty input{width:70px;text-align:center}
.rf .bar{position:fixed;left:0;right:0;bottom:0;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:#f6f6f6;border-top:1px solid #ddd}
.rf .bar>div{max-width:520px;margin:0 auto}
.rf .scan{position:fixed;inset:0;background:#000;z-index:10;display:flex;flex-direction:column}
.rf .scan video{flex:1;width:100%;object-fit:cover}
.rf .scan .frame{position:absolute;left:10%;right:10%;top:35%;height:22%;border:3px solid #fff;border-radius:12px}
.rf .scan button{margin:16px}
.rf .names button{display:block;width:100%;margin:8px 0;text-align:left}
`;

/* ---------- helpers that run on the phone ---------- */

const newId = () => {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return `${day}-${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
};

/** Shrinks a photo to at most 1600 px on its longest side, as JPEG, before it is sent. */
async function shrinkPhoto(file: File): Promise<File> {
  const max = 1600;
  const bitmap = await createImageBitmap(file).catch(() => null);
  let width: number, height: number, draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
  if (bitmap) {
    width = bitmap.width;
    height = bitmap.height;
    draw = (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h);
  } else {
    const url = URL.createObjectURL(file);
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("That photo couldn't be opened."));
      i.src = url;
    });
    width = img.naturalWidth;
    height = img.naturalHeight;
    draw = (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h);
    URL.revokeObjectURL(url);
  }
  const scale = Math.min(1, max / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  draw(canvas.getContext("2d")!, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.8));
  if (!blob) throw new Error("That photo couldn't be shrunk.");
  return new File([blob], "request.jpg", { type: "image/jpeg" });
}

type Detector = { detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]> };

/** A code the request can keep as its barcode: the same rule the server checks. */
const BARCODE = /^[A-Za-z0-9-]{1,64}$/;

/** Camera barcode scanning of retail barcodes: the phone's own detector where there is one, otherwise ZXing (iPhones). */
function Scanner({ onCode, onClose }: { onCode: (code: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | null = null;
    let stopZxing: (() => void) | null = null;
    const done = (code: string) => {
      if (stopped) return;
      stopped = true;
      if (navigator.vibrate) navigator.vibrate(60);
      onCode(code.trim());
    };
    (async () => {
      try {
        const Native = (globalThis as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
        if (Native) {
          stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
          if (stopped) return;
          video.current!.srcObject = stream;
          await video.current!.play();
          const detector = new Native({ formats: ["ean_13", "ean_8", "upc_a", "upc_e", "code_128", "itf"] });
          const tick = async () => {
            if (stopped) return;
            try {
              const found = await detector.detect(video.current!);
              if (found[0]?.rawValue) return done(found[0].rawValue);
            } catch {
              // a frame that couldn't be read; try the next one
            }
            setTimeout(tick, 150);
          };
          tick();
        } else {
          const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([import("@zxing/browser"), import("@zxing/library")]);
          if (stopped) return;
          const hints = new Map([[DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.UPC_A, BarcodeFormat.UPC_E, BarcodeFormat.CODE_128, BarcodeFormat.ITF]]]);
          const reader = new BrowserMultiFormatReader(hints);
          const controls = await reader.decodeFromConstraints({ video: { facingMode: "environment" }, audio: false }, video.current!, (result) => {
            if (result) done(result.getText());
          });
          stopZxing = () => controls.stop();
          if (stopped) controls.stop();
        }
      } catch (e) {
        setError(e instanceof Error && e.name === "NotAllowedError" ? "Camera blocked. Allow the camera for this page in the phone's settings, or type the barcode." : "The camera didn't start. Type the barcode instead.");
      }
    })();
    return () => {
      stopped = true;
      stream?.getTracks().forEach((t) => t.stop());
      stopZxing?.();
    };
  }, [onCode]);

  return (
    <div className="scan">
      <video ref={video} playsInline muted />
      <div className="frame" />
      {error && <div className="msg bad" style={{ margin: 16 }}>{error}</div>}
      <button type="button" className="btn" onClick={onClose}>Cancel</button>
    </div>
  );
}

/* ---------- the page ---------- */

export default function RequestForm() {
  const view = useLoaderData<typeof loader>();
  return (
    <div className="rf">
      <style dangerouslySetInnerHTML={{ __html: css }} />
      {view.view === "gone" && (
        <>
          <h1>This QR code no longer works</h1>
          <p>Ask the manager for the new one.</p>
        </>
      )}
      {view.view === "signin" && <SignIn staff={view.staff} />}
      {view.view === "form" && <Form name={view.name} />}
    </div>
  );
}

function SignIn({ staff }: { staff: { staffId: string; name: string }[] }) {
  const f = useFetcher<FormAnswer>();
  const [who, setWho] = useState<{ staffId: string; name: string } | null>(null);
  const [pin, setPin] = useState("");
  const error = f.data?.kind === "error" ? f.data.error : null;
  useEffect(() => {
    if (f.state === "idle" && f.data?.kind === "error") setPin("");
  }, [f.state, f.data]);

  if (!who) {
    return (
      <>
        <h1>Customer requests</h1>
        <p>Who are you?</p>
        {staff.length === 0 && <p className="muted">No names yet. Ask the manager to add you on the app's Request form page.</p>}
        <div className="names">
          {staff.map((s) => (
            <button key={s.staffId} type="button" className="btn" onClick={() => setWho(s)}>{s.name}</button>
          ))}
        </div>
      </>
    );
  }
  return (
    <f.Form method="post">
      <h1>Hi {who.name}</h1>
      <input type="hidden" name="intent" value="signin" />
      <input type="hidden" name="staffId" value={who.staffId} />
      <label htmlFor="pin">Your PIN</label>
      <input id="pin" className="in" name="pin" type="password" inputMode="numeric" autoComplete="off" autoFocus value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 8))} />
      {error && <div className="msg bad">{error}</div>}
      <p className="muted">You stay signed in on this phone for about four months.</p>
      <button className="btn primary" disabled={pin.length < 4 || f.state !== "idle"}>Sign in</button>
      <p><button type="button" className="link" onClick={() => setWho(null)}>Not {who.name}?</button></p>
    </f.Form>
  );
}

function Form({ name }: { name: string }) {
  const search = useFetcher<FormAnswer>();
  const saver = useFetcher<FormAnswer>();
  const out = useFetcher<FormAnswer>();
  const revalidator = useRevalidator();

  const [id, setId] = useState(newId);
  const [q, setQ] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState<string | null>(null);
  const [chosen, setChosen] = useState<CatalogMatch | null>(null);
  const [notInCatalog, setNotInCatalog] = useState(false);
  const [photo, setPhoto] = useState<File | null>(null);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [freeText, setFreeText] = useState("");
  const [link, setLink] = useState("");
  const [qty, setQty] = useState("1");
  const [contact, setContact] = useState("");
  const [note, setNote] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const lastSearch = useRef<string>("");
  /** The scanned code whose search is on its way; its answer, and only its answer, may pick a product. */
  const awaitingScan = useRef<string | null>(null);
  const searchWasBusy = useRef(false);

  const matches = search.data?.kind === "matches" ? search.data.matches : null;

  const reset = () => {
    setId(newId());
    setQ("");
    setScanned(null);
    setDropBarcode(false);
    setChosen(null);
    setNotInCatalog(false);
    setPhoto(null);
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    setPhotoUrl(null);
    setFreeText("");
    setLink("");
    setQty("1");
    setContact("");
  };

  // Typed search, a moment after typing stops.
  useEffect(() => {
    const text = q.trim();
    if (chosen || text.length < 2 || text === lastSearch.current) return;
    const t = setTimeout(() => {
      lastSearch.current = text;
      search.submit({ intent: "search", q: text }, { method: "post" });
    }, 250);
    return () => clearTimeout(t);
  }, [q, chosen]); // eslint-disable-line react-hooks/exhaustive-deps

  // After a scan: one match is picked; none switches to "not in our catalog" with the barcode kept.
  // Only the answer to the scan's own search counts, never results left from earlier typing.
  useEffect(() => {
    if (search.state !== "idle") {
      searchWasBusy.current = true;
      return;
    }
    if (!searchWasBusy.current) return;
    searchWasBusy.current = false;
    const code = awaitingScan.current;
    awaitingScan.current = null;
    if (!code || code !== scanned || search.data?.kind !== "matches") return;
    if (search.data.matches.length === 1) setChosen(search.data.matches[0]!);
    else if (search.data.matches.length === 0) setNotInCatalog(true);
  }, [search.state, search.data, scanned]);

  // A phone signed out elsewhere (name switched off, new QR code): show the sign-in screen.
  useEffect(() => {
    for (const d of [search.data, saver.data]) if (d?.kind === "error" && d.signIn) revalidator.revalidate();
  }, [search.data, saver.data]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (saver.state !== "idle" || !saver.data) return;
    if (saver.data.kind === "saved") {
      setNote({ tone: "ok", text: "Saved. Thank you!" });
      reset();
      window.scrollTo({ top: 0 });
    } else if (saver.data.kind === "error") {
      setNote({ tone: "bad", text: saver.data.error });
    }
  }, [saver.state, saver.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const onCode = (code: string) => {
    setScanning(false);
    setScanned(code);
    setDropBarcode(false);
    setQ(code);
    setChosen(null);
    lastSearch.current = code;
    awaitingScan.current = code;
    search.submit({ intent: "search", q: code, scan: "1" }, { method: "post" });
  };

  const pickPhoto = async (file: File | undefined) => {
    if (!file) return;
    setPhotoBusy(true);
    try {
      const small = await shrinkPhoto(file);
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      setPhoto(small);
      setPhotoUrl(URL.createObjectURL(small));
    } catch (e) {
      setNote({ tone: "bad", text: e instanceof Error ? e.message : "That photo couldn't be used." });
    } finally {
      setPhotoBusy(false);
    }
  };

  const [dropBarcode, setDropBarcode] = useState(false);
  const barcode = notInCatalog && scanned && !chosen && !dropBarcode && BARCODE.test(scanned) ? scanned : "";
  const hasItem = Boolean(chosen) || (notInCatalog && Boolean(photo || link.trim() || freeText.trim() || barcode));
  const unconfirmed = notInCatalog && !chosen && !photo && !link.trim() && !barcode && Boolean(freeText.trim());

  const save = () => {
    setNote(null);
    const f = new FormData();
    f.append("intent", "save");
    f.append("id", id);
    f.append("quantity", qty);
    if (contact.trim()) f.append("customerContact", contact);
    if (chosen) f.append("itemId", chosen.itemId);
    else {
      if (barcode) f.append("barcode", barcode);
      if (freeText.trim()) f.append("freeText", freeText);
      if (link.trim()) f.append("link", link);
      if (photo) f.append("photo", photo, photo.name);
    }
    saver.submit(f, { method: "post", encType: "multipart/form-data" });
  };

  const saving = saver.state !== "idle";

  return (
    <>
      {scanning && <Scanner onCode={onCode} onClose={() => setScanning(false)} />}
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Customer request</h1>
        <span className="muted">
          {name} · <button type="button" className="link" onClick={() => out.submit({ intent: "signout" }, { method: "post" })}>Not you?</button>
        </span>
      </div>

      {note && <div className={`msg ${note.tone}`}>{note.text}</div>}

      {!chosen && (
        <>
          <div className="row">
            <input
              className="in"
              placeholder="Name, brand or barcode"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setScanned(null);
                setNote(null);
              }}
              enterKeyHint="search"
              autoCapitalize="off"
              autoCorrect="off"
            />
            <button type="button" className="btn" onClick={() => setScanning(true)}>Scan</button>
          </div>
          {search.state !== "idle" && <p className="muted">Searching…</p>}
          {matches && !notInCatalog && (
            <div>
              {matches.map((m) => (
                <button key={m.itemId} type="button" className="match" onClick={() => setChosen(m)}>
                  {m.imageUrl ? <img src={m.imageUrl} alt="" referrerPolicy="no-referrer" /> : <span className="ph" />}
                  <span>
                    <div>{m.title}{m.variantTitle ? ` · ${m.variantTitle}` : ""}</div>
                    <div className="muted">{[m.vendor, m.barcode].filter(Boolean).join(" · ")}</div>
                  </span>
                </button>
              ))}
              {matches.length === 0 && <p className="muted">No product matches{scanned ? " that barcode" : ""}.</p>}
            </div>
          )}
          {!notInCatalog && (
            <p>
              <button type="button" className="link" onClick={() => setNotInCatalog(true)}>Not in our catalog</button>
            </p>
          )}
        </>
      )}

      {chosen && (
        <div className="match chosen">
          {chosen.imageUrl ? <img src={chosen.imageUrl} alt="" referrerPolicy="no-referrer" /> : <span className="ph" />}
          <span style={{ flex: 1 }}>
            <div>{chosen.title}{chosen.variantTitle ? ` · ${chosen.variantTitle}` : ""}</div>
            <div className="muted">{[chosen.vendor, chosen.barcode].filter(Boolean).join(" · ")}</div>
          </span>
          <button type="button" className="link" onClick={() => setChosen(null)}>Change</button>
        </div>
      )}

      {notInCatalog && !chosen && (
        <div className="card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <strong>Not in our catalog</strong>
            <button type="button" className="link" onClick={() => setNotInCatalog(false)}>Back to search</button>
          </div>
          {barcode && (
            <p className="muted">
              Barcode {barcode} is kept with the request. <button type="button" className="link" onClick={() => setDropBarcode(true)}>Remove</button>
            </p>
          )}
          <label htmlFor="photo">Photo or screenshot</label>
          {photoUrl && <img src={photoUrl} alt="" style={{ maxWidth: "100%", maxHeight: 220, borderRadius: 10, display: "block", marginBottom: 8 }} />}
          <input id="photo" type="file" accept="image/*" onChange={(e) => pickPhoto(e.target.files?.[0])} disabled={photoBusy} />
          {photo && <button type="button" className="link" onClick={() => { setPhoto(null); setPhotoUrl(null); }}>Remove photo</button>}
          <label htmlFor="desc">What is it?</label>
          <input id="desc" className="in" placeholder="Brand, product, size, shade" value={freeText} maxLength={200} onChange={(e) => setFreeText(e.target.value)} />
          <label htmlFor="link">Link (optional)</label>
          <input id="link" className="in" type="url" inputMode="url" placeholder="Paste the product's page" value={link} onChange={(e) => setLink(e.target.value)} autoCapitalize="off" />
          {unconfirmed && <div className="msg warn">With only a description, this is kept for information and doesn't count for ordering. Add a photo or link if you can.</div>}
        </div>
      )}

      {hasItem && (
        <>
          <label htmlFor="qty">How many</label>
          <div className="qty">
            <button type="button" onClick={() => setQty(String(Math.max(1, (parseInt(qty, 10) || 1) - 1)))}>−</button>
            <input id="qty" className="in" inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value.replace(/\D/g, "").slice(0, 3))} />
            <button type="button" onClick={() => setQty(String(Math.min(999, (parseInt(qty, 10) || 0) + 1)))}>+</button>
          </div>
          <label htmlFor="contact">Customer's name or phone (optional)</label>
          <input id="contact" className="in" value={contact} maxLength={200} onChange={(e) => setContact(e.target.value)} autoComplete="off" />
          <p className="muted">Not shown again after saving.</p>
          <div className="bar">
            <div>
              <button type="button" className="btn primary" disabled={saving || photoBusy || !(parseInt(qty, 10) >= 1)} onClick={save}>
                {saving ? "Saving…" : "Save request"}
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
