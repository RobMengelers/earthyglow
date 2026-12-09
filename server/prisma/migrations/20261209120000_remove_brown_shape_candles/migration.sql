-- Brown is no longer offered on the Natural Glow shape candles. Deactivated
-- rather than deleted, so earlier orders in brown keep their colour.
UPDATE "ProductColor" SET "active" = false, "updatedAt" = CURRENT_TIMESTAMP
WHERE "id" = 'brown' AND "productId" IN ('column', 'pillar', 'spiral', 'shell', 'arch', 'bubble');
