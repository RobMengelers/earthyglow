-- An order can carry several coupon codes. The redemptions allow more than
-- one row per order (still one per code), and the order keeps the list of
-- codes instead of a single code and type.
DROP INDEX "CouponRedemption_orderId_key";
CREATE INDEX "CouponRedemption_orderId_idx" ON "CouponRedemption"("orderId");

ALTER TABLE "Order" ADD COLUMN "couponCodes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
UPDATE "Order" SET "couponCodes" = ARRAY["couponCode"] WHERE "couponCode" IS NOT NULL;
ALTER TABLE "Order" DROP COLUMN "couponCode";
ALTER TABLE "Order" DROP COLUMN "couponType";
