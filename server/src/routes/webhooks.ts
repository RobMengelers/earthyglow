import type { OrderStatus } from '@prisma/client'
import type { FastifyInstance } from 'fastify'
import { sendNewOrderNotification, sendOrderInvoice } from '../email.js'
import { getPaymentInfo, type PaymentInfo } from '../mollie.js'
import { prisma } from '../prisma.js'
import { releaseShopStock } from '../shop-stock.js'

const statusMap: Record<string, OrderStatus> = {
  open: 'pending',
  pending: 'pending',
  paid: 'paid',
  failed: 'failed',
  expired: 'expired',
  canceled: 'canceled',
}

// The order status a Mollie webhook leads to. Mollie calls the webhook again
// when a refund is made, but the payment's status stays 'paid' then: a refunded
// order must never be turned back into a paid one.
export function nextOrderStatus(current: OrderStatus, info: PaymentInfo): OrderStatus {
  if (current === 'refunded') return 'refunded'
  if (info.fullyRefunded) return 'refunded'
  return statusMap[info.status] ?? current
}

export async function webhookRoutes(app: FastifyInstance) {
  app.post(
    '/api/webhooks/mollie',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
    // Mollie posts application/x-www-form-urlencoded with only the payment id.
    const body = request.body as { id?: string } | undefined
    const paymentId = body?.id
    if (!paymentId) {
      return reply.code(400).send({ error: 'Missing payment id' })
    }

    let order = await prisma.order.findUnique({
      where: { molliePaymentId: paymentId },
    })

    const info = await getPaymentInfo(paymentId)
    if (!info) {
      request.log.warn({ paymentId }, 'Mollie payment lookup failed')
      return reply.code(500).send({ error: 'Could not verify payment' })
    }

    // Fallback for the rare race where the webhook arrives before we stored the
    // payment id on the order: recover the order through the payment metadata.
    if (!order && info.orderId) {
      order = await prisma.order.findUnique({ where: { id: info.orderId } })
      if (order && !order.molliePaymentId) {
        order = await prisma.order.update({
          where: { id: order.id },
          data: { molliePaymentId: paymentId },
        })
      }
    }

    if (!order) {
      // Unknown payment: acknowledge so Mollie stops retrying.
      return reply.send({ ok: true })
    }

    const status = nextOrderStatus(order.status, info)

    if (status !== order.status) {
      await prisma.order.update({
        where: { id: order.id },
        data: { status, ...(status === 'paid' ? { paidAt: info.paidAt ?? new Date() } : {}) },
      })
    }

    // An unpaid order hands its shop stock back, so an abandoned payment does
    // not keep the last candles away from other customers. Runs once per order.
    if (status === 'failed' || status === 'expired' || status === 'canceled') {
      try {
        await releaseShopStock(order.id)
      } catch (error) {
        request.log.error({ orderNumber: order.orderNumber, err: error }, 'Could not release the shop stock; will retry on next webhook')
      }
    }

    if (status !== order.status) {
      request.log.info(
        { orderNumber: order.orderNumber, from: order.status, to: status },
        'Order status updated from Mollie webhook',
      )
    }

    if (status === 'paid' && !order.newOrderEmailSentAt) {
      try {
        const sent = await sendNewOrderNotification(order.orderNumber)
        if (sent) {
          await prisma.order.update({ where: { id: order.id }, data: { newOrderEmailSentAt: new Date() } })
        }
      } catch (error) {
        request.log.error({ orderNumber: order.orderNumber, err: error }, 'New-order notification failed; will retry on next webhook')
      }
    }

    // Send the invoice once an order is paid. This also runs when Mollie
    // re-delivers the webhook and a previous attempt failed: invoiceSentAt is
    // only set after the email actually went out, so the send is retried.
    if (status === 'paid' && !order.invoiceSentAt) {
      try {
        const sent = await sendOrderInvoice(order.orderNumber)
        if (sent) {
          await prisma.order.update({
            where: { id: order.id },
            data: { invoiceSentAt: new Date() },
          })
          request.log.info(
            { orderNumber: order.orderNumber },
            'Invoice email sent',
          )
        }
      } catch (error) {
        request.log.error(
          { orderNumber: order.orderNumber, err: error },
          'Invoice email failed; will retry on next webhook or sweep',
        )
      }
    }

    return reply.send({ ok: true })
  })
}
