-- CreateTable
CREATE TABLE "past_delivery" (
    "shop" TEXT NOT NULL,
    "distributor" TEXT NOT NULL,
    "invoice_key" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "invoice_number" TEXT NOT NULL,
    "invoice_date" TEXT NOT NULL,
    "units" INTEGER NOT NULL,
    "unit_cost" TEXT NOT NULL,
    "saved_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "past_delivery_pkey" PRIMARY KEY ("shop", "distributor", "invoice_key", "item_id")
);
