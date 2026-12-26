import { useRef, useState } from "react";
import type { HeadersFunction, LoaderFunctionArgs, ShouldRevalidateFunctionArgs } from "react-router";
import { useLoaderData, useNavigate, useNavigation, useSearchParams } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import type { BuyItem } from "../buildOrder";
import { loadBuildOrder, type SaveOrder } from "../buildOrder.server";
import { OrderBuilder } from "../components/OrderBuilder";
import { askOrders, orderSaver } from "../orderApi";
import { authenticate } from "../shopify.server";
import { adminGraphql } from "../zei.server";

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

/** The page keeps its own working state, so putting a just-saved order in the address must not read the whole list again. */
export const shouldRevalidate = ({ currentUrl, nextUrl, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) =>
  currentUrl.pathname === nextUrl.pathname && !currentUrl.searchParams.get("plan") && nextUrl.searchParams.get("plan") ? false : defaultShouldRevalidate;

const newSaver = () => orderSaver(async (order: SaveOrder) => (await askOrders<{ saved: { handle: string; version: string } }>({ intent: "save", order })).saved);

export default function BuildOrderPage() {
  const data = useLoaderData<typeof loader>();
  const [saved, setSaved] = useState<{ handle: string; version: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saver = useRef<ReturnType<typeof newSaver> | null>(null);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const loading = useNavigation().state !== "idle";
  const shopify = useAppBridge();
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

  async function save(order: SaveOrder) {
    setSaving(true);
    setError(null);
    try {
      const done = await (saver.current ??= newSaver())(order);
      setSaved(done);
      // Reloading the page then opens the saved draft, not a new order.
      if (params.get("plan") !== done.handle)
        setParams(
          (p) => {
            p.delete("distributor");
            p.set("plan", done.handle);
            return p;
          },
          { replace: true },
        );
    } catch (e) {
      setError(`Not saved. ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <s-page heading={`Order from ${view.distributor.name}`}>
      <s-section>
        <s-button variant="tertiary" onClick={() => navigate("/app/orders")}>
          All orders
        </s-button>
        <OrderBuilder
          view={view}
          busy={loading || saving}
          saved={saved}
          error={error}
          onSave={(order) => void save(order)}
          onWindow={(days) =>
            setParams((p) => {
              p.set("days", String(days));
              return p;
            })
          }
          onOpenOrder={(handle) => navigate(`/app/purchase-order?plan=${encodeURIComponent(handle)}`)}
          lookUp={async (ask) => (await askOrders<{ items: BuyItem[] }>({ intent: "look-up", ...ask, distributor: view.distributor.handle, recentDays: view.recentDays })).items}
          pick={async () => {
            const picked = await shopify.resourcePicker({ type: "variant", multiple: false });
            const id = (picked?.[0] as { id?: string } | undefined)?.id;
            return id ? id.split("/").pop()! : null;
          }}
        />
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
