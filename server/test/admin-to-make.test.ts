import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test'
process.env.MOLLIE_API_KEY = ''
process.env.RESEND_API_KEY = 're_test'
process.env.EMAIL_FROM = 'test@example.com'
process.env.ADMIN_USERNAME = 'naomi'
process.env.ADMIN_PASSWORD = 'hunter2'
process.env.NODE_ENV = 'test'

const { prisma } = await import('../src/prisma.js')
const { adminRoutes } = await import('../src/routes/admin.js')

const line = (orderId: string, productId: string, quantity: number, extra: Record<string, unknown> = {}) => ({
  orderId, productId, name: productId, variantId: null, variantLabel: null, colorId: null, colorLabel: null,
  quantity, checked: false, ...extra,
})

test('to make adds up the unticked lines of every paid order still to send', async (t) => {
  let where: unknown
  const original = prisma.orderItem.findMany
  t.after(() => Reflect.set(prisma.orderItem, 'findMany', original))
  Reflect.set(prisma.orderItem, 'findMany', async (args: { where: unknown }) => {
    where = args.where
    return [
      line('o1', 'pillar', 2, { variantId: 'pillar-large', variantLabel: 'Large', colorId: 'pink', colorLabel: 'Pink' }),
      line('o2', 'pillar', 1, { variantId: 'pillar-large', variantLabel: 'Large', colorId: 'pink', colorLabel: 'Pink' }),
      line('o2', 'pillar', 1, { variantId: 'pillar-small', variantLabel: 'Small', colorId: 'pink', colorLabel: 'Pink' }),
      line('o2', 'gluhwein', 3),
      // Custom lines all share the product id "custom" and are told apart by
      // name; a difference in capitals is the same item.
      line('o4', 'custom', 2, { name: 'Winter Wonderland' }),
      line('o5', 'custom', 1, { name: 'Winter wonderland ' }),
      line('o5', 'custom', 1, { name: 'Champagne' }),
      // Already made and packed: left out, but counted as ticked.
      line('o3', 'gluhwein', 4, { checked: true }),
    ]
  })
  const app = Fastify()
  t.after(() => app.close())
  await app.register(adminRoutes)
  const login = await app.inject({ method: 'POST', url: '/api/admin/login', payload: { username: 'naomi', password: 'hunter2' } })
  const response = await app.inject({ url: '/api/admin/orders/to-make', headers: { authorization: `Bearer ${login.json().token}` } })
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(where, { order: { status: 'paid', fulfillmentStatus: 'open' } })
  const body = response.json()
  assert.equal(body.orders, 4)
  assert.equal(body.ticked, 4)
  assert.deepEqual(body.lines.map((l: { productId: string; variantLabel: string | null; quantity: number }) => [l.productId, l.variantLabel, l.quantity]), [
    ['pillar', 'Large', 3], ['pillar', 'Small', 1], ['gluhwein', null, 3], ['custom', null, 3], ['custom', null, 1],
  ])
  assert.deepEqual(body.lines.filter((l: { custom: boolean }) => l.custom).map((l: { name: string }) => l.name), ['Winter Wonderland', 'Champagne'])
  assert.equal((await app.inject({ url: '/api/admin/orders/to-make' })).statusCode, 401)
})
