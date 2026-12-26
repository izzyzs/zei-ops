-- CreateTable
CREATE TABLE "InvoiceRead" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "distributor" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "result" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoiceRead_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InvoiceRead_shop_createdAt_idx" ON "InvoiceRead"("shop", "createdAt");
