import { test as base, expect, type Page } from "@playwright/test";
import { gql } from "./admin-api";
import { APP_BRIDGE_URL, appBridgeStub } from "./app-bridge-stub";
import { env } from "./env";
import { embeddedUrl, sessionToken } from "./session-token";

export type AppPage = Page & {
  /** Opens an app path the way Shopify Admin would load it. */
  openApp(path: string): Promise<void>;
  /** The next `shopify.resourcePicker` call returns this variant's product. */
  queuePick(variantGid: string): Promise<void>;
};

export const test = base.extend<{ app: AppPage }>({
  app: async ({ page }, use) => {
    await page.exposeFunction("__e2eIdToken", () => sessionToken());
    await page.route(APP_BRIDGE_URL, (route) =>
      route.fulfill({ contentType: "text/javascript", body: appBridgeStub({ apiKey: env.apiKey(), shop: env.shop() }) }),
    );
    // A page error should fail the test, not hide in the console.
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const app = page as AppPage;
    app.openApp = async (path) => {
      await page.goto(embeddedUrl(path));
    };
    app.queuePick = async (variantGid) => {
      await page.evaluate((gid) => {
        const w = window as any;
        w.__e2e.picks.push([{ id: "picked-product", variants: [{ id: gid }] }]);
      }, variantGid);
    };
    await use(app);
    expect(errors, "uncaught errors in the page").toEqual([]);
  },
});

export { expect, gql };

/** A Polaris button or link by its text (s-button renders either, in its shadow DOM). */
export function control(page: Page, name: string | RegExp) {
  return page.getByRole("button", { name, exact: typeof name === "string" }).or(page.getByRole("link", { name, exact: typeof name === "string" })).first();
}
