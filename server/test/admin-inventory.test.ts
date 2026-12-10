import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test'
process.env.MOLLIE_API_KEY = ''
process.env.RESEND_API_KEY = ''
process.env.ADMIN_USERNAME = 'naomi'
process.env.ADMIN_PASSWORD = 'hunter2'
process.env.NODE_ENV = 'test'

const { prisma } = await import('../src/prisma.js')
const { adminRoutes } = await import('../src/routes/admin.js')

function stubInventory(t: { after: (fn: () => void) => void }) {
  const restore: (() => void)[] = []
  const stub = (target: object, key: string, impl: unknown) => {
    const original = Reflect.get(target, key)
    Reflect.set(target, key, impl)
    restore.push(() => { Reflect.set(target, key, original) })
  }
  t.after(() => { for (const undo of restore) undo() })
  const state = {
    shelf: { 'pillar|small|pink': 3 } as Record<string, number>,
    materials: { wax: { id: 'wax', name: 'Soy wax', unit: 'kg', quantity: 1 }, wick: { id: 'wick', name: 'Wick', unit: 'pcs', quantity: 2 } } as Record<string, { id: string; name: string; unit: string; quantity: number }>,
  }
  const recipes = [
    { productId: 'pillar', variantId: null, colorId: null, ingredients: [{ materialId: 'wax', amount: 0.25 }, { materialId: 'wick', amount: 1 }] },
  ]
  stub(prisma, '$transaction', async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma))
  stub(prisma.product, 'findMany', async () => [
    { id: 'pillar', name: 'Pillar', variants: [{ id: 'small', label: 'Small' }, { id: 'large', label: 'Large' }], colors: [{ id: 'pink', label: 'Pink' }] },
    { id: 'melt', name: 'Wax melt', variants: [], colors: [] },
  ])
  stub(prisma.productStock, 'findMany', async () => Object.entries(state.shelf).map(([key, quantity]) => {
    const [productId, variantId, colorId] = key.split('|')
    return { productId, variantId, colorId, quantity }
  }))
  stub(prisma.recipe, 'findMany', async () => recipes.map((recipe) => ({
    ...recipe,
    ingredients: recipe.ingredients.map((ingredient) => ({ ...ingredient, material: state.materials[ingredient.materialId] })),
  })))
  stub(prisma.productStock, 'upsert', async ({ where, create, update }: {
    where: { productId_variantId_colorId: Record<string, string> }
    create: { quantity: number }
    update: { quantity: { increment: number } }
  }) => {
    const k = Object.values(where.productId_variantId_colorId).join('|')
    state.shelf[k] = k in state.shelf ? state.shelf[k] + update.quantity.increment : create.quantity
  })
  stub(prisma.material, 'updateMany', async ({ where, data }: { where: { id: string }; data: { quantity: { decrement: number } } }) => {
    state.materials[where.id].quantity -= data.quantity.decrement
  })
  // The catalog check of the adjust route.
  stub(prisma.product, 'findUnique', async ({ where }: { where: { id: string } }) => where.id === 'pillar'
    ? { id: 'pillar', name: 'Pillar', active: true, _count: { variants: 2, colors: 1 } }
    : null)
  stub(prisma.productVariant, 'findFirst', async ({ where }: { where: { id: string } }) => where.id === 'small' ? { id: 'small', label: 'Small' } : null)
  stub(prisma.productColor, 'findFirst', async () => ({ id: 'pink', label: 'Pink' }))
  return state
}

async function authedApp(t: { after: (fn: () => void) => void }) {
  const app = Fastify()
  await app.register(adminRoutes)
  t.after(() => app.close())
  const login = await app.inject({ method: 'POST', url: '/api/admin/login', payload: { username: 'naomi', password: 'hunter2' } })
  return { app, headers: { authorization: `Bearer ${login.json().token}` } }
}

test('the inventory lists every version with its stock and what the materials can still make', async (t) => {
  stubInventory(t)
  const { app, headers } = await authedApp(t)
  const response = await app.inject({ method: 'GET', url: '/api/admin/inventory', headers })
  assert.equal(response.statusCode, 200)
  const [pillar, melt] = response.json().products
  assert.deepEqual(pillar.versions.map((v: { label: string; stock: number; canMake: number; limitedBy: string }) => [v.label, v.stock, v.canMake, v.limitedBy]), [
    ['Small · Pink', 3, 2, 'Wick'],
    ['Large · Pink', 0, 2, 'Wick'],
  ])
  assert.deepEqual(melt.versions, [{ variantId: '', colorId: '', label: '', stock: 0, canMake: null, limitedBy: null }])
})

test('+ adds one to the shelf and takes the recipe from the materials; − reverses it', async (t) => {
  const state = stubInventory(t)
  const { app, headers } = await authedApp(t)
  const adjust = (delta: number) => app.inject({
    method: 'POST', url: '/api/admin/inventory/adjust', headers,
    payload: { productId: 'pillar', variantId: 'small', colorId: 'pink', delta },
  })
  const plus = await adjust(1)
  assert.equal(plus.statusCode, 200)
  assert.equal(state.shelf['pillar|small|pink'], 4)
  assert.equal(state.materials.wax.quantity, 0.75)
  assert.equal(state.materials.wick.quantity, 1)
  assert.equal(plus.json().products[0].versions[0].canMake, 1)

  await adjust(-1)
  await adjust(-1)
  assert.equal(state.shelf['pillar|small|pink'], 2)
  assert.equal(state.materials.wax.quantity, 1.25)
  assert.equal(state.materials.wick.quantity, 3)
})

test('with useMaterials off, + and − change only the shelf count', async (t) => {
  const state = stubInventory(t)
  const { app, headers } = await authedApp(t)
  const adjust = (delta: number) => app.inject({
    method: 'POST', url: '/api/admin/inventory/adjust', headers,
    payload: { productId: 'pillar', variantId: 'small', colorId: 'pink', delta, useMaterials: false },
  })
  const wax = state.materials.wax.quantity
  const wick = state.materials.wick.quantity
  assert.equal((await adjust(2)).statusCode, 200)
  assert.equal(state.shelf['pillar|small|pink'], 5)
  await adjust(-4)
  assert.equal(state.shelf['pillar|small|pink'], 1)
  assert.equal(state.materials.wax.quantity, wax)
  assert.equal(state.materials.wick.quantity, wick)
})

test('adjusting refuses unknown versions, zero and non-whole changes', async (t) => {
  const state = stubInventory(t)
  const { app, headers } = await authedApp(t)
  for (const payload of [
    { productId: 'nope', delta: 1 },
    { productId: 'pillar', variantId: 'huge', colorId: 'pink', delta: 1 },
    { productId: 'pillar', colorId: 'pink', delta: 1 },
    { productId: 'pillar', variantId: 'small', colorId: 'pink', delta: 0 },
    { productId: 'pillar', variantId: 'small', colorId: 'pink', delta: 1.5 },
  ]) {
    const response = await app.inject({ method: 'POST', url: '/api/admin/inventory/adjust', headers, payload })
    assert.equal(response.statusCode, 400, JSON.stringify(payload))
  }
  assert.deepEqual(state.shelf, { 'pillar|small|pink': 3 })
})

test('the inventory requires an admin token', async (t) => {
  stubInventory(t)
  const { app } = await authedApp(t)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/inventory' })).statusCode, 401)
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/inventory/adjust', payload: { productId: 'pillar', delta: 1 } })).statusCode, 401)
})
