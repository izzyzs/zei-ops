/**
 * The request form's tables in the app's database: the form's link (QR
 * code), the staff list, and the search copy of the catalog. Plain SQL that
 * Postgres and SQLite both accept, like the ledger's. Every table carries the
 * shop. The app's Prisma migration creates the same tables; keep them in step.
 */
export const REQUEST_FORM_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS request_form_link (
    shop TEXT NOT NULL PRIMARY KEY,
    secret TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS request_form_link_secret ON request_form_link (secret)`,
  `CREATE TABLE IF NOT EXISTS request_staff (
    shop TEXT NOT NULL,
    staff_id TEXT NOT NULL,
    name TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    active INTEGER NOT NULL,
    failed_tries INTEGER NOT NULL,
    locked_until TEXT,
    sign_in_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    PRIMARY KEY (shop, staff_id)
  )`,
  `CREATE TABLE IF NOT EXISTS catalog_item (
    shop TEXT NOT NULL,
    item_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    title TEXT NOT NULL,
    variant_title TEXT,
    vendor TEXT,
    barcode TEXT,
    sku TEXT,
    image_url TEXT,
    search_text TEXT NOT NULL,
    refreshed_at TEXT NOT NULL,
    PRIMARY KEY (shop, item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS catalog_item_product ON catalog_item (shop, product_id)`,
  `CREATE INDEX IF NOT EXISTS catalog_item_barcode ON catalog_item (shop, barcode)`,
  `CREATE INDEX IF NOT EXISTS catalog_item_sku ON catalog_item (shop, sku)`,
];
