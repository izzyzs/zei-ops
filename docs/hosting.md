# Hosting a zei-ops deployment

One Fly.io app runs `apps/shopify-admin` and stops when idle. One Postgres database (Fly Managed Postgres) holds Shopify sessions, the cost ledger, and the request form's staff list and catalog search copy. Local development keeps SQLite.

## What is in this repo

- `Dockerfile` (repo root): builds the app with the workspace packages. It generates the Prisma client from `apps/shopify-admin/prisma/postgres/schema.prisma` and runs `prisma migrate deploy` on start, so a deploy brings the database up to date. On start, `apps/shopify-admin/scripts/hosted-start.sh` also adds longer connection timeouts to the database addresses, because a small managed Postgres plan pauses when idle and takes 15 to 25 seconds to wake.
- `fly.example.toml`: the shape of a deployment's Fly config. Each deployment keeps its own copy in its private repo.
- `apps/shopify-admin/prisma/postgres/`: the Postgres copy of the Prisma schema (generated from `prisma/schema.prisma` by `npm run prisma:postgres -w @zei-ops/shopify-admin`) and its own migrations. CI checks that the copy is current, that the Postgres migrations match the models, and runs the ledger's SQL tests on Postgres through Prisma (`tests/ledger-on-postgres.test.ts`).

## What a deployment repo holds

- Its `fly.toml` (app name, region, non-secret env).
- A deploy workflow: check out this repo at a chosen ref and run `flyctl deploy --remote-only --config <its fly.toml> --dockerfile Dockerfile`, with a Fly deploy token as a secret.
- Its reader config (`extract.yaml`, the format in `services/invoice-extract/invoice_extract/config.py`, plus any notes files it names). The deploy workflow copies them into `apps/shopify-admin/deployment/` (git-ignored here) before building, and the deployment sets `ZEI_OPS_EXTRACT_CONFIG=deployment/extract.yaml`. For local runs, set it to the file's path. Unset: AI reading is off and the Import invoice page offers entry by hand.
- A backups workflow, nightly after the check: `POST /jobs/backup` (the app runs `pg_dump` in custom format and uploads it to the bucket as `db/<date>/<time>.dump`, returning its key, size and SHA-256), then `POST /jobs/export` (every app metaobject as JSON plus a manifest with counts and the last nightly check), committed to a private git repo.
- A schedule workflow that calls the job routes with the job secret: `POST /jobs/pull` hourly, `POST /jobs/nightly` once a night after the store closes, `POST /jobs/catalog` once a night (the request form's catalog refresh, which can take many minutes) and `POST /jobs/sales` once a night after it (the year of sales Build order uses), each with `Authorization: Bearer <ZEI_OPS_JOB_SECRET>` and the body `{"shop": "<store>.myshopify.com"}`. `POST /jobs/sales-file` is only for a test store: it loads past sales from a file (see Build order in `architecture.md`). `POST /jobs/import` loads past invoices in bulk, by hand when needed (see Invoice import in `architecture.md`). A call wakes the stopped app. A job that takes longer than 15 seconds starts its answer with spaces and keeps sending them until it is done, so the host neither closes the quiet connection nor stops the machine; if it then fails, the answer ends with the error and is broken off, so `curl` exits with an error. Call the routes with `--retry-all-errors`, since plain `--retry` doesn't retry a broken-off answer, except `/jobs/nightly`: a second check would report no mismatch over the ones the first had found and booked.

## Secrets (set with `fly secrets set`, never in git)

| Secret | What |
| --- | --- |
| `DATABASE_URL` | Set by `fly mpg attach`. If it is a pooled (PgBouncer) address, add `?pgbouncer=true` |
| `DIRECT_DATABASE_URL` | The database's direct (not pooled) address, for migrations on start and the nightly dump. Defaults to `DATABASE_URL`; set it whenever `DATABASE_URL` is pooled |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` | The hosted app's Shopify client ID and secret |
| `ANTHROPIC_API_KEY` | For AI invoice reading. Set a monthly spend limit on its workspace in the Claude Console |
| `ZEI_OPS_JOB_SECRET` | Shared with the schedule workflow; the job routes refuse every call without it |
| `ZEI_OPS_HEALTHCHECK_URL` | Dead-man's-switch ping URL (Healthchecks.io style). The nightly check reports success, or `/fail` with a summary. Unset: no report |
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` (and optional `BACKUP_S3_REGION`, default `auto`) | The S3-compatible bucket for database dumps, with a write key. Give the bucket a lifecycle rule that deletes old dumps |

## One Shopify app per hosted deployment

`shopify app dev` points its app's URLs at the developer's tunnel while it runs, so the hosted app is a separate Shopify app (its own `shopify.app.<name>.toml`, with `application_url` and redirect URLs on the Fly address), pushed with `shopify app deploy --config <name>` and installed on the store it serves. The local development app stays as it is.

The go-live opening step (`/app/opening`) uses bulk mutations, which Shopify only allows once they are turned on for the app in the Dev Dashboard. Turn them on for every app that will run it, including the development app used for the full-size rehearsal.

## Postgres plan

Small deployments start on the Development plan (daily backups, no point-in-time restore). A live store's deployment uses a plan with point-in-time restore. Backups outside the host are in "Backups and go-live checks" in `architecture.md`.

## Restoring

- **Database:** download a dump from the bucket and restore it into a new, empty database with `pg_restore --no-owner --dbname <new database url> <file>.dump`. Point a copy of the app at it, or compare its ledger tables with the live ones, before switching anything over. A restore never overwrites the live database in place. The dumps are made with pg_dump 17; restoring into an older server reports one harmless error (`unrecognized configuration parameter "transaction_timeout"`) and carries on.
- **Restore test:** each dump has a `.json` beside it in the bucket with the fingerprint of the snapshot it holds (every table's row count and a hash of its rows, taken in the same transaction as the dump). `npx vite-node scripts/restore-check.ts -- <file.dump> <file.json> <empty database url>` (from `apps/shopify-admin`, with the Prisma client generated from `prisma/postgres`) restores the dump into that empty database and exits 1 if any table differs. The deployment repo can run it on a schedule against the newest dump.
- **Shopify records:** each night's JSON holds every entry's handle and fields as Shopify stores them. To undo a faulty write, take the entries from the night before it, compare, and write back only the changed entries by handle (metaobject writes are upserts by handle).
