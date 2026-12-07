-- Product inventory: finished products per version, taken off when an order is sent.
CREATE TABLE "ProductStock" (
    "productId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL DEFAULT '',
    "colorId" TEXT NOT NULL DEFAULT '',
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductStock_pkey" PRIMARY KEY ("productId","variantId","colorId")
);

ALTER TABLE "Order" ADD COLUMN "stockDeductedAt" TIMESTAMP(3),
ADD COLUMN "stockDeductions" JSONB NOT NULL DEFAULT '[]';
