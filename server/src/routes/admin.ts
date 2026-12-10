import { addCustomMaterialUsage, applyMaterialUsage, recipeMaterialUsage, type CustomMaterial } from '../material-stock.js'
import { adjustProductStock, moveProductStock, syncOrderStock, type StockLine } from '../product-stock.js'
import { Prisma, type OrderStatus } from '@prisma/client'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { gzipSync, gunzipSync } from 'node:zlib'
import { z } from 'zod'
import {
  adminJwtSecret,
  secureEqual,
  signAdminToken,
  verifyAdminToken,
} from '../admin-auth.js'
import { env } from '../env.js'
import { archiveInvoiceForOrder, MISSING_DETAIL, sendFulfillmentEmail, sendOrderInvoice, sendRefundEmail } from '../email.js'
import { refundPayment } from '../mollie.js'
import { createOrderNumber } from '../order-number.js'
import { prisma } from '../prisma.js'
import { LOCALES } from '../i18n.js'

const ORDER_STATUSES: OrderStatus[] = [
  'pending',
  'paid',
  'failed',
  'expired',
  'canceled',
  'refunded',
]

type SoldItemStatus = 'ready' | 'missing' | 'no-cost' | 'custom'

type SoldItem = {
  productId: string
  name: string
  quantity: number
  recipeStatus: SoldItemStatus
}

// A sale made in person. Every customer detail is optional: blanks become "-"
// in the non-nullable text columns (and NULL for email, which is unique), so a
// cash sale at a market stall needs nothing but a product and a price.
// The unit price is admin-editable on purpose — a trade or market price is a
// legitimate thing to record — but the product name and variant always come
// from the database so an invoice can never carry a bogus line.
const dashIfBlank = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value && value.length > 0 ? value : MISSING_DETAIL))

// An empty string is treated as "not given" rather than an invalid address, so
// a form that posts empty fields does not bounce off the API.
const optionalEmail = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim().length === 0 ? undefined : value,
  // Trim first, then validate: `z.email()` checks the value as it arrives, so
  // a pasted address with stray spaces would otherwise be rejected.
  z.string().trim().max(254).pipe(z.email()).optional(),
)

const manualOrderSchema = z.object({
  pricesIncludeVat: z.boolean().default(true),
  date: z.iso.date().optional(),
  // `.prefault` keeps the whole object optional while still running the blank
  // handling above, so `{ customer: {} }`, `{ customer: {} }` omitted entirely
  // and a fully filled object all end up valid.
  customer: z
    .object({
      firstName: dashIfBlank(80),
      lastName: dashIfBlank(80),
      email: optionalEmail,
      phone: z.string().trim().max(30).optional(),
    })
    .prefault({}),
  shipping: z
    .object({
      address: dashIfBlank(200),
      postalCode: dashIfBlank(20),
      city: dashIfBlank(80),
      country: dashIfBlank(100),
    })
    .prefault({}),
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1).max(100).optional(),
        name: z.string().trim().min(1).max(200).optional(),
        variantId: z.string().trim().min(1).max(80).optional(),
        colorId: z.string().trim().min(1).max(80).optional(),
        unitPriceCents: z.number().int().min(0).max(1_000_000),
        quantity: z.number().int().min(1).max(99),
      }).refine((item) => Boolean(item.productId) !== Boolean(item.name), "Choose a product or enter a custom item name")
        .refine((item) => Boolean(item.productId) || (!item.variantId && !item.colorId), "Custom items cannot have catalog options"),
    )
    .min(1)
    .max(50),
  notes: z.string().trim().max(500).optional().default(''),
  sendInvoiceEmail: z.boolean().optional().default(false),
  // The language of the invoice and emails. Sales recorded by hand are mostly
  // made in the Netherlands, so Dutch unless chosen otherwise.
  locale: z.enum(LOCALES).optional().default('nl'),
})

// Checks a catalog line against the database. The name, variant and colour
// always come from there, never from the form.
async function resolveCatalogLine(productId: string, variantId?: string, colorId?: string) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: {
      id: true,
      name: true,
      active: true,
      _count: { select: { variants: true, colors: true } },
    },
  })
  if (!product || !product.active) return { error: `Product "${productId}" is not available` }
  if (product._count.variants > 0 && !variantId) return { error: `Please choose an option for "${product.name}"` }
  const variant = variantId
    ? await prisma.productVariant.findFirst({ where: { id: variantId, productId: product.id, active: true } })
    : null
  if (variantId && !variant) return { error: `Variant for "${product.name}" is not available` }
  if (product._count.colors > 0 && !colorId) return { error: `Please choose a colour for "${product.name}"` }
  const color = colorId
    ? await prisma.productColor.findFirst({ where: { id: colorId, productId: product.id, active: true } })
    : null
  if (colorId && !color) return { error: `Colour for "${product.name}" is not available` }
  return {
    productId: product.id,
    name: product.name,
    variantId: variantId ?? null,
    variantLabel: variant?.label ?? null,
    colorId: colorId ?? null,
    colorLabel: color?.label ?? null,
  }
}

const testerOrderSchema = z.object({
  date: z.iso.date(),
  description: z.string().trim().min(1, 'Describe what the products were used for').max(1000),
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1).max(100).optional(),
        name: z.string().trim().min(1).max(200).optional(),
        variantId: z.string().trim().min(1).max(80).optional(),
        colorId: z.string().trim().min(1).max(80).optional(),
        quantity: z.number().int().min(1).max(99),
        // What one custom item used, since it has no recipe to deduct by.
        materials: z
          .array(z.object({
            materialId: z.string().trim().min(1).max(80),
            amount: z.number().positive('Material amounts must be more than 0').max(100000),
          }))
          .max(30)
          .optional(),
      }).refine((item) => Boolean(item.productId) !== Boolean(item.name), 'Choose a product or enter a custom item name')
        .refine((item) => Boolean(item.productId) || (!item.variantId && !item.colorId), 'Custom items cannot have catalog options')
        .refine((item) => !item.productId || !item.materials?.length, 'Only custom items list their own materials'),
    )
    .min(1)
    .max(50),
})

const TESTER_ITEMS = { items: { orderBy: { position: 'asc' as const } } }

type RecipeCost = { productId: string; variantId: string | null; colorId: string | null; costCents: number | null }

// Best match first: exact combination, then variant, then color, then the
// product default.
function matchingRecipes(
  recipes: RecipeCost[],
  sale: { productId: string; variantId: string | null; colorId: string | null },
) {
  return recipes
    .filter(recipe => recipe.productId === sale.productId &&
      (!recipe.variantId || recipe.variantId === sale.variantId) &&
      (!recipe.colorId || recipe.colorId === sale.colorId))
    .sort((a, b) => (Number(!!b.variantId) * 2 + Number(!!b.colorId)) - (Number(!!a.variantId) * 2 + Number(!!a.colorId)))
}

const DAY_MS = 24 * 60 * 60 * 1000

// The overview graphs show days for a month, weeks counted from the first day
// for a quarter, and months for a year. Buckets use the same UTC windows as the
// overview totals, so the bars add up to the cards.
function chartBuckets(period: 'month' | 'quarter' | 'year', start: Date, end: Date) {
  const starts: Date[] = []
  if (period === 'year') {
    for (let month = 0; month < 12; month++) starts.push(new Date(Date.UTC(start.getUTCFullYear(), month, 1)))
  } else {
    const step = period === 'quarter' ? 7 * DAY_MS : DAY_MS
    for (let time = start.getTime(); time < end.getTime(); time += step) starts.push(new Date(time))
  }
  const indexOf = (date: Date) => {
    if (period === 'year') return date.getUTCMonth()
    return Math.floor((date.getTime() - start.getTime()) / (period === 'quarter' ? 7 * DAY_MS : DAY_MS))
  }
  return {
    unit: period === 'year' ? 'month' as const : period === 'quarter' ? 'week' as const : 'day' as const,
    indexOf,
    points: starts.map((date) => ({
      start: date.toISOString().slice(0, 10),
      revenueCents: 0,
      netRevenueCents: 0,
      expensesCents: 0,
      productionCostCents: 0,
    })),
  }
}

// The shop prices everything VAT-inclusive at 21% (see the invoice), so a
// purchase's receipt total is split exactly the way invoices are: net is what
// is left after pulling the included VAT out of the gross price.
const VAT_INCLUSIVE_RATE_21 = 121
export function includedVatSplit(costCents: number): {
  netCents: number
  vatCents: number
} {
  const netCents = Math.round((costCents * 100) / VAT_INCLUSIVE_RATE_21)
  return { netCents, vatCents: costCents - netCents }
}

// Purchases arrive as a JSON form; cost is the number typed by the admin (with
// a comma or a dot as the decimal separator) and is parsed into cents server
// side so a malformed value can never pollute the books.
const purchaseFieldsSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose the date it was bought'),
  description: z.string().trim().min(1, 'Describe what you bought').max(300),
  cost: z.string().regex(/^\d{1,7}([,.]\d{1,2})?$/, 'Enter the total cost in euros, e.g. 24,50'),
})

// A coupon code the shop hands out. The type decides what it does: free
// shipping, a percentage off the subtotal or a fixed amount off. `maxUses`
// makes it a one-time code and `expiresAt` gives it an end date.
const couponSchema = z.object({
  code: z.string().trim().min(1, 'Enter the code').max(40),
  description: z.string().trim().max(200).optional(),
  type: z.enum(['free_shipping', 'percent', 'fixed_amount']),
  percentOff: z.number().int().min(1).max(100).optional(),
  amountOffCents: z.number().int().min(1).optional(),
  maxUses: z.number().int().min(1).max(100000).optional(),
  expiresAt: z.string().trim().max(40).optional(),
})

// Materials and recipes. Amounts arrive as strings (comma or dot decimal) so
// the forms can mirror how the shop speaks about them: "2,5 kg wax".
const materialCreateSchema = z.object({
  name: z.string().trim().min(1, 'Name the material').max(80),
  unit: z.string().trim().min(1, 'Give the unit, e.g. kg or g').max(12),
  quantity: z
    .string()
    .trim()
    .regex(/^\d{1,5}([,.]\d{1,3})?$/, 'Enter the amount on hand, e.g. 5 or 2,5'),
})

const materialStockSchema = z.object({
  amount: z
    .string()
    .trim()
    .regex(/^-?\d{1,5}([,.]\d{1,3})?$/, 'Enter the amount to add, e.g. 2,5'),
})

const recipeCreateSchema = z.object({
  variantId: z.string().trim().min(1).max(100).nullable().optional(),
  colorId: z.string().trim().min(1).max(100).nullable().optional(),
  cost: purchaseFieldsSchema.shape.cost.optional(),
  productId: z.string().trim().min(1, 'Choose the product this recipe makes').max(100),
  ingredients: z
    .array(
      z.object({
        materialId: z.string().trim().min(1),
        amount: z.string().trim().regex(/^\d{1,5}([,.]\d{1,3})?$/, 'Enter how much the recipe uses, e.g. 0,05'),
      }),
    )
    .min(1, 'Add at least one material to the recipe')
    .max(20),
  fields: z
    .array(
      z.object({
        label: z.string().trim().min(1, 'Name the field').max(60),
        value: z.string().trim().min(1, 'Fill in the value').max(300),
      }),
    )
    .max(20)
    .optional()
    .default([]),
})

function parseDecimal(value: string): number | null {
  const parsed = Number.parseFloat(value.replace(',', '.'))
  return Number.isFinite(parsed) ? parsed : null
}

// How many recipes' worth of a product the leftover stock can still make for
// one ingredient. The 1e-9 absorbs the binary float dust a division like
// 2,5 / 0,05 leaves behind, so "exactly 50" is not cut down to 49.
function possibleUnits(quantity: number, amount: number): number {
  if (!(amount > 0)) return 0
  return Math.max(0, Math.floor((quantity + 1e-9) / amount))
}

type RecipeWithRelations = {
  variantId: string | null
  colorId: string | null
  costCents: number | null
  id: string
  product: { id: string; name: string }
  ingredients: {
    materialId: string
    amount: number
    material: { id: string; name: string; unit: string; quantity: number }
  }[]
  fields: { label: string; value: string }[]
}

// A recipe is only makeable while every ingredient it uses still has stock;
// the tightest ingredient decides how many of the product remain possible.
function serializeRecipe(recipe: RecipeWithRelations) {
  const ingredients = recipe.ingredients.map((ingredient) => ({
    materialId: ingredient.materialId,
    amount: ingredient.amount,
    material: ingredient.material,
    possibleUnits: possibleUnits(ingredient.material.quantity, ingredient.amount),
  }))
  return {
    id: recipe.id,
    costCents: recipe.costCents,
    variantId: recipe.variantId ?? null,
    colorId: recipe.colorId ?? null,
    product: recipe.product,
    ingredients,
    fields: recipe.fields.map((field) => ({ label: field.label, value: field.value })),
    possibleUnits:
      ingredients.length === 0
        ? 0
        : Math.min(...ingredients.map((ingredient) => ingredient.possibleUnits)),
  }
}

// Null is unlimited, 0 is sold out.
const shopStockSchema = z.object({
  shopStock: z.number().int('Enter a whole number').min(0, 'Stock cannot be negative').max(100000).nullable(),
})

const inventoryAdjustSchema = z.object({
  productId: z.string().min(1),
  variantId: z.string().optional().default(''),
  colorId: z.string().optional().default(''),
  delta: z.number().int().refine((delta) => delta !== 0 && Math.abs(delta) <= 1000, 'Change the stock by 1 to 1000'),
  useMaterials: z.boolean().optional().default(true),
})

// Picks the recipe a version is made with: exact, then size, then colour, then
// the product default (the same precedence as recipeMaterialUsage).
function versionRecipe<T extends { productId: string; variantId: string | null; colorId: string | null }>(
  recipes: T[], productId: string, variantId: string, colorId: string,
): T | undefined {
  return recipes
    .filter((recipe) => recipe.productId === productId &&
      (!recipe.variantId || recipe.variantId === variantId) &&
      (!recipe.colorId || recipe.colorId === colorId))
    .sort((a, b) => (Number(!!b.variantId) * 2 + Number(!!b.colorId)) - (Number(!!a.variantId) * 2 + Number(!!a.colorId)))[0]
}

async function loadInventory() {
  const [products, stock, recipes] = await Promise.all([
    prisma.product.findMany({
      where: { active: true },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        variants: { where: { active: true }, orderBy: [{ priceCents: 'asc' }, { id: 'asc' }], select: { id: true, label: true } },
        colors: { where: { active: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, label: true } },
      },
    }),
    prisma.productStock.findMany(),
    prisma.recipe.findMany({
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      select: { productId: true, variantId: true, colorId: true, ingredients: { include: { material: true } } },
    }),
  ])
  const onShelf = new Map(stock.map((row) => [`${row.productId}|${row.variantId}|${row.colorId}`, row.quantity]))
  return {
    products: products.map((product) => {
      const sizes = product.variants.length ? product.variants : [{ id: '', label: '' }]
      const colors = product.colors.length ? product.colors : [{ id: '', label: '' }]
      const versions = sizes.flatMap((size) => colors.map((color) => {
        const recipe = versionRecipe(recipes, product.id, size.id, color.id)
        // The tightest ingredient decides how many more can be made.
        const limits = (recipe?.ingredients ?? []).map((ingredient) => ({
          material: ingredient.material.name,
          units: possibleUnits(ingredient.material.quantity, ingredient.amount),
        }))
        const tightest = limits.length ? limits.reduce((low, limit) => (limit.units < low.units ? limit : low)) : null
        return {
          variantId: size.id,
          colorId: color.id,
          label: [size.label, color.label].filter(Boolean).join(' · '),
          stock: onShelf.get(`${product.id}|${size.id}|${color.id}`) ?? 0,
          canMake: tightest ? tightest.units : null,
          limitedBy: tightest?.material ?? null,
        }
      }))
      return { id: product.id, name: product.name, versions }
    }),
  }
}

const RECIPE_INCLUDE = {
  product: { select: { id: true, name: true } },
  ingredients: { include: { material: true } },
  fields: { orderBy: { id: 'asc' as const } },
}

// Both creating and editing a recipe validate the same shape: the product must
// exist, every ingredient must point at a material that still exists and use a
// positive amount. Returns the normalised rows the write needs.
type RecipeWriteData = {
  productId: string
  ingredients: { materialId: string; amount: number }[]
  fields: { label: string; value: string }[]
}

async function buildRecipeWriteData(
  input: z.infer<typeof recipeCreateSchema>,
): Promise<{ data: RecipeWriteData } | { error: string }> {
  const product = await prisma.product.findUnique({
    where: { id: input.productId },
    select: { id: true },
  })
  if (!product) return { error: 'That product no longer exists' }

  if (input.variantId && !await prisma.productVariant.findFirst({ where: { id: input.variantId, productId: input.productId } })) return { error: 'Choose a variant belonging to this product' }
  if (input.colorId && !await prisma.productColor.findFirst({ where: { id: input.colorId, productId: input.productId } })) return { error: 'Choose a color belonging to this product' }
  if (new Set(input.ingredients.map(line => line.materialId)).size !== input.ingredients.length) return { error: 'Use one line per material; combine its amounts' }

  const materials = await prisma.material.findMany({
    where: { id: { in: input.ingredients.map((line) => line.materialId) } },
    select: { id: true, name: true },
  })
  const byId = new Map(materials.map((material) => [material.id, material]))

  const ingredients = []
  for (const line of input.ingredients) {
    const material = byId.get(line.materialId)
    if (!material) return { error: 'That material no longer exists' }
    const amount = parseDecimal(line.amount)
    if (amount === null || amount <= 0) {
      return {
        error: `Enter how much ${material.name.toLowerCase()} the recipe uses, e.g. 0,05`,
      }
    }
    ingredients.push({ materialId: material.id, amount })
  }

  return {
    data: {
      productId: product.id,
      ingredients,
      fields: input.fields.map((field) => ({
        label: field.label,
        value: field.value,
      })),
    },
  }
}

const purchaseDocumentSchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.string().trim().max(120).default('application/octet-stream'),
  // Base64 of the uploaded file. The cap keeps a single receipt/document
  // manageable (~15 MB of decoded bytes) without unbounded request bodies.
  data: z.string().min(1).max(20 * 1024 * 1024)
    .refine((value) => Buffer.from(value, 'base64').toString('base64') === value, 'Invalid document encoding'),
})

const purchaseAttachmentsSchema = z.object({
  documents: z.array(purchaseDocumentSchema).max(20).default([]),
  removeDocumentIds: z.array(z.string().min(1)).max(100).default([]),
}).refine(
  (input) => input.documents.reduce((sum, doc) => sum + Buffer.from(doc.data, 'base64').length, 0) <= 30 * 1024 * 1024,
  'Documents must total 30 MB or less per save',
)

const purchaseDocumentsInclude = {
  documents: {
    select: { id: true, name: true, mime: true },
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
  },
}

function documentCreates(documents: z.infer<typeof purchaseDocumentSchema>[]) {
  return documents.map((doc) => ({
    name: safeFileName(doc.name),
    mime: doc.type,
    bytes: Buffer.from(doc.data, 'base64'),
  }))
}

function eurosToCents(value: string): number | null {
  const normalized = value.replace(',', '.')
  const parsed = Number.parseFloat(normalized)
  if (!Number.isFinite(parsed)) return null
  return Math.round(parsed * 100)
}

// A calendar date entered on the form, anchored at midday UTC so converting to
// local dates never shifts it onto the previous or next day.
function dateBoughtFromForm(value: string): Date {
  return new Date(`${value}T12:00:00.000Z`)
}

// Filenames come from the browser and could carry quotes, path separators or
// other bytes that are unsafe in a Content-Disposition header.
function safeFileName(name: string): string {
  const cleaned = Array.from(name.trim())
    .filter(
      (char) =>
        char.charCodeAt(0) >= 32 &&
        char !== '"' &&
        char !== '\\' &&
        char !== '/',
    )
    .join('')
    .replace(/\s+/g, ' ')
  return cleaned.length > 0 ? cleaned.slice(0, 120) : 'document'
}

const COMPANY_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024
const COMPANY_DOCUMENT_MAX_BATCH_BYTES = 25 * 1024 * 1024
const COMPANY_DOCUMENT_STORAGE_LIMIT_BYTES = 250 * 1024 * 1024

const companyDocumentSchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.string().trim().max(120).default('application/octet-stream'),
  data: z.string().min(1).max(14 * 1024 * 1024)
    .refine((value) => Buffer.from(value, 'base64').toString('base64') === value, 'Invalid document encoding'),
})

const companyDocumentsSchema = z.object({
  documents: z.array(companyDocumentSchema).min(1).max(20),
}).refine(
  (input) => input.documents.every(
    (doc) => Buffer.from(doc.data, 'base64').length <= COMPANY_DOCUMENT_MAX_BYTES,
  ),
  `Each document must be ${COMPANY_DOCUMENT_MAX_BYTES / 1024 / 1024} MB or less`,
).refine(
  (input) => input.documents.reduce(
    (sum, doc) => sum + Buffer.from(doc.data, 'base64').length,
    0,
  ) <= COMPANY_DOCUMENT_MAX_BATCH_BYTES,
  `Documents must total ${COMPANY_DOCUMENT_MAX_BATCH_BYTES / 1024 / 1024} MB or less per upload`,
)

const companyDocumentSelect = {
  id: true,
  name: true,
  mime: true,
  sizeBytes: true,
  storedBytes: true,
  compressed: true,
  createdAt: true,
} as const

function prepareCompanyDocument(document: z.infer<typeof companyDocumentSchema>) {
  const bytes = Buffer.from(document.data, 'base64')
  const zipped = gzipSync(bytes, { level: 9 })
  const compressed = zipped.length < bytes.length
  return {
    name: safeFileName(document.name),
    mime: document.type,
    bytes: compressed ? zipped : bytes,
    sizeBytes: bytes.length,
    storedBytes: compressed ? zipped.length : bytes.length,
    compressed,
  }
}

export async function adminRoutes(app: FastifyInstance) {
  // Admin auth is only available when an ADMIN_PASSWORD is configured.
  const enabled = env.ADMIN_PASSWORD.length > 0

  app.post(
    '/api/admin/login',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!enabled) {
        return reply.code(404).send({ error: 'Not found' })
      }

      const body = request.body as { username?: unknown; password?: unknown }
      const username = typeof body?.username === 'string' ? body.username : ''
      const password = typeof body?.password === 'string' ? body.password : ''

      if (
        !secureEqual(username, env.ADMIN_USERNAME) ||
        !secureEqual(password, env.ADMIN_PASSWORD)
      ) {
        return reply.code(401).send({ error: 'Invalid credentials' })
      }

      const secret = adminJwtSecret(env.ADMIN_USERNAME, env.ADMIN_PASSWORD)
      return reply.send({
        token: signAdminToken(secret),
        expiresIn: 12 * 60 * 60,
      })
    },
  )

  async function requireAdmin(request: FastifyRequest, reply: FastifyReply) {
    const header = request.headers.authorization
    const token = header?.startsWith('Bearer ') ? header.slice(7) : ''
    if (
      !enabled ||
      !token ||
      !verifyAdminToken(
        token,
        adminJwtSecret(env.ADMIN_USERNAME, env.ADMIN_PASSWORD),
      )
    ) {
      return reply.code(401).send({ error: 'Unauthorized' })
    }
    return undefined
  }

  app.get(
    '/api/admin/session',
    { preHandler: requireAdmin },
    async () => ({ ok: true }),
  )

  // Products used for testing or filming. These consume materials like a sale
  // does, but stay out of orders, revenue and invoices.
  const saveTesterOrder = async (request: FastifyRequest, reply: FastifyReply) => {
    const id = (request.params as { id?: string }).id
    const parsed = testerOrderSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid tester order' })
    }
    const { date, description, items } = parsed.data

    // Custom items can only use materials that exist, or the stock change
    // would silently go nowhere.
    const customMaterialIds = [...new Set(items.flatMap((item) => (item.materials ?? []).map((m) => m.materialId)))]
    if (customMaterialIds.length > 0) {
      const found = await prisma.material.count({ where: { id: { in: customMaterialIds } } })
      if (found !== customMaterialIds.length) {
        return reply.code(400).send({ error: 'One of the chosen materials no longer exists' })
      }
    }

    const lines: Prisma.TesterOrderItemCreateManyTesterOrderInput[] = []
    const customLines: { quantity: number; materials: CustomMaterial[] }[] = []
    for (const item of items) {
      if (!item.productId) {
        const materials = item.materials ?? []
        lines.push({ productId: 'custom', name: item.name!, quantity: item.quantity, position: lines.length, materials })
        customLines.push({ quantity: item.quantity, materials })
        continue
      }
      const resolved = await resolveCatalogLine(item.productId, item.variantId, item.colorId)
      if ('error' in resolved) return reply.code(400).send({ error: resolved.error })
      lines.push({ ...resolved, quantity: item.quantity, position: lines.length })
    }

    const data = { description, usedAt: new Date(`${date}T00:00:00.000Z`) }
    try {
      const tester = await prisma.$transaction(async (tx) => {
        // The write comes first: on an edit it locks the row, so the deductions
        // it returns cannot be reversed twice by a concurrent save.
        const saved = id
          ? await tx.testerOrder.update({ where: { id }, data: { ...data, items: { deleteMany: {}, create: lines } } })
          : await tx.testerOrder.create({ data: { ...data, items: { create: lines } } })
        const recipeUsage = await recipeMaterialUsage(tx, lines.map((line) => ({
          productId: line.productId, variantId: line.variantId ?? null, colorId: line.colorId ?? null, quantity: line.quantity,
        })))
        const usage = addCustomMaterialUsage(recipeUsage, customLines)
        await applyMaterialUsage(tx, saved.materialDeductions as Record<string, number>, usage)
        return tx.testerOrder.update({ where: { id: saved.id }, data: { materialDeductions: usage }, include: TESTER_ITEMS })
      })
      return { tester }
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        return reply.code(404).send({ error: 'Tester order not found' })
      }
      request.log.error({ error }, 'Could not save tester order')
      return reply.code(500).send({ error: 'Could not save the tester order' })
    }
  }

  app.get('/api/admin/testers', { preHandler: requireAdmin }, async () => {
    const testers = await prisma.testerOrder.findMany({
      orderBy: [{ usedAt: 'desc' }, { createdAt: 'desc' }],
      include: TESTER_ITEMS,
    })
    const materialIds = [...new Set(testers.flatMap((tester) => Object.keys(tester.materialDeductions as object)))]
    const materials = await prisma.material.findMany({
      where: { id: { in: materialIds } },
      select: { id: true, name: true, unit: true },
    })
    return {
      testers: testers.map((tester) => {
        const usage = tester.materialDeductions as Record<string, number>
        return {
          ...tester,
          materials: materials
            .filter((material) => usage[material.id])
            .map((material) => ({ ...material, amount: usage[material.id] })),
        }
      }),
    }
  })

  app.get('/api/admin/testers/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const tester = await prisma.testerOrder.findUnique({ where: { id }, include: TESTER_ITEMS })
    if (!tester) return reply.code(404).send({ error: 'Tester order not found' })
    return tester
  })

  app.post('/api/admin/testers', { preHandler: requireAdmin }, saveTesterOrder)
  app.put('/api/admin/testers/:id', { preHandler: requireAdmin }, saveTesterOrder)

  // Deleting a tester order gives its materials back.
  app.delete('/api/admin/testers/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    try {
      await prisma.$transaction(async (tx) => {
        const deleted = await tx.testerOrder.delete({ where: { id } })
        await applyMaterialUsage(tx, deleted.materialDeductions as Record<string, number>, {})
      })
      return { ok: true }
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        return reply.code(404).send({ error: 'Tester order not found' })
      }
      request.log.error({ error }, 'Could not delete tester order')
      return reply.code(500).send({ error: 'Could not delete the tester order' })
    }
  })

  // Records a sale made in person. The order is born paid (the money changed
  // hands in the shop) and its invoice PDF is archived immediately, so the
  // download button works without ever going through the email flow.
  app.get('/api/admin/orders/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const order = await prisma.order.findUnique({ where: { id }, omit: { invoicePdf: true }, include: { customer: true, items: { orderBy: { position: 'asc' } } } })
    if (!order) return reply.code(404).send({ error: 'Order not found' })
    return order
  })

  const saveManualOrder = async (request: FastifyRequest, reply: FastifyReply) => {
    const id = (request.params as { id?: string }).id
    const existing = id ? await prisma.order.findUnique({ where: { id }, omit: { invoicePdf: true } }) : null
    if (id && !existing) return reply.code(404).send({ error: 'Order not found' })
    if (existing && (!existing.isManual || existing.status !== 'paid')) {
      return reply.code(409).send({ error: 'Only paid custom orders can be edited' })
    }
    const parsed = manualOrderSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message ?? 'Invalid order' })
    }

    const { customer, shipping, items, notes, sendInvoiceEmail, date, pricesIncludeVat, locale } = parsed.data
    const orderDate = date ? new Date(date + 'T00:00:00.000Z') : new Date()

    const lines: Prisma.OrderItemCreateManyOrderInput[] = []
    for (const item of items) {
      if (!item.productId) {
        lines.push({ productId: 'custom', name: item.name!, variantId: null, variantLabel: null,
          colorId: null, colorLabel: null, unitPriceCents: item.unitPriceCents,
          quantity: item.quantity, lineTotalCents: item.unitPriceCents * item.quantity, position: lines.length })
        continue
      }
      const resolved = await resolveCatalogLine(item.productId, item.variantId, item.colorId)
      if ('error' in resolved) return reply.code(400).send({ error: resolved.error })
      // The admin's price wins (market/trade discount), but the name, variant
      // and colour are always the database's so the invoice stays truthful.
      const unitPriceCents = item.unitPriceCents
      lines.push({
        ...resolved,
        unitPriceCents,
        quantity: item.quantity,
        lineTotalCents: unitPriceCents * item.quantity,
        position: lines.length,
      })
    }

    // An in-person sale has no shipping: the customer is standing right there.
    const shippingCents = 0
    const subtotalCents = lines.reduce(
      (sum, line) => sum + line.lineTotalCents,
      0,
    )
    if (subtotalCents > 2_147_483_647) return reply.code(400).send({ error: 'Order total is too large' })
    const totalCents = subtotalCents
    if (totalCents > 2_147_483_647) return reply.code(400).send({ error: 'Order total is too large' })
    const orderNumber = createOrderNumber()
    const email = customer.email ? customer.email.toLowerCase() : null

    try {
      // Dedupe on email when there is one. Without an email there is nothing to
      // match on, so each walk-in gets its own customer row rather than
      // colliding on a shared placeholder.
      const dbCustomer = email
        ? await prisma.customer.upsert({
            where: { email },
            create: {
              email,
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
        : await prisma.customer.create({
            data: {
              email: null,
              firstName: customer.firstName,
              lastName: customer.lastName,
              phone: customer.phone || null,
            },
          })

      const data = {
          isManual: true,
          pricesIncludeVat,
          locale,
          customerId: dbCustomer.id,
          status: 'paid' as const,
          paidAt: orderDate,
          createdAt: orderDate,
          subtotalCents,
          shippingCents,
          totalCents,
          currency: 'EUR',
          address: shipping.address,
          postalCode: shipping.postalCode,
          city: shipping.city,
          country: shipping.country,
          notes: notes || null,
        }
      const selection = {
        omit: { invoicePdf: true as const },
        include: { customer: true as const, items: { orderBy: { position: 'asc' as const } } },
      }
      const order = await prisma.$transaction(async tx => {
        // Editing rewrites every line, so carry over the ticks of the lines
        // that are still on the order rather than resetting the admin's progress.
        if (id) {
          const lineKey = (line: { productId: string; name: string; variantId?: string | null; colorId?: string | null }) =>
            [line.productId, line.productId === 'custom' ? line.name : '', line.variantId ?? '', line.colorId ?? ''].join('|')
          const ticked = new Set(
            (await tx.orderItem.findMany({ where: { orderId: id, checked: true }, select: { productId: true, name: true, variantId: true, colorId: true } })).map(lineKey),
          )
          for (const line of lines) line.checked = ticked.has(lineKey(line))
        }
        const saved = id
          ? await tx.order.update({ where: { id }, data: { ...data, items: { deleteMany: {}, create: lines }, invoicePdf: null, invoiceSentAt: null }, ...selection })
          : await tx.order.create({
              data: { ...data, orderNumber, items: { create: lines } },
              // Keep the archived PDF bytes out of the response.
              ...selection,
            })

        // An edit to an order that was already sent moves the inventory to
        // its new lines. Materials are not touched: those went when the
        // products were added to the inventory.
        if (id) await syncOrderStock(tx, saved.id, { onlyIfDeducted: true })
        return saved
      })

      // Archive before replying so the row is downloadable the moment the admin
      // sees it. A failure here is logged but must not lose the order.
      let hasInvoicePdf = false
      try {
        hasInvoicePdf = (await archiveInvoiceForOrder(order.id)) !== null
      } catch (error) {
        request.log.error(
          { error, orderId: order.id },
          'Could not archive invoice for manual order',
        )
      }

      if (sendInvoiceEmail) {
        try {
          if (await sendOrderInvoice(order.orderNumber)) {
            const sentAt = new Date()
            await prisma.order.update({
              where: { id: order.id },
              data: { invoiceSentAt: sentAt },
            })
            return { order: { ...order, invoiceSentAt: sentAt }, hasInvoicePdf: true }
          }
        } catch (error) {
          request.log.error(
            { error, orderId: order.id },
            'Manual order saved but the invoice email failed',
          )
          return reply.code(502).send({
            error:
              'Order saved, but the invoice email could not be sent. Download the PDF and email it yourself.',
            order: { ...order, hasInvoicePdf },
          })
        }
      }

      return { order, hasInvoicePdf }
    } catch (error) {
      request.log.error({ error }, 'Could not create manual order')
      return reply.code(500).send({ error: 'Could not save the order' })
    }
  }
  app.post('/api/admin/orders', { preHandler: requireAdmin }, saveManualOrder)
  app.put('/api/admin/orders/:id', { preHandler: requireAdmin }, saveManualOrder)

  // Deleting a custom order removes it with its lines. If it was already sent,
  // its products go back on the inventory. Online orders stay: they belong to a
  // real payment (refund those).
  app.delete('/api/admin/orders/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    try {
      const outcome = await prisma.$transaction(async (tx) => {
        const order = await tx.order.findUnique({ where: { id }, select: { isManual: true } })
        if (!order) return 'missing' as const
        if (!order.isManual) return 'online' as const
        // The deleted row's own snapshot: a concurrent delete fails with P2025
        // instead of returning the products twice.
        const deleted = await tx.order.delete({ where: { id }, select: { stockDeductions: true } })
        await moveProductStock(tx, deleted.stockDeductions as StockLine[], [])
        return 'deleted' as const
      })
      if (outcome === 'missing') return reply.code(404).send({ error: 'Order not found' })
      if (outcome === 'online') return reply.code(409).send({ error: 'Only custom orders can be deleted' })
      return { ok: true }
    } catch (error) {
      // A second click can find the order already gone.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        return reply.code(404).send({ error: 'Order not found' })
      }
      request.log.error({ error, orderId: id }, 'Could not delete custom order')
      return reply.code(500).send({ error: 'Could not delete the order' })
    }
  })

  // The orders list is keyset-paginated so a shop that has grown past a few
  // hundred orders still loads a bounded page. Status, fulfilment and the free
  // text search are all applied in the database (the client only ever holds the
  // pages it has scrolled to). Ordering by (createdAt, id) is total, so the
  // opaque `nextCursor` (the last id on the page) always resumes cleanly.
  const ORDERS_PAGE_SIZE = 50
  const ORDERS_MAX_PAGE_SIZE = 100

  app.get(
    '/api/admin/orders',
    { preHandler: requireAdmin },
    async (request) => {
      const query = request.query as {
        status?: string
        q?: string
        fulfilment?: string
        cursor?: string
        limit?: string
      }

      const statusFilter =
        query.status && (ORDER_STATUSES as string[]).includes(query.status)
          ? (query.status as OrderStatus)
          : undefined
      const search = (query.q ?? '').trim()
      const onlyOpen = query.fulfilment === 'open'
      const onlyDone = query.fulfilment === 'processed'
      const parsedLimit = Number.parseInt(query.limit ?? '', 10)
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(Math.max(parsedLimit, 1), ORDERS_MAX_PAGE_SIZE)
        : ORDERS_PAGE_SIZE
      const cursor =
        typeof query.cursor === 'string' && query.cursor.length > 0
          ? query.cursor
          : undefined

      const where: Prisma.OrderWhereInput = {}
      if (onlyOpen) {
        // The fulfilment to-do is only meaningful for orders that were paid.
        where.status = 'paid'
        where.fulfillmentStatus = 'open'
      } else if (onlyDone) {
        // "Done" is everything that was marked sent, whatever happened after.
        where.fulfillmentStatus = 'processed'
      } else if (statusFilter) {
        where.status = statusFilter
      }
      if (search !== '') {
        where.OR = [
          { orderNumber: { contains: search, mode: 'insensitive' } },
          { city: { contains: search, mode: 'insensitive' } },
          {
            customer: {
              is: {
                OR: [
                  { firstName: { contains: search, mode: 'insensitive' } },
                  { lastName: { contains: search, mode: 'insensitive' } },
                  { email: { contains: search, mode: 'insensitive' } },
                ],
              },
            },
          },
        ]
      }

      const [counts, todoCount, doneCount, matched, paid, rows] = await Promise.all([
        prisma.order.groupBy({ by: ['status'], _count: true }),
        prisma.order.count({ where: { status: 'paid', fulfillmentStatus: 'open' } }),
        prisma.order.count({ where: { fulfillmentStatus: 'processed' } }),
        prisma.order.aggregate({ where, _count: true }),
        // "€X paid" in the header: the paid value of everything matching the
        // current filters, not just the page that happens to be loaded.
        prisma.order.aggregate({
          where: { AND: [where, { status: 'paid' }] },
          _sum: { totalCents: true },
        }),
        prisma.order.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          // One extra row tells us whether another page exists without a count.
          take: limit + 1,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          omit: { invoicePdf: true },
          include: {
            customer: true,
            items: { orderBy: [{ position: 'asc' }, { id: 'asc' }] },
          },
        }),
      ])

      const hasMore = rows.length > limit
      const page = hasMore ? rows.slice(0, limit) : rows
      const nextCursor = hasMore ? page[page.length - 1]!.id : null

      // Ids only: the PDFs themselves are tens of KB each, so the list view
      // must not drag them (or the ids of every order ever archived) over the
      // wire — just the archived flag for the orders on the page.
      const orderIds = page.map((order) => order.id)
      const archivedIds = new Set(
        orderIds.length === 0
          ? []
          : (
              await prisma.order.findMany({
                where: { id: { in: orderIds }, invoicePdf: { not: null } },
                select: { id: true },
              })
            ).map((row) => row.id),
      )

      const stats: Record<string, number> = {
        pending: 0,
        paid: 0,
        failed: 0,
        expired: 0,
        canceled: 0,
        refunded: 0,
      }
      for (const row of counts) stats[row.status] = row._count

      return {
        stats,
        todoCount,
        doneCount,
        orders: page.map((order) => ({
          ...order,
          hasInvoicePdf: archivedIds.has(order.id),
        })),
        nextCursor,
        total: matched._count,
        paidTotalCents: paid._sum.totalCents ?? 0,
      }
    },
  )

  // Calendar periods, optionally anchored to a specific date. The frontend
  // sends the first day of the selected month/quarter/year.
  app.get('/api/admin/overview', { preHandler: requireAdmin }, async (request) => {
    const query = request.query as { period?: string; anchor?: string }
    const period: 'month' | 'quarter' | 'year' =
      query.period === 'quarter' || query.period === 'year' ? query.period : 'month'
    // Date-only sales and purchases are stored at UTC midnight. Choose the
    // shop's calendar month independently of the server's timezone.
    const shopDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date())
    const [currentYear, currentMonth] = shopDate.split('-').map(Number)
    const anchor = /^\d{4}-\d{2}-\d{2}$/.test(query.anchor ?? '')
      ? new Date(`${query.anchor}T00:00:00.000Z`)
      : null
    const validAnchor = anchor && !Number.isNaN(anchor.getTime()) ? anchor : null
    const year = validAnchor ? validAnchor.getUTCFullYear() : currentYear
    const month = validAnchor ? validAnchor.getUTCMonth() : currentMonth - 1

    // Calendar quarter starts are 0, 3, 6 and 9; month is zero-indexed.
    const quarterStartMonth = Math.floor(month / 3) * 3
    const periodStart = new Date(Date.UTC(year, period === 'year' ? 0 : period === 'quarter' ? quarterStartMonth : month, 1))
    const periodEnd = new Date(Date.UTC(
      year,
      period === 'year' ? 12 : period === 'quarter' ? quarterStartMonth + 3 : month + 1,
      1,
    ))
    const previousPeriodStart = new Date(Date.UTC(
      year,
      period === 'year' ? -12 : period === 'quarter' ? quarterStartMonth - 3 : month - 1,
      1,
    ))

    const [counts, revenue, previousRevenue, expenses, previousExpenses, unfulfilledCount, customerCount, recent] =
      await Promise.all([
        prisma.order.groupBy({ by: ['status'], _count: true }),
        prisma.order.groupBy({
          by: ['pricesIncludeVat'],
          _sum: { totalCents: true },
          where: { status: 'paid', paidAt: { gte: periodStart, lt: periodEnd } },
        }),
        prisma.order.groupBy({
          by: ['pricesIncludeVat'],
          _sum: { totalCents: true },
          where: {
            status: 'paid',
            paidAt: { gte: previousPeriodStart, lt: periodStart },
          },
        }),
        prisma.purchase.aggregate({
          _sum: { costCents: true },
          where: { dateBought: { gte: periodStart, lt: periodEnd } },
        }),
        prisma.purchase.aggregate({
          _sum: { costCents: true },
          where: { dateBought: { gte: previousPeriodStart, lt: periodStart } },
        }),
        // "Paid but never marked processed" is the shop's real to-do list.
        prisma.order.count({ where: { status: 'paid', fulfillmentStatus: 'open' } }),
        prisma.customer.count(),
        prisma.order.findMany({
          orderBy: { createdAt: 'desc' },
          take: 6,
          omit: { invoicePdf: true },
          include: { customer: true, items: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
        }),
      ])

    // Group paid quantities by product, using the same payment windows as revenue.
    const productionCosts = async (gte: Date, lt?: Date) => {
      const [sales, recipes] = await Promise.all([
        prisma.orderItem.groupBy({
          by: ['productId', 'name', 'variantId', 'colorId'],
          where: { order: { status: 'paid', paidAt: { gte, lt } } },
          _sum: { quantity: true },
        }),
        prisma.recipe.findMany({
          select: { productId: true, costCents: true, variantId: true, colorId: true },
          orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        }),
      ])
      let costCents = 0
      let missingCostUnits = 0
      const soldByKey = new Map<string, SoldItem>()
      for (const sale of sales) {
        const quantity = sale._sum.quantity ?? 0
        const isCustom = sale.productId === 'custom'
        const matching = matchingRecipes(recipes, sale)
        const hasRecipe = matching.length > 0
        const cost = matching[0]?.costCents
        if (!isCustom) {
          if (cost == null) missingCostUnits += quantity
          else costCents += cost * quantity
        }
        const key = isCustom ? `custom:${sale.name}` : sale.productId
        const existing = soldByKey.get(key)
        if (existing) {
          existing.quantity += quantity
          if (!isCustom && cost == null) existing.recipeStatus = hasRecipe ? 'no-cost' : 'missing'
        }
        else soldByKey.set(key, {
          productId: sale.productId,
          name: sale.name,
          quantity,
          recipeStatus: isCustom ? 'custom' : !hasRecipe ? 'missing' : cost == null ? 'no-cost' : 'ready',
        })
      }
      const soldItems = [...soldByKey.values()].sort((left, right) =>
        right.quantity - left.quantity || left.name.localeCompare(right.name),
      )
      return { costCents, missingCostUnits, soldItems }
    }
    const production = await productionCosts(periodStart, periodEnd)
    const previousProduction = await productionCosts(previousPeriodStart, periodStart)

    const buckets = chartBuckets(period, periodStart, periodEnd)
    const [chartOrders, chartPurchases, chartRecipes] = await Promise.all([
      prisma.order.findMany({
        where: { status: 'paid', paidAt: { gte: periodStart, lt: periodEnd } },
        select: {
          paidAt: true,
          totalCents: true,
          pricesIncludeVat: true,
          items: { select: { productId: true, variantId: true, colorId: true, quantity: true } },
        },
      }),
      prisma.purchase.findMany({
        where: { dateBought: { gte: periodStart, lt: periodEnd } },
        select: { dateBought: true, costCents: true },
      }),
      prisma.recipe.findMany({
        select: { productId: true, costCents: true, variantId: true, colorId: true },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      }),
    ])
    for (const order of chartOrders) {
      const point = buckets.points[buckets.indexOf(order.paidAt!)]
      if (!point) continue
      point.revenueCents += order.totalCents
      point.netRevenueCents += order.pricesIncludeVat ? includedVatSplit(order.totalCents).netCents : order.totalCents
      for (const item of order.items) {
        if (item.productId !== 'custom') {
          point.productionCostCents += (matchingRecipes(chartRecipes, item)[0]?.costCents ?? 0) * item.quantity
        }
      }
    }
    for (const purchase of chartPurchases) {
      const point = buckets.points[buckets.indexOf(purchase.dateBought)]
      if (point) point.expensesCents += purchase.costCents
    }

    const cachedIds = recent.map((order) => order.id)
    const archivedIds = new Set(
      cachedIds.length === 0
        ? []
        : (
            await prisma.order.findMany({
              where: {
                id: { in: cachedIds },
                invoicePdf: { not: null },
              },
              select: { id: true },
            })
          ).map((row) => row.id),
    )

    const stats: Record<string, number> = {}
    for (const row of counts) stats[row.status] = row._count

    const sumRevenue = (rows: typeof revenue, net: boolean) => rows.reduce((sum, row) => {
      const total = row._sum.totalCents ?? 0
      return sum + (net && row.pricesIncludeVat ? includedVatSplit(total).netCents : total)
    }, 0)
    const revenueCents = sumRevenue(revenue, false)
    const previousRevenueCents = sumRevenue(previousRevenue, false)
    const expensesCents = expenses._sum.costCents ?? 0
    const previousExpensesCents = previousExpenses._sum.costCents ?? 0

    return {
      stats,
      revenueCents,
      previousRevenueCents,
      netRevenueCents: sumRevenue(revenue, true),
      previousNetRevenueCents: sumRevenue(previousRevenue, true),
      expensesCents,
      previousExpensesCents,
      productionCostCents: production.costCents,
      previousProductionCostCents: previousProduction.costCents,
      missingCostUnits: production.missingCostUnits,
      previousMissingCostUnits: previousProduction.missingCostUnits,
      soldItems: production.soldItems,
      profitCents: revenueCents - production.costCents,
      previousProfitCents: previousRevenueCents - previousProduction.costCents,
      profitAfterPurchasesCents: revenueCents - expensesCents,
      chart: { unit: buckets.unit, points: buckets.points },
      unfulfilledCount,
      customerCount,
      recentOrders: recent.map((order) => ({
        ...order,
        hasInvoicePdf: archivedIds.has(order.id),
      })),
    }
  })

  // The purchases page: every recorded purchase, newest first. The document
  // bytes stay out of the list response (they are served by their own route).
  app.get('/api/admin/purchases', { preHandler: requireAdmin }, async () => {
    const purchases = await prisma.purchase.findMany({
      orderBy: { dateBought: 'desc' },
      include: purchaseDocumentsInclude,
    })
    return {
      purchases: purchases.map((purchase) => ({
        ...purchase,
        ...includedVatSplit(purchase.costCents),
      })),
    }
  })

  // Records a purchase. `date` is the day it was bought, `description` the free
  // text, `cost` the VAT-inclusive total (split into net + 21% VAT), and
  // `documents` contains optional base64-encoded receipts.
  app.post(
    '/api/admin/purchases',
    { preHandler: requireAdmin, bodyLimit: 41 * 1024 * 1024 },
    async (request, reply) => {
      const body = request.body as Record<string, unknown>
      const fields = purchaseFieldsSchema.safeParse({
        date: body.date,
        description: body.description,
        cost: body.cost,
      })
      if (!fields.success) {
        return reply
          .code(400)
          .send({ error: fields.error.issues[0]?.message ?? 'Invalid purchase' })
      }

      const costCents = eurosToCents(fields.data.cost)
      if (costCents === null || costCents <= 0) {
        return reply
          .code(400)
          .send({ error: 'Enter the total cost in euros, e.g. 24,50' })
      }

      const attachments = purchaseAttachmentsSchema.safeParse(body)
      if (!attachments.success) {
        return reply.code(400).send({ error: attachments.error.issues[0]?.message ?? 'Invalid documents' })
      }

      const purchase = await prisma.purchase.create({
        data: {
          dateBought: dateBoughtFromForm(fields.data.date),
          description: fields.data.description,
          costCents,
          documents: { create: documentCreates(attachments.data.documents) },
        },
        include: purchaseDocumentsInclude,
      })

      return {
        purchase: {
          ...purchase,
          ...includedVatSplit(purchase.costCents),
        },
      }
    },
  )

  // Adds documents and removes only explicitly selected attachments atomically.
  app.patch(
    '/api/admin/purchases/:id',
    { preHandler: requireAdmin, bodyLimit: 41 * 1024 * 1024 },
    async (request, reply) => {
      const body = request.body as Record<string, unknown>
      const fields = purchaseFieldsSchema.safeParse({
        date: body.date,
        description: body.description,
        cost: body.cost,
      })
      if (!fields.success) {
        return reply
          .code(400)
          .send({ error: fields.error.issues[0]?.message ?? 'Invalid purchase' })
      }

      const costCents = eurosToCents(fields.data.cost)
      if (costCents === null || costCents <= 0) {
        return reply
          .code(400)
          .send({ error: 'Enter the total cost in euros, e.g. 24,50' })
      }

      const attachments = purchaseAttachmentsSchema.safeParse(body)
      if (!attachments.success) {
        return reply.code(400).send({ error: attachments.error.issues[0]?.message ?? 'Invalid documents' })
      }

      const data = {
        dateBought: dateBoughtFromForm(fields.data.date),
        description: fields.data.description,
        costCents,
        documents: {
          create: documentCreates(attachments.data.documents),
          deleteMany: { id: { in: attachments.data.removeDocumentIds } },
        },
      }

      const params = request.params as { id: string }
      try {
        const purchase = await prisma.purchase.update({
          where: { id: params.id },
          data,
          include: purchaseDocumentsInclude,
        })
        return {
          purchase: {
            ...purchase,
            ...includedVatSplit(purchase.costCents),
          },
        }
      } catch {
        return reply.code(404).send({ error: 'Purchase not found' })
      }
    },
  )

  app.delete(
    '/api/admin/purchases/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = request.params as { id: string }
      try {
        await prisma.purchase.delete({ where: { id: params.id } })
      } catch {
        return reply.code(404).send({ error: 'Purchase not found' })
      }
      return { ok: true }
    },
  )

  // Only serve a document when it belongs to the requested purchase.
  app.get(
    '/api/admin/purchases/:id/documents/:documentId',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = request.params as { id: string; documentId: string }
      const document = await prisma.purchaseDocument.findFirst({
        where: { id: params.documentId, purchaseId: params.id },
      })
      if (!document) {
        return reply.code(404).send({ error: 'No document for this purchase' })
      }
      return reply
        .type(document.mime)
        .header('Content-Disposition', `attachment; filename="${document.name}"`)
        .send(Buffer.from(document.bytes))
    },
  )

  app.get('/api/admin/documents', { preHandler: requireAdmin }, async () => {
    const [documents, storage] = await Promise.all([
      prisma.companyDocument.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: companyDocumentSelect,
      }),
      prisma.companyDocument.aggregate({ _sum: { storedBytes: true } }),
    ])
    return {
      documents,
      usedBytes: storage._sum.storedBytes ?? 0,
      limitBytes: COMPANY_DOCUMENT_STORAGE_LIMIT_BYTES,
    }
  })

  app.post(
    '/api/admin/documents',
    { preHandler: requireAdmin, bodyLimit: 41 * 1024 * 1024 },
    async (request, reply) => {
      const body = request.body as Record<string, unknown>
      const parsed = companyDocumentsSchema.safeParse(body)
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid documents' })
      }

      const prepared = parsed.data.documents.map(prepareCompanyDocument)
      const addedBytes = prepared.reduce((sum, document) => sum + document.storedBytes, 0)
      const storage = await prisma.companyDocument.aggregate({ _sum: { storedBytes: true } })
      const usedBytes = storage._sum.storedBytes ?? 0
      if (usedBytes + addedBytes > COMPANY_DOCUMENT_STORAGE_LIMIT_BYTES) {
        return reply.code(413).send({
          error: `Document storage is full (${COMPANY_DOCUMENT_STORAGE_LIMIT_BYTES / 1024 / 1024} MB). Delete a document first.`,
        })
      }

      await prisma.companyDocument.createMany({ data: prepared })
      const documents = await prisma.companyDocument.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: companyDocumentSelect,
      })
      return {
        documents,
        usedBytes: usedBytes + addedBytes,
        limitBytes: COMPANY_DOCUMENT_STORAGE_LIMIT_BYTES,
      }
    },
  )

  app.get(
    '/api/admin/documents/:id/download',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = request.params as { id: string }
      const document = await prisma.companyDocument.findUnique({
        where: { id: params.id },
        select: { name: true, mime: true, bytes: true, compressed: true },
      })
      if (!document) {
        return reply.code(404).send({ error: 'Document not found' })
      }
      const stored = Buffer.from(document.bytes)
      const bytes = document.compressed ? gunzipSync(stored) : stored
      return reply
        .type(document.mime)
        .header('Content-Disposition', `attachment; filename="${document.name}"`)
        .send(bytes)
    },
  )

  app.delete(
    '/api/admin/documents/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = request.params as { id: string }
      try {
        await prisma.companyDocument.delete({ where: { id: params.id } })
      } catch {
        return reply.code(404).send({ error: 'Document not found' })
      }
      return { ok: true }
    },
  )

  // ---- Coupon codes ----

  // Every coupon with how often it was used, so the shop can see which codes
  // are running and which ones are used up.
  app.get('/api/admin/coupons', { preHandler: requireAdmin }, async () => {
    const coupons = await prisma.coupon.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { redemptions: true } } },
    })
    return {
      coupons: coupons.map((coupon) => {
        const { _count, ...rest } = coupon
        return {
          ...rest,
          // How many orders used the code. The counter on the row is what the
          // one-time limit is checked against.
          redemptions: _count.redemptions,
        }
      }),
    }
  })

  // Creates a coupon. The type decides what the code does, so a Christmas
  // percentage code or a one-time offer is a row, not a new kind of code.
  app.post('/api/admin/coupons', { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = couponSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message ?? 'Invalid coupon' })
    }
    const data = parsed.data
    const code = data.code.toUpperCase()

    const existing = await prisma.coupon.findUnique({ where: { code } })
    if (existing) {
      return reply.code(400).send({ error: `The code ${code} already exists` })
    }

    if (data.type === 'percent' && !data.percentOff) {
      return reply.code(400).send({ error: 'Enter the percentage to take off' })
    }
    if (data.type === 'fixed_amount' && !data.amountOffCents) {
      return reply.code(400).send({ error: 'Enter the amount to take off' })
    }

    const coupon = await prisma.coupon.create({
      data: {
        code,
        description: data.description || null,
        type: data.type,
        percentOff: data.type === 'percent' ? data.percentOff ?? null : null,
        amountOffCents:
          data.type === 'fixed_amount' ? data.amountOffCents ?? null : null,
        maxUses: data.maxUses ?? null,
        expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
      },
    })
    return { coupon: { ...coupon, usedCount: 0 } }
  })

  // Switches a code on or off, which is how a code is retired without
  // deleting the orders that used it.
  app.patch('/api/admin/coupons/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const params = request.params as { id: string }
    const body = request.body as { active?: unknown }
    if (typeof body.active !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid coupon' })
    }
    try {
      const coupon = await prisma.coupon.update({
        where: { id: params.id },
        data: { active: body.active },
      })
      return { coupon }
    } catch {
      return reply.code(404).send({ error: 'Coupon not found' })
    }
  })

  app.patch('/api/admin/orders/:id/fulfillment', { preHandler: requireAdmin }, async (request, reply) => {
    const body = request.body as { status?: unknown; carrier?: unknown; trackingCode?: unknown; skipEmail?: unknown }
    const status = body.status === 'processed' ? 'processed' : body.status === 'open' ? 'open' : null
    if (!status) return reply.code(400).send({ error: 'Invalid fulfillment status' })
    if (body.skipEmail !== undefined && typeof body.skipEmail !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid skip email flag' })
    }
    const skipEmail = body.skipEmail === true
    if (status === 'processed' && !skipEmail && (typeof body.carrier !== 'string' || !['PostNL', 'DHL'].includes(body.carrier.trim()) || typeof body.trackingCode !== 'string' || !body.trackingCode.trim())) {
      return reply.code(400).send({ error: 'Select PostNL or DHL and provide a tracking code' })
    }
    const params = request.params as { id: string }
    const order = await prisma.order.findUnique({ where: { id: params.id }, include: { customer: true } })
    if (!order) return reply.code(404).send({ error: 'Order not found' })
    // Sending takes the order's products off the inventory, reopening puts
    // them back. Materials stay as they are either way.
    const updated = await prisma.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: order.id },
        data: { fulfillmentStatus: status, carrier: !skipEmail && typeof body.carrier === 'string' && body.carrier.trim() ? body.carrier.trim() : order.carrier, trackingCode: !skipEmail && typeof body.trackingCode === 'string' && body.trackingCode.trim() ? body.trackingCode.trim() : order.trackingCode, fulfilledAt: status === 'processed' ? new Date() : null, fulfillmentEmailSentAt: status === 'open' ? null : order.fulfillmentEmailSentAt },
      })
      await syncOrderStock(tx, order.id)
      return tx.order.findUniqueOrThrow({ where: { id: order.id }, include: { customer: true, items: true } })
    })
    if (status === 'processed' && !skipEmail && !order.fulfillmentEmailSentAt) {
      try {
        const emailSent = await sendFulfillmentEmail(updated)
        if (emailSent) {
          await prisma.order.update({ where: { id: order.id }, data: { fulfillmentEmailSentAt: new Date() } })
        }
      } catch (error) {
        request.log.error({ error, orderId: order.id }, 'Fulfillment email failed after order was processed')
      }
    }
    return updated
  })

  // Ticks an order line off (or back on) while the order is being prepared.
  app.patch('/api/admin/orders/:id/items/:itemId', { preHandler: requireAdmin }, async (request, reply) => {
    const body = (request.body ?? {}) as { checked?: unknown }
    if (typeof body.checked !== 'boolean') return reply.code(400).send({ error: 'Invalid checked flag' })
    const params = request.params as { id: string; itemId: string }
    const { count } = await prisma.orderItem.updateMany({
      where: { id: params.itemId, orderId: params.id },
      data: { checked: body.checked },
    })
    if (count === 0) return reply.code(404).send({ error: 'Order line not found' })
    return { id: params.itemId, checked: body.checked }
  })

  // Serves the PDF bytes that were archived when the invoice was emailed, so
  // the downloaded file is verbatim identical to the one the customer received.
  app.get('/api/admin/orders/:id/invoice', { preHandler: requireAdmin }, async (request, reply) => {
    const params = request.params as { id: string }
    const order = await prisma.order.findUnique({
      where: { id: params.id },
      select: { orderNumber: true, invoicePdf: true },
    })
    if (!order) return reply.code(404).send({ error: 'Order not found' })
    if (!order.invoicePdf) {
      return reply.code(409).send({ error: 'No archived invoice for this order' })
    }
    return reply
      .type('application/pdf')
      .header('Content-Disposition', `attachment; filename="invoice-${order.orderNumber}.pdf"`)
      .send(Buffer.from(order.invoicePdf))
  })

  app.post('/api/admin/orders/:id/refund', { preHandler: requireAdmin }, async (request, reply) => {
    const params = request.params as { id: string }
    const order = await prisma.order.findUnique({ where: { id: params.id }, include: { customer: true } })
    if (!order) return reply.code(404).send({ error: 'Order not found' })
    if (order.status === 'refunded') return reply.code(409).send({ error: 'Order is already refunded' })
    if (order.status !== 'paid') return reply.code(400).send({ error: 'Only paid orders can be refunded' })
    if (!order.molliePaymentId) {
      return reply.code(409).send({ error: 'This order has no Mollie payment to refund' })
    }
    await refundPayment(order.molliePaymentId, order.totalCents)
    const updated = await prisma.order.update({ where: { id: order.id }, data: { status: 'refunded' }, include: { customer: true, items: true } })
    try {
      await sendRefundEmail(updated)
    } catch (error) {
      request.log.error({ error, orderId: order.id }, 'Refund succeeded but refund email failed')
    }
    return updated
  })

  // The materials & recipes tab: stock on hand per material, every recipe
  // with its product, ingredients and free fields, and — derived live from
  // the leftover stock — how many of each product can still be made.
  app.get('/api/admin/materials', { preHandler: requireAdmin }, async () => {
    const [materials, recipes] = await Promise.all([
      prisma.material.findMany({ orderBy: { name: 'asc' } }),
      prisma.recipe.findMany({
        orderBy: { createdAt: 'desc' },
        include: RECIPE_INCLUDE,
      }),
    ])
    return { materials, recipes: recipes.map(serializeRecipe) }
  })

  // The inventory: every active product version with how many are on the
  // shelf and how many the materials can still make. Admin-only; the store
  // never reads it, so customers can order regardless of stock.
  app.get('/api/admin/inventory', { preHandler: requireAdmin }, async () => loadInventory())

  // The + and − buttons. Adding products takes their recipe's materials,
  // removing them gives the materials back; with useMaterials off only the
  // shelf count changes.
  app.post('/api/admin/inventory/adjust', { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = inventoryAdjustSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid change' })
    const { productId, variantId, colorId, delta, useMaterials } = parsed.data
    const line = await resolveCatalogLine(productId, variantId || undefined, colorId || undefined)
    if ('error' in line) return reply.code(400).send({ error: line.error })
    await prisma.$transaction((tx) => adjustProductStock(tx, {
      productId: line.productId,
      variantId: line.variantId ?? '',
      colorId: line.colorId ?? '',
      quantity: delta,
    }, { useMaterials }))
    return loadInventory()
  })

  // ---- To make ----

  // Everything still to make for the fulfilment to-do, added up per version:
  // the lines of paid orders that are not sent yet, minus the lines already
  // ticked off (ticked means made and packed). Covers every to-do order, not
  // only the page the list has loaded.
  app.get('/api/admin/orders/to-make', { preHandler: requireAdmin }, async () => {
    const items = await prisma.orderItem.findMany({
      where: { order: { status: 'paid', fulfillmentStatus: 'open' } },
      select: {
        orderId: true, productId: true, name: true, variantId: true, variantLabel: true,
        colorId: true, colorLabel: true, quantity: true, checked: true,
      },
    })
    const lines = new Map<string, { productId: string; name: string; custom: boolean; variantLabel: string | null; colorLabel: string | null; quantity: number }>()
    const orders = new Set<string>()
    let ticked = 0
    for (const item of items) {
      if (item.checked) {
        ticked += item.quantity
        continue
      }
      orders.add(item.orderId)
      // Custom lines from manual orders all carry the product id "custom": they
      // are told apart by their name, ignoring capitals and spaces around it,
      // so "Winter Wonderland" and "Winter wonderland" add up.
      const custom = item.productId === 'custom'
      const name = item.name.trim()
      const key = custom
        ? `custom|${name.toLowerCase()}`
        : `${item.productId}|${item.variantId ?? ''}|${item.colorId ?? ''}`
      const line = lines.get(key)
      if (line) line.quantity += item.quantity
      else lines.set(key, { productId: item.productId, name, custom, variantLabel: item.variantLabel, colorLabel: item.colorLabel, quantity: item.quantity })
    }
    return { lines: [...lines.values()], orders: orders.size, ticked }
  })

  // ---- Shop stock ----

  // How many of each product customers can still order on the website. Not
  // the inventory above: this only caps the shop, and web orders count it down.
  app.get('/api/admin/shop-stock', { preHandler: requireAdmin }, async () => {
    const products = await prisma.product.findMany({
      where: { active: true },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, shopStock: true },
    })
    return { products }
  })

  // Sets the number. Null (an empty field) is unlimited, 0 is sold out.
  app.patch('/api/admin/shop-stock/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const params = request.params as { id: string }
    const parsed = shopStockSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid stock' })
    const { shopStock } = parsed.data
    const updated = await prisma.product.updateMany({ where: { id: params.id }, data: { shopStock } })
    if (updated.count !== 1) return reply.code(404).send({ error: 'Product not found' })
    return { product: await prisma.product.findUnique({ where: { id: params.id }, select: { id: true, name: true, shopStock: true } }) }
  })

  // Adds a new material type (wax, scent, …) with its starting amount.
  app.post('/api/admin/materials', { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = materialCreateSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message ?? 'Invalid material' })
    }
    const quantity = parseDecimal(parsed.data.quantity)
    if (quantity === null || quantity < 0) {
      return reply.code(400).send({ error: 'Enter the amount on hand, e.g. 5 or 2,5' })
    }

    const material = await prisma.material.create({
      data: { name: parsed.data.name, unit: parsed.data.unit, quantity },
    })
    return { material }
  })

  // Edits a material's name, unit and amount on hand. Renaming is safe even
  // when recipes use it, because recipes point at the id, not the name.
  app.patch(
    '/api/admin/materials/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const parsed = materialCreateSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: parsed.error.issues[0]?.message ?? 'Invalid material' })
      }
      const quantity = parseDecimal(parsed.data.quantity)
      if (quantity === null || quantity < 0) {
        return reply.code(400).send({ error: 'Enter the amount on hand, e.g. 5 or 2,5' })
      }

      const params = request.params as { id: string }
      try {
        const material = await prisma.material.update({
          where: { id: params.id },
          data: { name: parsed.data.name, unit: parsed.data.unit, quantity },
        })
        return { material }
      } catch {
        return reply.code(404).send({ error: 'Material not found' })
      }
    },
  )

  // Tops up (or corrects) the stock of an existing material. A negative
  // amount is allowed so a spillage or correction can be recorded, but the
  // stock itself may never end up below zero.
  app.post(
    '/api/admin/materials/:id/stock',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const parsed = materialStockSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: parsed.error.issues[0]?.message ?? 'Invalid amount' })
      }
      const amount = parseDecimal(parsed.data.amount)
      if (amount === null || amount === 0) {
        return reply.code(400).send({ error: 'Enter the amount to add, e.g. 2,5' })
      }

      const params = request.params as { id: string }
      const material = await prisma.material.findUnique({ where: { id: params.id } })
      if (!material) return reply.code(404).send({ error: 'Material not found' })

      const quantity = material.quantity + amount
      if (quantity < 0) {
        return reply
          .code(400)
          .send({ error: `That would take the ${material.name.toLowerCase()} below zero (${material.quantity} ${material.unit} on hand)` })
      }

      const updated = await prisma.material.update({
        where: { id: material.id },
        data: { quantity },
      })
      return { material: updated }
    },
  )

  app.delete(
    '/api/admin/materials/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = request.params as { id: string }
      try {
        await prisma.material.delete({ where: { id: params.id } })
      } catch {
        // Also hit when the material is still used by a recipe (Restrict).
        const used = await prisma.recipeIngredient.count({ where: { materialId: params.id } })
        if (used > 0) {
          return reply
            .code(409)
            .send({ error: 'This material is used in a recipe. Remove it from the recipe first.' })
        }
        return reply.code(404).send({ error: 'Material not found' })
      }
      return { ok: true }
    },
  )

  // A recipe belongs to one catalog product and lists how much of each
  // material one product consumes, plus any free key/value details.
  app.post('/api/admin/recipes', { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = recipeCreateSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message ?? 'Invalid recipe' })
    }

    const built = await buildRecipeWriteData(parsed.data)
    if ('error' in built) {
      return reply.code(400).send({ error: built.error })
    }

    try {
      const recipe = await prisma.recipe.create({
        data: {
          productId: built.data.productId,
          variantId: parsed.data.variantId ?? null,
          colorId: parsed.data.colorId ?? null,
          costCents: parsed.data.cost === undefined ? undefined : Math.round(Number(parsed.data.cost.replace(',', '.')) * 100),
          ingredients: { create: built.data.ingredients },
          fields: { create: built.data.fields },
        },
        include: RECIPE_INCLUDE,
      })
      return { recipe: serializeRecipe(recipe) }
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') return reply.code(409).send({ error: 'A recipe already exists for this variant/color. Edit that recipe instead.' })
      throw error
    }
  })

  // Edits a recipe in place. The old ingredient and field rows are replaced in
  // the same update, so the recipe always reflects exactly what the form sent.
  app.patch(
    '/api/admin/recipes/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const parsed = recipeCreateSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: parsed.error.issues[0]?.message ?? 'Invalid recipe' })
      }

      const built = await buildRecipeWriteData(parsed.data)
      if ('error' in built) {
        return reply.code(400).send({ error: built.error })
      }

      const params = request.params as { id: string }
      try {
        const recipe = await prisma.recipe.update({
          where: { id: params.id },
          data: {
            productId: built.data.productId,
            variantId: parsed.data.variantId ?? null,
            colorId: parsed.data.colorId ?? null,
            costCents: parsed.data.cost === undefined ? undefined : Math.round(Number(parsed.data.cost.replace(',', '.')) * 100),
            ingredients: { deleteMany: {}, create: built.data.ingredients },
            fields: { deleteMany: {}, create: built.data.fields },
          },
          include: RECIPE_INCLUDE,
        })
        return { recipe: serializeRecipe(recipe) }
      } catch (error) {
        if ((error as { code?: string }).code === 'P2002') return reply.code(409).send({ error: 'A recipe already exists for this variant/color. Edit that recipe instead.' })
        return reply.code(404).send({ error: 'Recipe not found' })
      }
    },
  )

  app.delete(
    '/api/admin/recipes/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = request.params as { id: string }
      try {
        await prisma.recipe.delete({ where: { id: params.id } })
      } catch (error) {
        if ((error as { code?: string }).code === 'P2002') return reply.code(409).send({ error: 'A recipe already exists for this variant/color. Edit that recipe instead.' })
        return reply.code(404).send({ error: 'Recipe not found' })
      }
      return { ok: true }
    },
  )
}
