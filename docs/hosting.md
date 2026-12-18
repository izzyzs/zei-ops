# Hosting a zei-ops deployment

One Fly.io app runs `apps/shopify-admin` and stops when idle. One Postgres database (Fly Managed Postgres) holds Shopify sessions and the cost ledger. Local development keeps SQLite.

## What is in this repo

- `Dockerfile` (repo root): builds the app with the workspace packages. It generates the Prisma client from `apps/shopify-admin/prisma/postgres/schema.prisma` and runs `prisma migrate deploy` on start, so a deploy brings the database up to date.
- `fly.example.toml`: the shape of a deployment's Fly config. Each deployment keeps its own copy in its private repo.
- `apps/shopify-admin/prisma/postgres/`: the Postgres copy of the Prisma schema (generated from `prisma/schema.prisma` by `npm run prisma:postgres -w @zei-ops/shopify-admin`) and its own migrations. CI checks that the copy is current, that the Postgres migrations match the models, and runs the ledger's SQL tests on Postgres through Prisma (`tests/ledger-on-postgres.test.ts`).

## What a deployment repo holds

- Its `fly.toml` (app name, region, non-secret env).
- A deploy workflow: check out this repo at a chosen ref and run `flyctl deploy --remote-only --config <its fly.toml> --dockerfile Dockerfile`, with a Fly deploy token as a secret.
- A schedule workflow that calls the job routes with the job secret: `POST /jobs/pull` hourly and `POST /jobs/nightly` once a night after the store closes, each with `Authorization: Bearer <ZEI_OPS_JOB_SECRET>` and the body `{"shop": "<store>.myshopify.com"}`. A call wakes the stopped app.

## Secrets (set with `fly secrets set`, never in git)

| Secret | What |
| --- | --- |
| `DATABASE_URL` | Set by `fly mpg attach`. If it is a pooled (PgBouncer) address, add `?pgbouncer=true` |
| `DIRECT_DATABASE_URL` | The database's direct address, for migrations on start. Defaults to `DATABASE_URL` |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` | The hosted app's Shopify client ID and secret |
| `ZEI_OPS_JOB_SECRET` | Shared with the schedule workflow; the job routes refuse every call without it |

## One Shopify app per hosted deployment

`shopify app dev` points its app's URLs at the developer's tunnel while it runs, so the hosted app is a separate Shopify app (its own `shopify.app.<name>.toml`, with `application_url` and redirect URLs on the Fly address), pushed with `shopify app deploy --config <name>` and installed on the store it serves. The local development app stays as it is.

## Postgres plan

Small deployments start on the Development plan (daily backups, no point-in-time restore). A live store's deployment uses a plan with point-in-time restore. Backups outside the host are in "Backups and go-live checks" in `architecture.md`.
