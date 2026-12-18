-- CreateTable
CREATE TABLE "request_form_link" (
    "shop" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "created_at" TEXT NOT NULL,

    CONSTRAINT "request_form_link_pkey" PRIMARY KEY ("shop")
);

-- CreateTable
CREATE TABLE "request_staff" (
    "shop" TEXT NOT NULL,
    "staff_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "pin_hash" TEXT NOT NULL,
    "active" INTEGER NOT NULL,
    "failed_tries" INTEGER NOT NULL,
    "locked_until" TEXT,
    "created_at" TEXT NOT NULL,

    CONSTRAINT "request_staff_pkey" PRIMARY KEY ("shop","staff_id")
);

-- CreateTable
CREATE TABLE "catalog_item" (
    "shop" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "variant_title" TEXT,
    "vendor" TEXT,
    "barcode" TEXT,
    "sku" TEXT,
    "image_url" TEXT,
    "search_text" TEXT NOT NULL,
    "refreshed_at" TEXT NOT NULL,

    CONSTRAINT "catalog_item_pkey" PRIMARY KEY ("shop","item_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "request_form_link_secret" ON "request_form_link"("secret");

-- CreateIndex
CREATE INDEX "catalog_item_product" ON "catalog_item"("shop", "product_id");

-- CreateIndex
CREATE INDEX "catalog_item_barcode" ON "catalog_item"("shop", "barcode");

-- CreateIndex
CREATE INDEX "catalog_item_sku" ON "catalog_item"("shop", "sku");

