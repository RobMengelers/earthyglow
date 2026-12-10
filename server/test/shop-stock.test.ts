import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import Fastify from 'fastify'
import { products } from '../../src/data/products.ts'
import { capToStock } from '../../src/cart/catalog.ts'
import type { CartItem } from '../../src/cart/CartContext.ts'

// Never connect to a database or payment provider in these tests.
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test'
process.env.MOLLIE_API_KEY = ''
process.env.RESEND_API_KEY = ''
process.env.NODE_ENV = 'test'
const { prisma } = await import('../src/prisma.js')
const { checkoutRoutes } = await import('../src/routes/checkout.js')
const { releaseShopStock, stockNeeded } = await import('../src/shop-stock.js')
const app = Fastify()
await app.register(checkoutRoutes)
after(() => app.close())
const restore: (() => void)[] = []
function stub(target: object, key: string, implementation: unknown) {
  const original = Reflect.get(target, key)
  Reflect.set(target, key, implementation)
  restore.push(() => { Reflect.set(target, key, original) })
}
afterEach(() => { restore.splice(0).reverse().forEach((reset) => reset()) })

// The catalog from the product data, with a shop stock per product id.
function mockCatalog(stock: Record<string, number | null>) {
  stub(prisma.product, 'findUnique', async ({ where }: { where: { id: string } }) => {
    const product = products.find((p) => p.id === where.id)
    return product
      ? {
          ...product,
          active: true,
          shopStock: stock[product.id] ?? null,
          _count: { variants: product.variants?.length ?? 0, colors: product.colors?.length ?? 0 },
        }
      : null
  })
  stub(prisma.productVariant, 'findFirst', async ({ where }: { where: { id: string; productId: string } }) =>
    products.find((p) => p.id === where.productId)?.variants?.find((v) => v.id === where.id) ?? null)
  stub(prisma.productColor, 'findFirst', async ({ where }: { where: { id: string; productId: string } }) =>
    products.find((p) => p.id === where.productId)?.colors?.find((c) => c.id === where.id) ?? null)
  stub(prisma, '$transaction', async (fn: (tx: typeof prisma) => unknown) => fn(prisma))
  stub(prisma.customer, 'upsert', async () => ({ id: 'test-customer' }))
  stub(prisma.order, 'update', async () => ({}))
}

function checkout(items: object[]) {
  return app.inject({ method: 'POST', url: '/api/checkout', payload: {
    items,
    customer: { firstName: 'Test', lastName: 'Customer', email: 'test@example.com' },
    shipping: { address: 'Test 1', city: 'Test', postalCode: '1000AA', country: 'Netherlands', countryCode: 'NL' },
  } })
}

const pinkSmall = { id: 'column', quantity: 2, variantId: 'column-small', colorId: 'pink' }
const purpleSmall = { id: 'column', quantity: 1, variantId: 'column-small', colorId: 'purple' }

test('the stock counts over every size and colour of a product, and skips unlimited ones', () => {
  assert.deepEqual(stockNeeded([
    { productId: 'column', quantity: 2, shopStock: 5 },
    { productId: 'column', quantity: 1, shopStock: 5 },
    { productId: 'gluhwein', quantity: 4, shopStock: null },
    { productId: 'pillar', quantity: 1 },
  ]), { column: 3 })
})

test('checkout refuses more than the shop has left, before creating an order', async () => {
  mockCatalog({ column: 2 })
  let created = false
  stub(prisma.order, 'create', async () => { created = true; return { id: 'x', status: 'pending' } })
  const response = await checkout([pinkSmall, purpleSmall])
  assert.equal(response.statusCode, 400, response.body)
  assert.deepEqual(response.json().stockShort, { productId: 'column', left: 2 })
  assert.match(response.json().error, /Only 2/)
  assert.equal(created, false)
})

test('checkout says a sold-out product has sold out', async () => {
  mockCatalog({ column: 0 })
  const response = await checkout([purpleSmall])
  assert.equal(response.statusCode, 400, response.body)
  assert.match(response.json().error, /sold out/)
})

test('checkout takes the stock off and records it on the order', async () => {
  mockCatalog({ column: 3 })
  const taken: unknown[] = []
  stub(prisma.product, 'updateMany', async (args: unknown) => { taken.push(args); return { count: 1 } })
  let held: unknown
  stub(prisma.order, 'create', async ({ data }: { data: { shopStockHeld: unknown } }) => {
    held = data.shopStockHeld
    return { id: 'test-order', status: 'pending' }
  })
  const response = await checkout([pinkSmall, purpleSmall, { id: 'gluhwein', quantity: 1 }])
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(held, { column: 3 })
  assert.deepEqual(taken, [{ where: { id: 'column', shopStock: { gte: 3 } }, data: { shopStock: { decrement: 3 } } }])
})

test('a product that sells out during checkout stops the order', async () => {
  mockCatalog({ column: 3 })
  // Another customer took the last ones between the check and the claim.
  stub(prisma.product, 'updateMany', async () => ({ count: 0 }))
  const findUnique = prisma.product.findUnique
  stub(prisma.product, 'findUnique', async (args: { where: { id: string }; select?: { shopStock?: boolean } }) =>
    args.select?.shopStock && !('name' in (args.select ?? {})) ? { shopStock: 1 } : findUnique(args as never))
  stub(prisma.order, 'create', async () => ({ id: 'x', status: 'pending' }))
  const response = await checkout([pinkSmall, purpleSmall])
  assert.equal(response.statusCode, 400, response.body)
  assert.deepEqual(response.json().stockShort, { productId: 'column', left: 1 })
})

test('an unpaid order gives its stock back once, however often the webhook comes', async () => {
  stub(prisma, '$transaction', async (fn: (tx: typeof prisma) => unknown) => fn(prisma))
  let stamps = 0
  stub(prisma.order, 'updateMany', async () => ({ count: stamps++ === 0 ? 1 : 0 }))
  stub(prisma.order, 'findUnique', async () => ({ shopStockHeld: { column: 3, pillar: 1 } }))
  const returned: unknown[] = []
  stub(prisma.product, 'updateMany', async (args: unknown) => { returned.push(args); return { count: 1 } })
  assert.equal(await releaseShopStock('order-1'), true)
  assert.equal(await releaseShopStock('order-1'), false)
  assert.deepEqual(returned, [
    { where: { id: 'column', shopStock: { not: null } }, data: { shopStock: { increment: 3 } } },
    { where: { id: 'pillar', shopStock: { not: null } }, data: { shopStock: { increment: 1 } } },
  ])
})

test('the cart is trimmed to the shop stock, over all lines of a product', () => {
  const line = (id: string, productId: string, quantity: number): CartItem =>
    ({ id, productId, name: productId, priceCents: 995, image: '', collectionTitle: '', quantity })
  const items = [line('a', 'column', 2), line('b', 'column', 2), line('c', 'gluhwein', 9), line('d', 'pillar', 1)]
  assert.deepEqual(
    capToStock(items, { column: 3, pillar: 0 }).map((item) => [item.id, item.quantity]),
    [['a', 2], ['b', 1], ['c', 9]],
  )
  // Nothing over the stock: the same array back, so React does not re-render.
  assert.equal(capToStock(items, { column: 10 }), items)
})
