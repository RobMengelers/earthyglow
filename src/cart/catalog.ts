import type { CartItem } from './CartContext'

export const API_URL = import.meta.env?.VITE_API_URL ?? ''

export type CatalogProductPrice = {
  id: string
  name: string
  priceCents: number
  // How many customers can still order; null or missing is unlimited.
  shopStock?: number | null
  variants?: { id: string; label: string; priceCents: number }[]
  colors?: { id: string; label: string }[]
}

export function reconcileCatalogItems(items: CartItem[], catalog: CatalogProductPrice[]): CartItem[] {
  const byId = new Map(catalog.map((product) => [product.id, product]))
  let changed = false
  const next = items.map((item) => {
    const product = byId.get(item.productId)
    if (!product) return item
    const variant = product.variants?.find((option) => option.id === item.variantId)
    // Never replace a variant price with the base price. Unavailable options
    // are rejected by checkout; an older API may not expose variants yet.
    const priceCents = item.variantId ? variant?.priceCents ?? item.priceCents : product.priceCents
    const variantLabel = variant?.label ?? item.variantLabel
    const color = product.colors?.find((option) => option.id === item.colorId)
    const colorLabel = color?.label ?? item.colorLabel
    if (
      priceCents === item.priceCents &&
      product.name === item.name &&
      variantLabel === item.variantLabel &&
      colorLabel === item.colorLabel
    ) {
      return item
    }
    changed = true
    return { ...item, name: product.name, priceCents, variantLabel, colorLabel }
  })
  return changed ? next : items
}

// The shop stock per product id, for products that have one.
export type ShopStock = Record<string, number>

export function shopStockFrom(catalog: CatalogProductPrice[]): ShopStock {
  const stock: ShopStock = {}
  for (const product of catalog) {
    if (typeof product.shopStock === 'number') stock[product.id] = product.shopStock
  }
  return stock
}

// Keeps the cart within the shop stock. A product's stock counts over all its
// lines (sizes and colours), so the first lines keep what they can and later
// ones are lowered or dropped.
export function capToStock(items: CartItem[], stock: ShopStock): CartItem[] {
  const left = { ...stock }
  let changed = false
  const next: CartItem[] = []
  for (const item of items) {
    const available = left[item.productId]
    if (available === undefined) {
      next.push(item)
      continue
    }
    const quantity = Math.min(item.quantity, available)
    left[item.productId] = available - quantity
    if (quantity !== item.quantity) changed = true
    if (quantity > 0) next.push(quantity === item.quantity ? item : { ...item, quantity })
  }
  return changed ? next : items
}

// Authoritative prices from the API (backed by the Product table in Postgres).
// The cart reconciles its line-item prices against this so displayed totals
// always match what the server will actually charge.
export async function fetchCatalog(): Promise<CatalogProductPrice[]> {
  try {
    const response = await fetch(`${API_URL}/api/catalog`)
    if (!response.ok) return []
    const data = (await response.json()) as { products?: CatalogProductPrice[] }
    return Array.isArray(data.products) ? data.products : []
  } catch {
    return []
  }
}
