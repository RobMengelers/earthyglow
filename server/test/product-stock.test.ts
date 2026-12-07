import test from 'node:test'
import assert from 'node:assert/strict'
import type { Prisma } from '@prisma/client'
import { adjustProductStock, orderStockLines, syncOrderStock } from '../src/product-stock.js'

type Key = { productId: string; variantId: string; colorId: string }
const key = (k: Key) => `${k.productId}|${k.variantId}|${k.colorId}`

// An in-memory stand-in for the few tables the inventory touches.
function fixture() {
  const state = {
    order: {
      fulfillmentStatus: 'open' as 'open' | 'processed',
      stockDeductedAt: null as Date | null,
      stockDeductions: [] as unknown,
      items: [
        { productId: 'candle', variantId: 'large', colorId: 'pink', quantity: 3 },
        { productId: 'custom', variantId: null, colorId: null, quantity: 1 },
      ] as { productId: string; variantId: string | null; colorId: string | null; quantity: number }[],
    },
    shelf: {} as Record<string, number>,
    materials: { wax: 10, wick: 10 } as Record<string, number>,
    recipes: [
      { productId: 'candle', variantId: null, colorId: null, ingredients: [{ materialId: 'wax', amount: 1 }] },
      { productId: 'candle', variantId: 'large', colorId: null, ingredients: [{ materialId: 'wax', amount: 2 }] },
      { productId: 'candle', variantId: null, colorId: 'pink', ingredients: [{ materialId: 'wax', amount: 1.5 }] },
      { productId: 'candle', variantId: 'large', colorId: 'pink', ingredients: [{ materialId: 'wax', amount: 2.5 }, { materialId: 'wick', amount: 1 }] },
    ],
  }
  const tx = {
    order: {
      findUniqueOrThrow: async () => structuredClone(state.order),
      update: async ({ data }: { data: { stockDeductions: unknown; stockDeductedAt: Date | null } }) => {
        state.order.stockDeductions = data.stockDeductions
        state.order.stockDeductedAt = data.stockDeductedAt
      },
    },
    productStock: {
      upsert: async ({ where, create, update }: {
        where: { productId_variantId_colorId: Key }
        create: { quantity: number }
        update: { quantity: { increment?: number; decrement?: number } }
      }) => {
        const k = key(where.productId_variantId_colorId)
        state.shelf[k] = k in state.shelf
          ? state.shelf[k] + (update.quantity.increment ?? 0) - (update.quantity.decrement ?? 0)
          : create.quantity
        return { ...where.productId_variantId_colorId, quantity: state.shelf[k] }
      },
    },
    recipe: { findMany: async () => state.recipes },
    material: { updateMany: async ({ where, data }: { where: { id: string }; data: { quantity: { decrement: number } } }) => {
      state.materials[where.id] -= data.quantity.decrement
    } },
  } as unknown as Prisma.TransactionClient
  return { state, tx }
}

test('+ adds a product to the shelf and uses its exact recipe; − gives the materials back', async () => {
  const { state, tx } = fixture()
  const line = { productId: 'candle', variantId: 'large', colorId: 'pink' }
  await adjustProductStock(tx, { ...line, quantity: 1 })
  await adjustProductStock(tx, { ...line, quantity: 1 })
  assert.equal(state.shelf['candle|large|pink'], 2)
  assert.deepEqual(state.materials, { wax: 5, wick: 8 })
  await adjustProductStock(tx, { ...line, quantity: -1 })
  assert.equal(state.shelf['candle|large|pink'], 1)
  assert.deepEqual(state.materials, { wax: 7.5, wick: 9 })
})

test('the recipe falls back from size to colour to the product default', async () => {
  for (const [variantId, colorId, wax] of [['large', 'white', 8], ['small', 'pink', 8.5], ['small', 'white', 9]] as const) {
    const { state, tx } = fixture()
    await adjustProductStock(tx, { productId: 'candle', variantId, colorId, quantity: 1 })
    assert.equal(state.materials.wax, wax)
  }
})

test('stock and materials may go below zero; products without a recipe use nothing', async () => {
  const { state, tx } = fixture()
  await adjustProductStock(tx, { productId: 'candle', variantId: 'large', colorId: 'pink', quantity: 5 })
  assert.deepEqual(state.materials, { wax: -2.5, wick: 5 })
  await adjustProductStock(tx, { productId: 'melt', variantId: '', colorId: '', quantity: -2 })
  assert.equal(state.shelf['melt||'], -2)
  assert.deepEqual(state.materials, { wax: -2.5, wick: 5 })
})

test('sending an order takes its catalog lines off the shelf once, without touching materials', async () => {
  const { state, tx } = fixture()
  state.order.fulfillmentStatus = 'processed'
  await syncOrderStock(tx, 'order')
  await syncOrderStock(tx, 'order')
  assert.deepEqual(state.shelf, { 'candle|large|pink': -3 })
  assert.deepEqual(state.materials, { wax: 10, wick: 10 })
  assert.ok(state.order.stockDeductedAt)
})

test('reopening a sent order puts its products back', async () => {
  const { state, tx } = fixture()
  state.order.fulfillmentStatus = 'processed'
  await syncOrderStock(tx, 'order')
  state.order.fulfillmentStatus = 'open'
  await syncOrderStock(tx, 'order')
  assert.deepEqual(state.shelf, { 'candle|large|pink': 0 })
  assert.equal(state.order.stockDeductedAt, null)
  assert.deepEqual(state.order.stockDeductions, [])
})

test('editing a sent order moves the shelf by the difference only', async () => {
  const { state, tx } = fixture()
  state.order.fulfillmentStatus = 'processed'
  await syncOrderStock(tx, 'order')
  state.order.items = [
    { productId: 'candle', variantId: 'large', colorId: 'pink', quantity: 1 },
    { productId: 'candle', variantId: 'small', colorId: null, quantity: 2 },
  ]
  await syncOrderStock(tx, 'order', { onlyIfDeducted: true })
  assert.deepEqual(state.shelf, { 'candle|large|pink': -1, 'candle|small|': -2 })
})

test('editing leaves orders alone that were sent before the inventory existed', async () => {
  const { state, tx } = fixture()
  state.order.fulfillmentStatus = 'processed'
  await syncOrderStock(tx, 'order', { onlyIfDeducted: true })
  assert.deepEqual(state.shelf, {})
})

test('order lines merge per version and skip custom items', () => {
  assert.deepEqual(orderStockLines([
    { productId: 'candle', variantId: 'large', colorId: null, quantity: 1 },
    { productId: 'candle', variantId: 'large', colorId: null, quantity: 2 },
    { productId: 'custom', variantId: null, colorId: null, quantity: 4 },
  ]), [{ productId: 'candle', variantId: 'large', colorId: '', quantity: 3 }])
})
