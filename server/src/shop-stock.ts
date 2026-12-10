import type { Prisma } from '@prisma/client'
import { prisma } from './prisma.js'

// The shop stock caps what customers can order on the website, per product,
// over all its sizes and colours. Null is unlimited, 0 is sold out. It is not
// the inventory (ProductStock): nothing here touches materials or the shelf.

export type ShopStockHeld = Record<string, number>

// A product ran out between checking the cart and claiming the stock.
export class ShopStockError extends Error {
  constructor(readonly productId: string, readonly left: number) {
    super('shop-stock')
  }
}

// How many of each limited product the lines ask for. Products without a
// limit are left out, so nothing is held (or later given back) for them.
export function stockNeeded(
  lines: { productId: string; quantity: number; shopStock?: number | null }[],
): ShopStockHeld {
  const needed: ShopStockHeld = {}
  for (const line of lines) {
    if (line.shopStock === null || line.shopStock === undefined) continue
    needed[line.productId] = (needed[line.productId] ?? 0) + line.quantity
  }
  return needed
}

// Takes the stock off inside the checkout transaction. The update only lands
// while enough is left, so two customers can never buy the same last candle;
// if one product is short the whole checkout rolls back.
export async function holdShopStock(tx: Prisma.TransactionClient, needed: ShopStockHeld) {
  for (const [productId, quantity] of Object.entries(needed)) {
    const taken = await tx.product.updateMany({
      where: { id: productId, shopStock: { gte: quantity } },
      data: { shopStock: { decrement: quantity } },
    })
    if (taken.count !== 1) {
      const product = await tx.product.findUnique({ where: { id: productId }, select: { shopStock: true } })
      throw new ShopStockError(productId, product?.shopStock ?? 0)
    }
  }
}

// Gives back what an unpaid order held. Runs at most once per order: the
// release is stamped first, and only the call that stamps it adds the stock
// back. A product the admin has since made unlimited stays unlimited.
export async function releaseShopStock(orderId: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const stamped = await tx.order.updateMany({
      where: { id: orderId, shopStockReleasedAt: null },
      data: { shopStockReleasedAt: new Date() },
    })
    if (stamped.count !== 1) return false
    const order = await tx.order.findUnique({ where: { id: orderId }, select: { shopStockHeld: true } })
    const held = (order?.shopStockHeld ?? {}) as ShopStockHeld
    for (const [productId, quantity] of Object.entries(held)) {
      if (!(quantity > 0)) continue
      await tx.product.updateMany({
        where: { id: productId, shopStock: { not: null } },
        data: { shopStock: { increment: quantity } },
      })
    }
    return true
  })
}
