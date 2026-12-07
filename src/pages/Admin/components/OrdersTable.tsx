import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import {
  displayText,
  downloadAdminInvoice,
  formatDateTime,
  formatDateTimeOrDash,
  formatEuros,
  type AdminOrder,
  type AdminOrderItem,
} from '../../../admin/api'

export type OrderRowAction = 'process' | 'refund' | 'delete'

export type OnItemChecked = (order: AdminOrder, item: AdminOrderItem, checked: boolean) => void

export function OrdersTable({
  orders,
  token,
  expanded,
  onToggleExpand,
  onAction,
  onItemChecked,
}: {
  orders: AdminOrder[]
  token: string
  expanded: string | null
  onToggleExpand: (id: string) => void
  onAction: (action: OrderRowAction, order: AdminOrder) => void
  onItemChecked: OnItemChecked
}) {
  return (
    <div className="admin-table-wrap">
      <table className="admin-table">
        <thead>
          <tr>
            <th>Order</th>
            <th>Placed</th>
            <th>Customer</th>
            <th>Status</th>
            <th>Total</th>
            <th>Invoice</th>
            <th>Fulfilment</th>
            <th aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {orders.map((order) => (
            <OrderRow
              key={order.id}
              order={order}
              token={token}
              open={expanded === order.id}
              onToggleExpand={() => onToggleExpand(order.id)}
              onAction={onAction}
              onItemChecked={onItemChecked}
            />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function OrderRow({
  order,
  token,
  open,
  onToggleExpand,
  onAction,
  onItemChecked,
}: {
  order: AdminOrder
  token: string
  open: boolean
  onToggleExpand: () => void
  onAction: (action: OrderRowAction, order: AdminOrder) => void
  onItemChecked: OnItemChecked
}) {
  const detailId = `order-detail-${order.id}`
  const customer = order.customer
  const packed = isPacked(order)
  const justPacked = useJustBecameTrue(packed)

  return (
    <>
      <tr
        className={`admin-order${open ? ' is-open' : ''}${packed ? ' is-packed' : ''}${order.fulfillmentStatus === 'processed' ? ' is-sent' : ''}${justPacked ? ' is-just-packed' : ''}`}
      >
        <td>
          <button
            type="button"
            className="admin-order-number"
            onClick={onToggleExpand}
            aria-expanded={open}
            aria-controls={detailId}
          >
            <span className="admin-caret" aria-hidden="true">
              {open ? '▾' : '▸'}
            </span>
            {order.orderNumber}
            {packed && (
              <span className="admin-order-packed" title="All items checked">
                <span aria-hidden="true">✓</span>
                <span className="visually-hidden">All items checked</span>
              </span>
            )}
          </button>
        </td>
        <td>
          <time dateTime={order.createdAt} title={formatDateTime(order.createdAt)}>
            {formatDateTimeOrDash(order.createdAt)}
          </time>
        </td>
        <td>
          <span className="admin-customer">
            <strong>{displayName(order)}</strong>
            {customer.email ? (
              <a href={`mailto:${customer.email}`}>{customer.email}</a>
            ) : (
              <span className="admin-muted">Walk-in</span>
            )}
          </span>
        </td>
        <td>
          <span className={`admin-badge is-${order.status}`}>{order.status}</span>
        </td>
        <td className="admin-price">{formatEuros(order.totalCents)}</td>
        <td>
          <InvoiceCell order={order} token={token} />
        </td>
        <td>
          {order.fulfillmentStatus === 'open' && packed ? (
            <span className="admin-badge admin-fulfillment-badge is-packed">Packed</span>
          ) : (
            <span className={`admin-badge admin-fulfillment-badge is-${order.fulfillmentStatus}`}>
              {order.fulfillmentStatus === 'open' ? 'To do' : 'Sent'}
            </span>
          )}
        </td>
        <td>
          <div className="admin-row-actions">
            {order.status === 'paid' && order.fulfillmentStatus === 'open' && (
              <button
                type="button"
                className="admin-row-action"
                onClick={() => onAction('process', order)}
              >
                Send
              </button>
            )}
            {order.isManual ? (
              <>
                {order.status === 'paid' && (
                  <Link className="admin-row-action is-edit" to={`/admin/orders/${order.id}/edit`}>
                    Edit
                  </Link>
                )}
                <button
                  type="button"
                  className="admin-row-action is-delete"
                  onClick={() => onAction('delete', order)}
                >
                  Delete
                </button>
              </>
            ) : (
              order.status === 'paid' && (
                <button
                  type="button"
                  className="admin-row-action is-refund"
                  onClick={() => onAction('refund', order)}
                >
                  Refund
                </button>
              )
            )}
          </div>
        </td>
      </tr>
      {open && (
        <tr className="admin-order-detail-row" id={detailId}>
          <td colSpan={8}>
            <OrderDetail order={order} onItemChecked={onItemChecked} />
          </td>
        </tr>
      )}
    </>
  )
}

// True for a moment after `value` flips from false to true, so the "packed"
// celebration plays when the last box is ticked, not for orders that were
// already packed when the page loaded.
function useJustBecameTrue(value: boolean, durationMs = 1200): boolean {
  const [previous, setPrevious] = useState(value)
  const [active, setActive] = useState(false)

  if (value !== previous) {
    setPrevious(value)
    setActive(value)
  }

  useEffect(() => {
    if (!active) return
    const timer = window.setTimeout(() => setActive(false), durationMs)
    return () => window.clearTimeout(timer)
  }, [active, durationMs])

  return active
}

// Every line ticked off in the detail view means the order is packed.
function isPacked(order: AdminOrder): boolean {
  return order.items.length > 0 && order.items.every((item) => item.checked)
}

function displayName(order: AdminOrder): string {
  const name = `${order.customer.firstName} ${order.customer.lastName}`.trim()
  // Walk-in sales store every blank as a dash, so "- -" is not a name.
  return name.replace(/[\s-]/g, '').length === 0 ? 'Walk-in customer' : name
}

function InvoiceCell({ order, token }: { order: AdminOrder; token: string }) {
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState('')

  async function handleDownload() {
    setDownloading(true)
    setError('')
    try {
      await downloadAdminInvoice(token, order.id, order.orderNumber)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not download invoice')
    } finally {
      setDownloading(false)
    }
  }

  if (!order.hasInvoicePdf) {
    // Orders invoiced before archiving existed cannot produce a faithful copy,
    // so say that rather than offering a button that cannot work.
    return (
      <span className="admin-invoice-cell">
        <span className="admin-invoice-badge is-missing">
          {order.invoiceSentAt ? 'Not archived' : 'No invoice'}
        </span>
      </span>
    )
  }

  return (
    <span className="admin-invoice-cell">
      <span className="admin-invoice-top">
        <span className={`admin-invoice-badge ${order.invoiceSentAt ? 'is-sent' : 'is-pending'}`}>
          {order.invoiceSentAt ? 'Sent' : 'Not sent'}
        </span>
        <button
          type="button"
          className="admin-invoice-download"
          onClick={() => void handleDownload()}
          disabled={downloading}
          aria-label={`Download invoice ${order.orderNumber} as PDF`}
          title="Download invoice PDF"
        >
          {downloading ? (
            '…'
          ) : (
            <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path
                d="M8 1.5v8m0 0 3-3m-3 3-3-3M3 12.5h10"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
        </button>
      </span>
      {error !== '' && <small className="admin-invoice-error">{error}</small>}
    </span>
  )
}

function OrderDetail({ order, onItemChecked }: { order: AdminOrder; onItemChecked: OnItemChecked }) {
  const customer = order.customer
  const checkedCount = order.items.filter((item) => item.checked).length
  const packed = isPacked(order)

  return (
    <div className="admin-order-detail">
      <section className="admin-detail-col">
        <div className="admin-detail-heading">
          <h3>
            Items
            {order.items.length > 0 && (
              <span className={`admin-items-progress${packed ? ' is-done' : ''}`}>
                {checkedCount}/{order.items.length} done
              </span>
            )}
          </h3>
        </div>
        <table className="admin-detail-items">
          <tbody>
            {order.items.map((item) => (
              <tr key={item.id} className={item.checked ? 'is-checked' : undefined}>
                <td className="admin-item-check">
                  <input
                    type="checkbox"
                    id={`order-item-${item.id}`}
                    checked={item.checked}
                    onChange={(event) => onItemChecked(order, item, event.target.checked)}
                  />
                </td>
                <td>
                  <label htmlFor={`order-item-${item.id}`} className="admin-item-label">
                    <span className="admin-item-name">{item.name}</span>
                    {item.variantLabel && (
                      <small className="admin-order-variant">{item.variantLabel}</small>
                    )}
                    {item.colorLabel && (
                      <small className="admin-order-variant">{item.colorLabel}</small>
                    )}
                    <small className="admin-muted">
                      {formatEuros(item.unitPriceCents)} × {item.quantity}
                    </small>
                  </label>
                </td>
                <td>{formatEuros(item.lineTotalCents)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={2}>Subtotal{order.pricesIncludeVat === false ? ' excl. VAT' : ''}</td>
              <td>{formatEuros(order.subtotalCents)}</td>
            </tr>
            {order.shippingCents > 0 && (
              <tr>
                <td colSpan={2}>Shipping</td>
                <td>{formatEuros(order.shippingCents)}</td>
              </tr>
            )}
            <tr className="is-total">
              <td colSpan={2}>Total</td>
              <td>{formatEuros(order.totalCents)}</td>
            </tr>
          </tfoot>
        </table>
      </section>

      <section className="admin-detail-col">
        <h3>Customer</h3>
        <p>{displayName(order)}</p>
        <p>
          {customer.email ? <a href={`mailto:${customer.email}`}>{customer.email}</a> : '—'}
          <br />
          {customer.phone ? customer.phone : '—'}
        </p>

        <h3>Ship to</h3>
        <p>
          {displayText(order.address)}
          <br />
          {displayText(order.postalCode)} {displayText(order.city)}
          <br />
          {displayText(order.country)}
        </p>

        {order.notes && (
          <>
            <h3>Notes</h3>
            <p>{order.notes}</p>
          </>
        )}
      </section>

      <section className="admin-detail-col">
        <h3>Payment</h3>
        <p>{paymentLabel(order)}</p>
        <dl className="admin-detail-list">
          {order.couponCodes.length > 0 && (
            <div>
              <dt>{order.couponCodes.length > 1 ? 'Coupon codes' : 'Coupon code'}</dt>
              <dd>{order.couponCodes.join(', ')}</dd>
            </div>
          )}
          <div>
            <dt>Paid</dt>
            <dd>{formatDateTimeOrDash(order.paidAt)}</dd>
          </div>
          <div>
            <dt>Invoice sent</dt>
            <dd>{formatDateTimeOrDash(order.invoiceSentAt)}</dd>
          </div>
        </dl>

        <h3>Shipping</h3>
        {order.fulfillmentStatus === 'processed' ? (
          <dl className="admin-detail-list">
            <div>
              <dt>Transporter</dt>
              <dd>{displayText(order.carrier)}</dd>
            </div>
            <div>
              <dt>Track &amp; trace</dt>
              <dd>{displayText(order.trackingCode)}</dd>
            </div>
            <div>
              <dt>Sent</dt>
              <dd>{formatDateTimeOrDash(order.fulfilledAt)}</dd>
            </div>
          </dl>
        ) : (
          <p className="admin-muted">
            {order.status === 'paid'
              ? 'Not marked as sent yet.'
              : 'Only paid orders are shipped.'}
          </p>
        )}
      </section>
    </div>
  )
}

// In-person sales carry no payment method because the money changed hands on
// the spot. Say that rather than "not available", which reads as a bug.
function paymentLabel(order: AdminOrder): string {
  if (order.paymentMethod) return order.paymentMethod
  if (order.status === 'paid' && order.shippingCents === 0) {
    return 'Paid in person'
  }
  return 'Not available'
}
