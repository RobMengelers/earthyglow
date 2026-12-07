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

test('dispatch supports emailing and marking as sent without email', async (t) => {
  let emails = 0
  t.mock.method(globalThis, 'fetch', async () => {
    emails++
    return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 })
  })
  let order: Record<string, unknown> = {
    id: 'order-1', orderNumber: 'EG-1', fulfillmentStatus: 'open',
    carrier: null, trackingCode: null, fulfillmentEmailSentAt: null,
    stockDeductedAt: null, stockDeductions: [],
    customer: { firstName: 'Robin', email: 'robin@example.com' },
    items: [{ productId: 'candle', variantId: null, colorId: 'pink', quantity: 2 }],
  }
  const writes: Record<string, unknown>[] = []
  const shelf: Record<string, number> = {}
  const restore: (() => void)[] = []
  const stub = (target: object, key: string, impl: unknown) => {
    const original = Reflect.get(target, key)
    Reflect.set(target, key, impl)
    restore.push(() => { Reflect.set(target, key, original) })
  }
  t.after(() => { for (const undo of restore) undo() })
  stub(prisma, '$transaction', async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma))
  // The lookup before the write stays as the test started, as before; the
  // inventory reads the live row.
  const initial = order
  stub(prisma.order, 'findUnique', async () => initial)
  stub(prisma.order, 'findUniqueOrThrow', async () => structuredClone(order))
  stub(prisma.order, 'update', async ({ data }: { data: Record<string, unknown> }) => {
    // The inventory snapshot is its own write; count only the dispatch ones.
    if (!('stockDeductions' in data)) writes.push(data)
    order = { ...order, ...data }
    return order
  })
  stub(prisma.productStock, 'upsert', async ({ where, create, update }: {
    where: { productId_variantId_colorId: Record<string, string> }
    create: { quantity: number }
    update: { quantity: { decrement: number } }
  }) => {
    const k = Object.values(where.productId_variantId_colorId).join('|')
    shelf[k] = k in shelf ? shelf[k] - update.quantity.decrement : create.quantity
  })
  const app = Fastify()
  t.after(() => app.close())
  await app.register(adminRoutes)
  const login = await app.inject({ method: 'POST', url: '/api/admin/login', payload: { username: 'naomi', password: 'hunter2' } })
  const dispatch = (payload: Record<string, unknown>) => app.inject({
    method: 'PATCH', url: '/api/admin/orders/order-1/fulfillment',
    headers: { authorization: `Bearer ${login.json().token}` },
    payload: { status: 'processed', ...payload },
  })

  for (const details of [{}, { carrier: 'DHL', trackingCode: 'ignored' }]) {
    const response = await dispatch({ ...details, skipEmail: true })
    assert.equal(response.statusCode, 200)
    assert.equal(response.json().fulfillmentStatus, 'processed')
    assert.ok(response.json().fulfilledAt)
    assert.equal(response.json().carrier, null)
    assert.equal(response.json().trackingCode, null)
    assert.equal(response.json().fulfillmentEmailSentAt, null)
  }
  assert.equal(emails, 0)
  assert.equal(writes.length, 2)

  for (const payload of [{}, { carrier: 'UPS', trackingCode: '123' }, { carrier: 'DHL', trackingCode: ' ' }, { skipEmail: 'true' }]) {
    assert.equal((await dispatch(payload)).statusCode, 400)
  }
  assert.equal(writes.length, 2)

  for (const carrier of ['PostNL', 'DHL']) {
    const response = await dispatch({ carrier, trackingCode: ' 123 ', skipEmail: false })
    assert.equal(response.statusCode, 200)
    assert.equal(response.json().trackingCode, '123')
  }
  assert.equal(emails, 2)
  assert.ok(writes.at(-1)?.fulfillmentEmailSentAt instanceof Date)
  // Sent four times over, the products came off the inventory once.
  assert.deepEqual(shelf, { 'candle||pink': -2 })

  const reopened = await app.inject({
    method: 'PATCH', url: '/api/admin/orders/order-1/fulfillment',
    headers: { authorization: `Bearer ${login.json().token}` },
    payload: { status: 'open' },
  })
  assert.equal(reopened.statusCode, 200)
  assert.deepEqual(shelf, { 'candle||pink': 0 })
})
