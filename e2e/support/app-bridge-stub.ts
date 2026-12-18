/**
 * Stands in for App Bridge (cdn.shopify.com/shopifycloud/app-bridge.js),
 * which only works inside Shopify Admin's iframe and sends the page to Admin
 * otherwise. It does the three things the app relies on:
 *
 * 1. Every same-origin fetch carries a fresh session token in the
 *    Authorization header (the app's loaders and actions check it).
 * 2. Clicking an in-app link navigates inside the app (the
 *    `shopify:navigate` event the app's AppProvider listens for).
 * 3. `shopify.resourcePicker` returns whatever the test queued with
 *    `queuePick`, instead of Shopify's product picker, which lives in Admin.
 *
 * Toasts and other calls are recorded on window.__e2e for assertions.
 */
export const APP_BRIDGE_URL = "https://cdn.shopify.com/shopifycloud/app-bridge.js";

export function appBridgeStub(config: { apiKey: string; shop: string }): string {
  return `
(() => {
  const e2e = (window.__e2e = window.__e2e || { toasts: [], picks: [], calls: [] });
  const idToken = () => window.__e2eIdToken();
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
    if (url.origin === location.origin) {
      const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
      if (!headers.has("Authorization")) headers.set("Authorization", "Bearer " + (await idToken()));
      init = { ...init, headers };
    }
    return realFetch(input, init);
  };
  document.addEventListener(
    "click",
    (ev) => {
      if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
      const el = ev.composedPath().find((n) => n instanceof Element && ["A", "S-LINK", "S-BUTTON", "S-CLICKABLE"].includes(n.tagName) && n.getAttribute("href"));
      if (!el || el.getAttribute("target") === "_blank") return;
      const href = el.getAttribute("href");
      const url = new URL(href, location.href);
      if (url.origin !== location.origin) return;
      ev.preventDefault();
      el.dispatchEvent(new CustomEvent("shopify:navigate", { bubbles: true, composed: true }));
    },
    true,
  );
  window.shopify = {
    config: { apiKey: ${JSON.stringify(config.apiKey)}, shop: ${JSON.stringify(config.shop)}, locale: "en" },
    origin: location.origin,
    idToken,
    toast: { show: (message, opts) => { e2e.toasts.push(String(message)); e2e.calls.push(["toast", message, opts]); return "t" + e2e.toasts.length; }, hide() {} },
    loading: () => {},
    resourcePicker: async (opts) => { e2e.calls.push(["resourcePicker", opts]); return e2e.picks.shift() ?? undefined; },
    modal: { show: async () => {}, hide: async () => {}, toggle: async () => {} },
    saveBar: { show: async () => {}, hide: async () => {}, toggle: async () => {}, leaveConfirmation: async () => {} },
    environment: { embedded: true, mobile: false, pos: false },
    user: async () => ({}),
  };
})();
`;
}
