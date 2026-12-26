import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs, ShouldRevalidateFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate, useNavigation, useSearchParams } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import type { BuyItem } from "../buildOrder";
import { loadBuildOrder, saveDraft, type SaveOrder } from "../buildOrder.server";
import { OrderBuilder } from "../components/OrderBuilder";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore } from "../zei.server";

/** Build order for one distributor: a new order (?distributor=) or a saved draft (?plan=). */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const q = new URL(request.url).searchParams;
  try {
    const view = await loadBuildOrder(session.shop, adminGraphql(admin), { distributor: q.get("distributor") ?? "", plan: q.get("plan") ?? "", recentDays: Number(q.get("days") ?? 0) });
    return { ok: true as const, view };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const order = (await request.json()) as SaveOrder;
  try {
    assertWritableStore(session.shop);
    return { ok: true as const, saved: await saveDraft(adminGraphql(admin), order) };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
};

/**
 * The page keeps its own working state, so a save must not read the whole
 * list again, and neither must putting the saved order in the address.
 */
export const shouldRevalidate = ({ formMethod, currentUrl, nextUrl, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) => {
  if (formMethod && formMethod.toUpperCase() !== "GET") return false;
  if (currentUrl.pathname === nextUrl.pathname && !currentUrl.searchParams.get("plan") && nextUrl.searchParams.get("plan")) return false;
  return defaultShouldRevalidate;
};

export default function BuildOrderPage() {
  const data = useLoaderData<typeof loader>();
  const save = useFetcher<{ ok: boolean; error?: string; saved?: { handle: string; version: string } }>();
  const navigate = useNavigate();
  const [, setParams] = useSearchParams();
  const loading = useNavigation().state !== "idle";
  const shopify = useAppBridge();
  const savedHandle = save.data?.saved?.handle;
  useEffect(() => {
    // Reloading the page then opens the saved draft, not a new order.
    if (savedHandle)
      setParams(
        (p) => {
          p.delete("distributor");
          p.set("plan", savedHandle);
          return p;
        },
        { replace: true },
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedHandle]);
  if (!data.ok) {
    return (
      <s-page heading="Build order">
        <s-section>
          <s-banner tone="critical">{data.error}</s-banner>
          <s-button onClick={() => navigate("/app/orders")}>All orders</s-button>
        </s-section>
      </s-page>
    );
  }
  const { view } = data;

  async function lookUp(ask: { code?: string; itemId?: string }): Promise<BuyItem[]> {
    // App Bridge adds the sign-in token to requests to the app.
    const res = await fetch("/app/order-lookup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...ask, distributor: view.distributor.handle, recentDays: view.recentDays }) });
    const body = (await res.json()) as { ok: boolean; error?: string; items?: BuyItem[] };
    if (!body.ok) throw new Error(body.error ?? "Couldn't look that up. Try again.");
    return body.items ?? [];
  }

  return (
    <s-page heading={`Order from ${view.distributor.name}`}>
      <s-section>
        <s-button variant="tertiary" onClick={() => navigate("/app/orders")}>
          All orders
        </s-button>
        <OrderBuilder
          view={view}
          busy={loading || save.state !== "idle"}
          saved={save.data?.saved ?? null}
          error={save.state === "idle" && save.data && !save.data.ok ? (save.data.error ?? "Not saved. Try again.") : null}
          onSave={(order) => save.submit(order as never, { method: "post", encType: "application/json" })}
          onWindow={(days) =>
            setParams((p) => {
              p.set("days", String(days));
              return p;
            })
          }
          onOpenOrder={(handle) => navigate(`/app/purchase-order?plan=${encodeURIComponent(handle)}`)}
          lookUp={lookUp}
          pick={async () => {
            const picked = await shopify.resourcePicker({ type: "product", multiple: false, filter: { variants: false } });
            const v = (picked?.[0] as { variants?: { id?: string }[] } | undefined)?.variants?.[0];
            return v?.id ? String(v.id).split("/").pop()! : null;
          }}
        />
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
