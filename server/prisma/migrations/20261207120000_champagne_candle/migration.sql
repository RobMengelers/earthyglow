-- Champagne Candle (winter 2026). Insert-only: keep any price or availability
-- already managed through the admin portal.
INSERT INTO "Product" ("id", "name", "priceCents", "active", "updatedAt") VALUES
  ('champagne-candle', 'Champagne Candle', 995, true, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;
