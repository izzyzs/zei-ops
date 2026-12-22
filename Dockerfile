# The hosted app (apps/shopify-admin) with the workspace packages it uses.
# Built from the repo root: `fly deploy --dockerfile Dockerfile` (see docs/hosting.md).
# The hosted database is Postgres, so the Prisma client and migrations come
# from apps/shopify-admin/prisma/postgres (local runs keep SQLite).

FROM node:22-alpine AS build
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/shopify-admin/package.json apps/shopify-admin/
COPY packages/core/package.json packages/core/
COPY packages/adapter-shopify/package.json packages/adapter-shopify/
COPY packages/ledger-postgres/package.json packages/ledger-postgres/
COPY packages/request-form/package.json packages/request-form/
COPY packages/invoice-reader/package.json packages/invoice-reader/
RUN npm ci --no-audit --no-fund
COPY apps/shopify-admin apps/shopify-admin
COPY packages packages
COPY tsconfig*.json ./
WORKDIR /app/apps/shopify-admin
RUN npx prisma generate --schema prisma/postgres/schema.prisma && npm run build
RUN npm prune --omit=dev --workspaces --include-workspace-root

FROM node:22-alpine
# openssl for Prisma; postgresql17-client for the nightly pg_dump (step 5b).
RUN apk add --no-cache openssl postgresql17-client
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json package.json
COPY --from=build /app/packages packages
COPY --from=build /app/apps/shopify-admin apps/shopify-admin
WORKDIR /app/apps/shopify-admin
EXPOSE 3000
# Migrations need a direct connection; the app may use a pooled one. Without
# DIRECT_DATABASE_URL, both use DATABASE_URL.
CMD ["sh", "-c", "export DIRECT_DATABASE_URL=${DIRECT_DATABASE_URL:-$DATABASE_URL} && npx prisma migrate deploy --schema prisma/postgres/schema.prisma && npm run start"]
