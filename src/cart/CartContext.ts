import { createContext } from 'react'
import type { Product } from '../data/products'

export { formatPrice } from '../lib/price'

export type CartItem = {
  id: string
  productId: string
  name: string
  priceCents: number
  image: string
  collectionTitle: string
  quantity: number
  variantId?: string
  variantLabel?: string
  // The second option dimension (a colour). It sits next to the variant and
  // never changes the price, but it is part of what gets made and shipped.
  colorId?: string
  colorLabel?: string
}

export type CartTotals = {
  subtotalCents: number
  shippingCents: number
  // Money the coupons take off the subtotal. A free-shipping coupon leaves
  // this at 0 and takes the shipping to 0 instead.
  discountCents: number
  // What each applied code takes off, in the order the codes were applied.
  couponDiscounts: CouponDiscount[]
  totalCents: number
  shippingRemainingCents: number
  hasFreeShipping: boolean
}

// What a coupon code does. The storefront mirrors the API here; the server
// always recomputes the totals itself.
export type CouponType = 'free_shipping' | 'percent' | 'fixed_amount'

export type CouponDiscount = { code: string; discountCents: number }

// How many codes one order can carry. Mirrors the API.
export const MAX_COUPONS = 5

// A coupon the customer entered and the API confirmed.
export type AppliedCoupon = {
  code: string
  type: CouponType
  percentOff?: number | null
  amountOffCents?: number | null
  summary: string
  description?: string | null
}

export type CartContextValue = CartTotals & {
  items: CartItem[]
  itemCount: number
  isDrawerOpen: boolean
  openDrawer: () => void
  closeDrawer: () => void
  addItem: (product: Product, collectionTitle: string, quantity?: number, variant?: { id: string; label: string; priceCents?: number }, color?: { id: string; label: string }) => void
  removeItem: (id: string) => void
  updateQuantity: (id: string, quantity: number) => void
  clearCart: () => void
  // The shop stock of a product (null when unlimited or not loaded yet), and
  // how many more of it fit in the cart next to what is already there.
  shopStock: (productId: string) => number | null
  stockLeft: (productId: string) => number | null
  coupons: AppliedCoupon[]
  couponError: string | null
  couponPending: boolean
  applyCoupon: (code: string) => Promise<boolean>
  removeCoupon: (code: string) => void
  clearCoupons: () => void
}

export type ShippingZone = {
  id: string
  label: string
  rateCents: number
  freeThresholdCents: number
}

const SHIPPING_ZONES: Record<'netherlands' | 'international', ShippingZone> =
  {
    netherlands: {
      id: 'netherlands',
      label: 'Netherlands',
      rateCents: 699,
      freeThresholdCents: 2500,
    },
    international: {
      id: 'international',
      label: 'International',
      rateCents: 1295,
      freeThresholdCents: 5000,
    },
  }

export const DEFAULT_ZONE: ShippingZone = SHIPPING_ZONES.netherlands

export function shippingZoneForCountry(countryCode: string): ShippingZone {
  return countryCode.toUpperCase() === 'NL'
    ? SHIPPING_ZONES.netherlands
    : SHIPPING_ZONES.international
}

// What each code takes off the subtotal. Mirrors the server, which is the one
// that decides what the customer actually pays: percentages come off first,
// each from what is left, then fixed amounts, never more than the subtotal.
export function couponDiscounts(
  coupons: AppliedCoupon[],
  subtotalCents: number,
): CouponDiscount[] {
  const amounts = new Map<AppliedCoupon, number>()
  let remaining = subtotalCents
  for (const coupon of coupons) {
    if (coupon.type !== 'percent') continue
    const percent = Math.min(Math.max(coupon.percentOff ?? 0, 0), 100)
    const off = Math.min(remaining, Math.round((remaining * percent) / 100))
    amounts.set(coupon, off)
    remaining -= off
  }
  for (const coupon of coupons) {
    if (coupon.type !== 'fixed_amount') continue
    const off = Math.min(remaining, Math.max(coupon.amountOffCents ?? 0, 0))
    amounts.set(coupon, off)
    remaining -= off
  }
  return coupons.map((coupon) => ({
    code: coupon.code,
    discountCents: amounts.get(coupon) ?? 0,
  }))
}

export function calcTotals(
  items: CartItem[],
  zone: ShippingZone = DEFAULT_ZONE,
  coupons: AppliedCoupon[] = [],
): CartTotals {
  const subtotalCents = items.reduce(
    (sum, item) => sum + item.priceCents * item.quantity,
    0,
  )
  const discounts = couponDiscounts(coupons, subtotalCents)
  const discountCents = discounts.reduce((sum, entry) => sum + entry.discountCents, 0)
  // The free-shipping threshold is judged on what the customer pays for the
  // products, so a percentage code that drops the order below the threshold
  // still costs shipping.
  const shippingBaseCents = Math.max(0, subtotalCents - discountCents)
  const hasFreeShipping = shippingBaseCents >= zone.freeThresholdCents
  const freeShippingByCoupon = coupons.some((coupon) => coupon.type === 'free_shipping')
  const shippingCents =
    subtotalCents === 0 || hasFreeShipping || freeShippingByCoupon
      ? 0
      : zone.rateCents

  return {
    subtotalCents,
    shippingCents,
    discountCents,
    couponDiscounts: discounts,
    totalCents: subtotalCents - discountCents + shippingCents,
    shippingRemainingCents: Math.max(
      zone.freeThresholdCents - shippingBaseCents,
      0,
    ),
    hasFreeShipping,
  }
}

export const CartContext = createContext<CartContextValue | null>(null)
