// Coupon logic lives in one place so the checkout, the validation endpoint and
// the tests all agree on what a code does and when it stops working.
//
// A coupon is a row, not a branch in the code: `free_shipping` takes the
// shipping to zero, `percent` takes a percentage off the subtotal and
// `fixed_amount` takes a fixed amount off. Adding the Christmas percentage
// code or a one-time offer is a matter of inserting a row.

export type CouponType = 'free_shipping' | 'percent' | 'fixed_amount'

// The shape of a coupon row. Kept structural so a Prisma result can be passed
// straight in.
import { MESSAGES, type Locale } from './i18n.js'

export type Coupon = {
  id: string
  code: string
  description: string | null
  type: CouponType
  percentOff: number | null
  amountOffCents: number | null
  maxUses: number | null
  usedCount: number
  startsAt: Date | null
  expiresAt: Date | null
  active: boolean
}

export type ShippingZone = {
  rateCents: number
  freeThresholdCents: number
}

export type CouponDiscount = {
  code: string
  type: CouponType
  discountCents: number
}

export type CouponPrices = {
  discountCents: number
  shippingCents: number
  totalCents: number
  discounts: CouponDiscount[]
}

export const COUPON_CODE_MAX_LENGTH = 40

// How many codes one order can carry.
export const MAX_COUPONS_PER_ORDER = 5

// Codes are stored uppercase, so "glowfam" and "GLOWFAM" are the same code.
export function normalizeCouponCode(code: string): string {
  return code.trim().toUpperCase()
}

// Why a code cannot be used right now, in words the customer can read.
// `null` means the code is good to go.
export function couponProblem(
  coupon: Coupon,
  now: Date = new Date(),
  locale: Locale = 'en',
): string | null {
  const t = MESSAGES[locale]
  if (!coupon.active) return t.couponInactive
  if (coupon.startsAt && coupon.startsAt > now) {
    return t.couponNotYet
  }
  if (coupon.expiresAt && coupon.expiresAt <= now) {
    return t.couponExpired
  }
  if (coupon.maxUses !== null && coupon.usedCount >= coupon.maxUses) {
    return t.couponUsed
  }
  return null
}

// What the codes do to the totals. The total is always
// subtotal - discount + shipping.
//
// Codes stack: percentages come off first, each one from what is left after
// the previous one (so 10% + 10% is 19%, and the products can never cost less
// than nothing), then fixed amounts come off what remains. Any free-shipping
// code takes the shipping to zero. `discounts` says what each code took off,
// in the order the codes were given.
export function priceWithCoupons(
  coupons: Coupon[],
  input: { subtotalCents: number; zone: ShippingZone },
): CouponPrices {
  const { subtotalCents, zone } = input
  const discounts = couponDiscounts(coupons, subtotalCents)
  const discountCents = discounts.reduce((sum, entry) => sum + entry.discountCents, 0)

  // The free-shipping threshold is judged on what the customer pays for the
  // products, so a percentage code that drops the order below the threshold
  // still costs shipping.
  const shippingBaseCents = Math.max(0, subtotalCents - discountCents)
  const freeByCoupon = coupons.some((coupon) => coupon.type === 'free_shipping')
  const shippingCents =
    freeByCoupon || shippingBaseCents >= zone.freeThresholdCents ? 0 : zone.rateCents

  return {
    discountCents,
    shippingCents,
    totalCents: subtotalCents - discountCents + shippingCents,
    discounts,
  }
}

// What each code takes off the subtotal, in the order the codes were given.
// Free-shipping codes take nothing off the subtotal and are listed with 0.
export function couponDiscounts(
  coupons: Coupon[],
  subtotalCents: number,
): CouponDiscount[] {
  const amounts = new Map<Coupon, number>()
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
    type: coupon.type,
    discountCents: amounts.get(coupon) ?? 0,
  }))
}

// A short description of what the code does, shown to the customer.
export function couponSummary(coupon: Coupon): string {
  if (coupon.type === 'free_shipping') return 'Free shipping'
  if (coupon.type === 'percent') return `${coupon.percentOff ?? 0}% off`
  const cents = Math.max(coupon.amountOffCents ?? 0, 0)
  return `€${(cents / 100).toFixed(2)} off`
}
