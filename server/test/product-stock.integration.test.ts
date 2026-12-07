import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { adjustProductStock, syncOrderStock } from '../src/product-stock.js'

// Point this explicitly at a migrated, disposable PostgreSQL database.
const url = process.env.MATERIAL_STOCK_TEST_DATABASE_URL

test('PostgreSQL: making products uses materials; sending twice at once takes stock off once', { skip: !url }, async () => {
  const db = new PrismaClient({ datasources: { db: { url } } })
  const productId = `stock-test-${randomUUID()}`
  const materialId = randomUUID()
  const customerId = randomUUID()
  try {
    await db.product.create({ data: { id: productId, name: 'Stock test', priceCents: 100 } })
    await db.material.create({ data: { id: materialId, name: 'Test wax', unit: 'kg', quantity: 10 } })
    await db.recipe.create({ data: { productId, ingredients: { create: { materialId, amount: 0.25 } } } })
    await db.customer.create({ data: { id: customerId, firstName: 'Test', lastName: 'Stock' } })
    const line = { productId, variantId: '', colorId: '' }
    const material = async () => (await db.material.findUniqueOrThrow({ where: { id: materialId } })).quantity
    const shelf = async () => (await db.productStock.findUnique({ where: { productId_variantId_colorId: line } }))?.quantity

    await db.$transaction(tx => adjustProductStock(tx, { ...line, quantity: 4 }))
    assert.equal(await shelf(), 4)
    assert.equal(await material(), 9)

    const order = await db.order.create({ data: {
      orderNumber: randomUUID(), customerId, subtotalCents: 200, shippingCents: 0, totalCents: 200, status: 'paid',
      address: '', postalCode: '', city: '', country: '',
      items: { create: { productId, name: 'Stock test', quantity: 3, unitPriceCents: 100, lineTotalCents: 300 } },
    } })
    const send = (status: 'open' | 'processed') => db.$transaction(async tx => {
      await tx.order.update({ where: { id: order.id }, data: { fulfillmentStatus: status } })
      await syncOrderStock(tx, order.id)
    })
    await Promise.all([send('processed'), send('processed')])
    assert.equal(await shelf(), 1)
    assert.equal(await material(), 9)
    await send('open')
    assert.equal(await shelf(), 4)
  } finally {
    await db.order.deleteMany({ where: { customerId } })
    await db.customer.deleteMany({ where: { id: customerId } })
    await db.productStock.deleteMany({ where: { productId } })
    await db.product.deleteMany({ where: { id: productId } })
    await db.material.deleteMany({ where: { id: materialId } })
    await db.$disconnect()
  }
})
