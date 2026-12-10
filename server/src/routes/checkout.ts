import type { FastifyInstance } from 'fastify'
import { PaymentLineType } from '@mollie/api-client'
import { z } from 'zod'
import {
  COUPON_CODE_MAX_LENGTH,
  MAX_COUPONS_PER_ORDER,
  couponProblem,
  normalizeCouponCode,
  priceWithCoupons,
  type Coupon,
} from '../coupon.js'
import { createPayment } from '../mollie.js'
import { createOrderNumber } from '../order-number.js'
import { describeLine } from '../order-line.js'
import { prisma } from '../prisma.js'
import { ShopStockError, holdShopStock, releaseShopStock, stockNeeded } from '../shop-stock.js'
import { LOCALES, MESSAGES, toLocale } from '../i18n.js'

const SHIPPING_ZONES = {
  netherlands: { code: 'NL', label: 'Netherlands', rateCents: 699, freeThresholdCents: 2500 },
  international: { code: 'XX', label: 'International', rateCents: 1295, freeThresholdCents: 5000 },
} as const

const KLARNA_COUNTRIES = new Set([
  'AT', 'BE', 'CZ', 'DE', 'DK', 'ES', 'FI', 'FR', 'GB', 'GR',
  'HU', 'IE', 'IT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE', 'SK', 'CH',
])

const VAT_RATE = 21

function mollieAmount(cents: number) {
  return { currency: 'EUR', value: (cents / 100).toFixed(2) }
}

function vatCentsIncluded(cents: number) {
  return Math.round((cents * VAT_RATE) / (100 + VAT_RATE))
}

// A priced order line: the product as it was read from the database, plus the
// options the customer picked and the price that follows from them.
type CheckoutLine = {
  product: {
    id: string
    name: string
    priceCents: number
    active: boolean
    shopStock: number | null
    _count: { variants: number; colors: number }
  }
  quantity: number
  variantId?: string
  variantLabel?: string
  colorId?: string
  colorLabel?: string
  unitPriceCents: number
  lineTotalCents: number
}

const bodySchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(100),
        quantity: z.number().int().min(1).max(99),
        variantId: z.string().trim().min(1).max(80).optional(),
        variantLabel: z.string().trim().min(1).max(120).optional(),
        colorId: z.string().trim().min(1).max(80).optional(),
        colorLabel: z.string().trim().min(1).max(120).optional(),
      }),
    )
    .min(1)
    .max(50),
  customer: z.object({
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().min(1).max(80),
    email: z.email().trim().max(254),
    phone: z.string().trim().max(30).optional().default(''),
  }),
  shipping: z.object({
    address: z.string().trim().min(1).max(200),
    postalCode: z.string().trim().min(1).max(20),
    city: z.string().trim().min(1).max(80),
    country: z.string().trim().min(1).max(100),
    countryCode: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, 'Invalid country code')
      .transform((value) => value.toUpperCase()),
  }),
  notes: z.string().trim().max(500).optional().default(''),
  couponCodes: z
    .array(z.string().trim().min(1).max(COUPON_CODE_MAX_LENGTH))
    .max(MAX_COUPONS_PER_ORDER)
    .optional()
    .default([]),
  // The single code older storefronts send; it joins the list above.
  couponCode: z.string().trim().min(1).max(COUPON_CODE_MAX_LENGTH).optional(),
  paymentMethod: z.string().trim().min(2).max(40).optional(),
  locale: z.enum(LOCALES).optional().default('en'),
})

// A code ran out between validating it and claiming it.
class CouponExhaustedError extends Error {
  constructor(readonly code: string) {
    super('coupon-exhausted')
  }
}

export async function checkoutRoutes(app: FastifyInstance) {
  app.post('/api/checkout', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = bodySchema.safeParse(request.body)
    if (!parsed.success) {
      // The validator's own wording is English; other languages get a general line.
      const requested = toLocale((request.body as { locale?: unknown } | null)?.locale)
      return reply.code(400).send({
        error:
          requested === 'en'
            ? (parsed.error.issues[0]?.message ?? 'Invalid request')
            : MESSAGES[requested].invalidRequest,
      })
    }

    const { items, customer, shipping, notes, couponCodes, couponCode, paymentMethod, locale } =
      parsed.data
    const t = MESSAGES[locale]

    const lines: CheckoutLine[] = []
    for (const item of items) {
      const product = await prisma.product.findUnique({
        where: { id: item.id },
        select: {
          id: true,
          name: true,
          priceCents: true,
          active: true,
          shopStock: true,
          _count: { select: { variants: true, colors: true } },
        },
      })
      if (!product || !product.active) {
        return reply
          .code(400)
          .send({ error: t.productUnavailable(item.id) })
      }
      if (product._count.variants > 0 && !item.variantId) {
        return reply.code(400).send({
          error: t.chooseOption(product.name),
        })
      }
      const variant = item.variantId
        ? await prisma.productVariant.findFirst({
            where: { id: item.variantId, productId: product.id, active: true },
          })
        : null
      if (item.variantId && !variant) {
        return reply.code(400).send({ error: t.variantUnavailable(product.name) })
      }
      if (item.variantId && item.variantLabel && variant?.label !== item.variantLabel) {
        return reply.code(400).send({ error: t.invalidVariant })
      }
      // The colour is the second option dimension. It never changes the price,
      // but the shop needs it to know what to pour.
      if (product._count.colors > 0 && !item.colorId) {
        return reply.code(400).send({
          error: t.chooseColour(product.name),
        })
      }
      const color = item.colorId
        ? await prisma.productColor.findFirst({
            where: { id: item.colorId, productId: product.id, active: true },
          })
        : null
      if (item.colorId && !color) {
        return reply.code(400).send({ error: t.colourUnavailable(product.name) })
      }
      if (item.colorId && item.colorLabel && color?.label !== item.colorLabel) {
        return reply.code(400).send({ error: t.invalidColour })
      }
      const unitPriceCents = variant?.priceCents ?? product.priceCents
      lines.push({
        product,
        quantity: item.quantity,
        variantId: item.variantId,
        variantLabel: variant?.label,
        colorId: item.colorId,
        colorLabel: color?.label,
        unitPriceCents,
        lineTotalCents: unitPriceCents * item.quantity,
      })
    }

    // A product with a shop stock can only be ordered while enough is left,
    // counted over all its sizes and colours in this cart.
    const needed = stockNeeded(
      lines.map((line) => ({ productId: line.product.id, quantity: line.quantity, shopStock: line.product.shopStock })),
    )
    for (const [productId, quantity] of Object.entries(needed)) {
      const product = lines.find((line) => line.product.id === productId)!.product
      if (quantity > (product.shopStock ?? 0)) {
        return reply.code(400).send({
          error: t.notEnoughStock(product.name, product.shopStock ?? 0),
          stockShort: { productId, left: product.shopStock ?? 0 },
        })
      }
    }

    // Prices are always recomputed here; the client cannot influence totals.
    const subtotalCents = lines.reduce(
      (sum, line) => sum + line.lineTotalCents,
      0,
    )
    const zone =
      shipping.countryCode === SHIPPING_ZONES.netherlands.code
        ? SHIPPING_ZONES.netherlands
        : SHIPPING_ZONES.international

    // The coupons are validated here, not on the storefront: every code the
    // customer typed is checked against the database right before the order is
    // priced, so a code that expired or ran out is never honoured. A refusal
    // names the code, so the storefront can drop that one and keep the rest.
    const codes = [
      ...new Set(
        [...couponCodes, ...(couponCode ? [couponCode] : [])].map(normalizeCouponCode),
      ),
    ]
    if (codes.length > MAX_COUPONS_PER_ORDER) {
      return reply.code(400).send({ error: t.couponTooMany })
    }
    const coupons: Coupon[] = []
    for (const code of codes) {
      const coupon = await prisma.coupon.findUnique({ where: { code } })
      if (!coupon) {
        return reply
          .code(400)
          .send({ error: t.couponInvalid, couponInvalid: true, couponCode: code })
      }
      const problem = couponProblem(coupon, new Date(), locale)
      if (problem) {
        return reply
          .code(400)
          .send({ error: problem, couponInvalid: true, couponCode: code })
      }
      coupons.push(coupon)
    }

    const { discountCents, shippingCents, totalCents, discounts } = priceWithCoupons(
      coupons,
      { subtotalCents, zone },
    )
    const orderNumber = createOrderNumber()

    if (paymentMethod === 'klarna' && !KLARNA_COUNTRIES.has(shipping.countryCode)) {
      return reply.code(400).send({
        error: t.klarnaCountry,
      })
    }

    const paymentLines =
      paymentMethod === 'klarna'
        ? [
            ...lines.map((line) => ({
              type: PaymentLineType.physical,
              description: describeLine(line.product.name, line.variantLabel, line.colorLabel, locale),
              quantity: line.quantity,
              unitPrice: mollieAmount(line.unitPriceCents),
              totalAmount: mollieAmount(line.lineTotalCents),
              vatRate: `${VAT_RATE}.00`,
              vatAmount: mollieAmount(vatCentsIncluded(line.lineTotalCents)),
            })),
            ...(shippingCents > 0
              ? [
                  {
                    type: PaymentLineType.shipping_fee,
                    description: t.shipping,
                    quantity: 1,
                    unitPrice: mollieAmount(shippingCents),
                    totalAmount: mollieAmount(shippingCents),
                    vatRate: `${VAT_RATE}.00`,
                    vatAmount: mollieAmount(vatCentsIncluded(shippingCents)),
                  },
                ]
              : []),
            ...discounts
              .filter((entry) => entry.discountCents > 0)
              .map((entry) => ({
                type: PaymentLineType.discount,
                description: t.coupon(entry.code),
                quantity: 1,
                unitPrice: mollieAmount(-entry.discountCents),
                totalAmount: mollieAmount(-entry.discountCents),
                vatRate: `${VAT_RATE}.00`,
                vatAmount: mollieAmount(-vatCentsIncluded(entry.discountCents)),
              })),
          ]
        : undefined

    const billingAddress =
      paymentMethod === 'klarna'
        ? {
            givenName: customer.firstName,
            familyName: customer.lastName,
            streetAndNumber: shipping.address,
            postalCode: shipping.postalCode,
            city: shipping.city,
            country: shipping.countryCode,
            email: customer.email,
          }
        : undefined

    const shippingAddress =
      paymentMethod === 'klarna'
        ? {
            givenName: customer.firstName,
            familyName: customer.lastName,
            streetAndNumber: shipping.address,
            postalCode: shipping.postalCode,
            city: shipping.city,
            country: shipping.countryCode,
          }
        : undefined

    // The order id, so a failed payment can hand the coupons back.
    let orderId: string | undefined

    try {
      const db = prisma
      const dbCustomer = await db.customer.upsert({
        where: { email: customer.email.toLowerCase() },
        create: {
          email: customer.email.toLowerCase(),
          firstName: customer.firstName,
          lastName: customer.lastName,
          phone: customer.phone || null,
        },
        update: {
          firstName: customer.firstName,
          lastName: customer.lastName,
          phone: customer.phone || null,
        },
      })

      const order = await db.$transaction(async (tx) => {
        for (const coupon of coupons) {
          // Claiming a code is atomic: the update only lands while the code
          // still has uses left, so two checkouts can never spend the same
          // one-time code. If one code is gone the whole transaction rolls
          // back, so none of the others are spent either.
          const claimed = await tx.coupon.updateMany({
            where:
              coupon.maxUses === null
                ? { id: coupon.id }
                : { id: coupon.id, usedCount: { lt: coupon.maxUses } },
            data: { usedCount: { increment: 1 } },
          })
          if (claimed.count !== 1) {
            throw new CouponExhaustedError(coupon.code)
          }
        }

        await holdShopStock(tx, needed)

        const created = await tx.order.create({
          data: {
            orderNumber,
            customerId: dbCustomer.id,
            status: 'pending',
            subtotalCents,
            shippingCents,
            totalCents,
            discountCents,
            currency: 'EUR',
            locale,
            address: shipping.address,
            postalCode: shipping.postalCode,
            city: shipping.city,
            country: shipping.country,
            notes: notes || null,
            paymentMethod: paymentMethod ?? null,
            couponCodes: coupons.map((coupon) => coupon.code),
            shopStockHeld: needed,
            items: {
              create: lines.map((line, index) => ({
                productId: line.product.id,
                name: line.product.name,
                variantId: line.variantId,
                variantLabel: line.variantLabel,
                colorId: line.colorId,
                colorLabel: line.colorLabel,
                unitPriceCents: line.unitPriceCents,
                quantity: line.quantity,
                lineTotalCents: line.lineTotalCents,
                position: index,
              })),
            },
          },
        })

        for (const coupon of coupons) {
          await tx.couponRedemption.create({
            data: { couponId: coupon.id, orderId: created.id },
          })
        }

        return created
      })
      orderId = order.id

      const payment = await createPayment({
        orderId: order.id,
        orderNumber,
        totalCents,
        description: t.orderDescription(orderNumber),
        method: paymentMethod,
        locale,
        lines: paymentLines,
        billingAddress,
        shippingAddress,
      })

      await db.order.update({
        where: { id: order.id },
        data: { molliePaymentId: payment.id },
      })

      return reply.send({
        orderNumber,
        status: order.status,
        subtotalCents,
        shippingCents,
        totalCents,
        discountCents,
        couponCodes: coupons.map((coupon) => coupon.code),
        checkoutUrl: payment.checkoutUrl,
      })
    } catch (error) {
      request.log.error(error, 'Checkout failed')

      if (error instanceof ShopStockError) {
        const name = lines.find((line) => line.product.id === error.productId)?.product.name ?? error.productId
        return reply.code(400).send({
          error: t.notEnoughStock(name, error.left),
          stockShort: { productId: error.productId, left: error.left },
        })
      }

      if (error instanceof CouponExhaustedError) {
        return reply.code(400).send({
          error: t.couponUsed,
          couponInvalid: true,
          couponCode: error.code,
        })
      }

      // The payment never started, so the order was never paid. Hand the
      // coupons back so the customer can try again with the same codes.
      if (coupons.length > 0 && orderId) {
        await prisma
          .$transaction(async (tx) => {
            await tx.couponRedemption.deleteMany({ where: { orderId } })
            for (const coupon of coupons) {
              await tx.coupon.update({
                where: { id: coupon.id },
                data: { usedCount: { decrement: 1 } },
              })
            }
          })
          .catch((releaseError) => {
            request.log.error(releaseError, 'Could not release the coupons')
          })
      }

      // Same for the stock the order held.
      if (orderId) {
        await releaseShopStock(orderId).catch((releaseError) => {
          request.log.error(releaseError, 'Could not release the shop stock')
        })
      }

      return reply.code(502).send({ error: t.paymentFailed })
    }
  })
}
