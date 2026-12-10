-- Shop stock: how many of a product customers can still order (null = unlimited).
ALTER TABLE "Product" ADD COLUMN "shopStock" INTEGER;

ALTER TABLE "Order" ADD COLUMN "shopStockHeld" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN "shopStockReleasedAt" TIMESTAMP(3);
