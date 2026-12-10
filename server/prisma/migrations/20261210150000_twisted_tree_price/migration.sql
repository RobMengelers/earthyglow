-- The Twisted Tree Candle now costs €6.95.
UPDATE "Product" SET "priceCents" = 695, "updatedAt" = CURRENT_TIMESTAMP
WHERE "id" = 'twisted-tree-candle';
