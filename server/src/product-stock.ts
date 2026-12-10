import type { Prisma } from '@prisma/client'
import { applyMaterialUsage, recipeMaterialUsage } from './material-stock.js'

// One product version and a count of it. '' means "no size" or "no colour".
export type StockLine = { productId: string; variantId: string; colorId: string; quantity: number }

type ItemLine = { productId: string; variantId: string | null; colorId: string | null; quantity: number }

const keyOf = (line: { productId: string; variantId: string; colorId: string }) =>
  `${line.productId}\u0000${line.variantId}\u0000${line.colorId}`

// The catalog lines of an order, merged per version. Custom lines are not
// products on the shelf, so they never touch the inventory.
export function orderStockLines(items: ItemLine[]): StockLine[] {
  const merged = new Map<string, StockLine>()
  for (const item of items) {
    if (item.productId === 'custom' || item.quantity <= 0) continue
    const line = { productId: item.productId, variantId: item.variantId ?? '', colorId: item.colorId ?? '', quantity: item.quantity }
    const existing = merged.get(keyOf(line))
    if (existing) existing.quantity += line.quantity
    else merged.set(keyOf(line), line)
  }
  return [...merged.values()]
}

// Moves the inventory from what was taken off before to what is taken off now
// (the same shape as applyMaterialUsage). Stock may go below zero.
export async function moveProductStock(tx: Prisma.TransactionClient, previous: StockLine[], next: StockLine[]) {
  const delta = new Map<string, StockLine>()
  for (const [lines, sign] of [[next, 1], [previous, -1]] as const) {
    for (const line of lines) {
      const entry = delta.get(keyOf(line)) ?? { ...line, quantity: 0 }
      entry.quantity += sign * line.quantity
      delta.set(keyOf(line), entry)
    }
  }
  for (const line of [...delta.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)))) {
    if (!line.quantity) continue
    const { productId, variantId, colorId } = line
    await tx.productStock.upsert({
      where: { productId_variantId_colorId: { productId, variantId, colorId } },
      create: { productId, variantId, colorId, quantity: -line.quantity },
      update: { quantity: { decrement: line.quantity } },
    })
  }
}

// Brings an order's inventory deduction in line with its state: a sent order
// has its catalog lines off the shelf, an open one has nothing off. Call it
// after the write that changed the order, inside the same transaction: that
// write holds the order's row lock, so a double click waits here and then sees
// the snapshot the first one stored.
//
// With onlyIfDeducted, an order that has not been taken off the inventory is
// left alone. Editing uses it, so orders sent before the inventory existed are
// not suddenly deducted.
export async function syncOrderStock(tx: Prisma.TransactionClient, orderId: string, { onlyIfDeducted = false } = {}) {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      fulfillmentStatus: true,
      stockDeductedAt: true,
      stockDeductions: true,
      items: { select: { productId: true, variantId: true, colorId: true, quantity: true } },
    },
  })
  if (onlyIfDeducted && !order.stockDeductedAt) return
  const sent = order.fulfillmentStatus === 'processed'
  const next = sent ? orderStockLines(order.items) : []
  await moveProductStock(tx, order.stockDeductions as StockLine[], next)
  await tx.order.update({
    where: { id: orderId },
    data: { stockDeductions: next, stockDeductedAt: sent ? (order.stockDeductedAt ?? new Date()) : null },
  })
}

// The + and − buttons: making products uses their recipe's materials, taking
// them off (a mistake, a broken candle) gives the materials back.
// With useMaterials off only the shelf count changes: for products that were
// made earlier, bought in, or a count that was simply wrong.
export async function adjustProductStock(tx: Prisma.TransactionClient, line: StockLine, { useMaterials = true } = {}) {
  const { productId, variantId, colorId, quantity } = line
  const stock = await tx.productStock.upsert({
    where: { productId_variantId_colorId: { productId, variantId, colorId } },
    create: { productId, variantId, colorId, quantity },
    update: { quantity: { increment: quantity } },
  })
  if (!useMaterials) return stock
  const usage = await recipeMaterialUsage(tx, [{ productId, variantId: variantId || null, colorId: colorId || null, quantity }])
  await applyMaterialUsage(tx, {}, usage)
  return stock
}
