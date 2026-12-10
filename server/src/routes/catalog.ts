import type { FastifyInstance } from 'fastify'
import { prisma } from '../prisma.js'

export async function catalogRoutes(app: FastifyInstance) {
  app.get('/api/catalog', async () => {
    const products = await prisma.product.findMany({
      where: { active: true },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        priceCents: true,
        // How many customers can still order; null is unlimited.
        shopStock: true,
        variants: {
          where: { active: true },
          select: { id: true, label: true, priceCents: true },
        },
        colors: {
          where: { active: true },
          select: { id: true, label: true },
        },
      },
    })

    return { products }
  })
}
