import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { runSetup, type SetupReport } from "@zei-ops/adapter-shopify";
import { authenticate } from "../shopify.server";
import { adminGraphql, assertWritableStore } from "../zei.server";

/**
 * Home. Also where store setup runs: the app's metaobject definitions are
 * checked on every visit (a dry run, no writes), and when a new build has
 * added or dropped fields, "Update store setup" brings the store up to date.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  let setup: SetupReport | null = null;
  let setupError: string | null = null;
  try {
    setup = await runSetup(adminGraphql(admin), { dryRun: true });
  } catch (e) {
    if (e instanceof Response) throw e;
    setupError = e instanceof Error ? e.message : String(e);
  }
  return { shop: session.shop, setup, setupError };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  try {
    assertWritableStore(session.shop);
    const report = await runSetup(adminGraphql(admin));
    return { ok: true as const, report };
  } catch (e) {
    if (e instanceof Response) throw e;
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
};

const label = (item: string) => item.replace(/^metaobject:/, "").replace(/^variant:/, "variant field ");

export default function Index() {
  const { shop, setup, setupError } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const pending = setup ? [...setup.created, ...setup.updated] : [];
  const done = fetcher.data?.ok ? fetcher.data.report : null;

  return (
    <s-page heading="zei-ops">
      <s-section heading="Installed">
        <s-paragraph>
          The app is connected to {shop}. Use Import invoice to load distributor
          costs and Receive stock to open an invoice from a delivery.
        </s-paragraph>
      </s-section>
      <s-section heading="Store setup">
        {setupError ? (
          <s-banner tone="critical">Couldn't check store setup: {setupError}</s-banner>
        ) : done ? (
          <s-banner tone="success">
            Store setup is up to date.
            {done.created.length ? ` Created: ${done.created.map(label).join(", ")}.` : ""}
            {done.updated.length ? ` Updated: ${done.updated.map(label).join(", ")}.` : ""}
          </s-banner>
        ) : pending.length ? (
          <s-stack gap="base">
            <s-banner tone="warning">
              This store's setup is out of date, so saving can fail. Needs updating:{" "}
              {pending.map(label).join(", ")}.
            </s-banner>
            <s-button variant="primary" loading={busy} onClick={() => fetcher.submit({}, { method: "post" })}>
              Update store setup
            </s-button>
          </s-stack>
        ) : (
          <s-paragraph>Store setup is up to date.</s-paragraph>
        )}
        {fetcher.data && !fetcher.data.ok ? (
          <s-banner tone="critical">Setup failed: {fetcher.data.error}</s-banner>
        ) : null}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
