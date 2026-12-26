-- CreateTable
CREATE TABLE "item_sales" (
    "shop" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "daily" TEXT NOT NULL,
    "refreshed_at" TEXT NOT NULL,

    CONSTRAINT "item_sales_pkey" PRIMARY KEY ("shop", "item_id")
);

-- CreateTable
CREATE TABLE "sales_refresh" (
    "shop" TEXT NOT NULL,
    "finished_at" TEXT NOT NULL,
    "through_day" TEXT NOT NULL,
    "first_day" TEXT,
    "orders" INTEGER NOT NULL,

    CONSTRAINT "sales_refresh_pkey" PRIMARY KEY ("shop")
);
