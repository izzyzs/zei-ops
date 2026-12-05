# apps/shopify-admin

The embedded Shopify Admin app (React Router template). It holds screens only; domain logic lives in `packages/core` and Shopify calls in `packages/adapter-shopify`.

## Run it against a development store

Needs Node 22.12+ and the Shopify CLI (`npm i -g @shopify/cli`), on a machine that can reach Shopify.

```sh
npm install                      # from the repo root
cd apps/shopify-admin
npx shopify app config link      # pick or create the app in the Dev Dashboard; writes a local, git-ignored shopify.app.<name>.toml
npx shopify app dev              # pick the development store; opens the app inside its Admin
```

`client_id` in `shopify.app.toml` stays empty in git. Each deployment links its own app.
