#!/bin/sh
# Starts the hosted app: waits long enough for a sleeping database, brings the
# database up to date, then serves.
#
# Small managed Postgres plans pause when idle and take 15 to 25 seconds to
# wake, but Prisma gives up on a connection after 5 seconds by default. A
# setting already in the address is kept.
set -e

with_setting() { # url name value
  case "$1" in
    *[?\&]"$2"=*) printf '%s' "$1" ;;
    *\?*) printf '%s&%s=%s' "$1" "$2" "$3" ;;
    *) printf '%s?%s=%s' "$1" "$2" "$3" ;;
  esac
}
patient() {
  with_setting "$(with_setting "$1" connect_timeout 40)" pool_timeout 45
}

if [ -z "$DATABASE_URL" ]; then
  echo "DATABASE_URL is not set" >&2
  exit 1
fi
# Migrations and the nightly dump need a direct connection; the app may use a
# pooled one. Without DIRECT_DATABASE_URL, both use DATABASE_URL.
DIRECT_DATABASE_URL=$(patient "${DIRECT_DATABASE_URL:-$DATABASE_URL}")
DATABASE_URL=$(patient "$DATABASE_URL")
export DATABASE_URL DIRECT_DATABASE_URL

npx prisma migrate deploy --schema prisma/postgres/schema.prisma
exec npm run start
