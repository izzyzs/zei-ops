-- The request form's tables (build step 4a): its link (QR code), the staff
-- list and the catalog search copy. The same statements as
-- packages/request-form/src/schema.ts; Postgres and SQLite both accept them.
CREATE TABLE request_form_link (
    shop TEXT NOT NULL PRIMARY KEY,
    secret TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

CREATE UNIQUE INDEX request_form_link_secret ON request_form_link (secret);

CREATE TABLE request_staff (
    shop TEXT NOT NULL,
    staff_id TEXT NOT NULL,
    name TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    active INTEGER NOT NULL,
    failed_tries INTEGER NOT NULL,
    locked_until TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (shop, staff_id)
  );

CREATE TABLE catalog_item (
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
  );

CREATE INDEX catalog_item_product ON catalog_item (shop, product_id);
CREATE INDEX catalog_item_barcode ON catalog_item (shop, barcode);
CREATE INDEX catalog_item_sku ON catalog_item (shop, sku);
