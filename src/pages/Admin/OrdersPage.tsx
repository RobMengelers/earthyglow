import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router'
import {
  ADMIN_STATUSES,
  fetchAdminOrders,
  formatEuros,
  refundAdminOrder,
  deleteAdminOrder,
  setOrderItemChecked,
  updateFulfillment,
  type AdminOrder,
  type AdminOrderItem,
} from '../../admin/api'
import { useAdmin } from './admin-context'
import { siteMeta } from '../../lib/seo'
import { FulfillmentDialog } from './components/FulfillmentDialog'
import { Modal } from './components/Modal'
import { OrdersTable, type OrderRowAction } from './components/OrdersTable'
import { StatusFilter, type FulfilmentFilter } from './components/StatusFilter'
import { ToMakePanel } from './components/ToMakePanel'

type Flash = { tone: 'success' | 'error'; text: string } | undefined

// The pages loaded so far for one set of filters. Tagged with the filters it
// belongs to so a change shows the loading state without a flash of old rows.
type OrdersView = {
  key: string
  orders: AdminOrder[]
  stats: Record<string, number>
  todoCount: number
  doneCount: number
  total: number
  paidTotalCents: number
  nextCursor: string | null
}

export function meta() {
  return siteMeta({ title: 'Orders · EarthyGlow Admin', robots: 'noindex, nofollow' })
}

export default function OrdersPage() {
  const { token } = useAdmin()
  const location = useLocation()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()

  // The whole view lives in the URL so a filtered list can be shared and the
  // back button behaves. With no filter in the URL, the fulfilment to-do is
  // the default view.
  const statusParam = searchParams.get('status')
  const fulfilmentParam = searchParams.get('fulfilment')
  const fulfilment: FulfilmentFilter =
    fulfilmentParam === 'open' || fulfilmentParam === 'processed'
      ? fulfilmentParam
      : searchParams.has('fulfilment') || searchParams.has('status')
        ? null
        : 'open'
  const status =
    fulfilment === 'open'
      ? 'paid'
      : fulfilment === 'processed'
        ? 'all'
        : statusParam !== null && ADMIN_STATUSES.includes(statusParam)
          ? statusParam
          : 'all'
  const query = searchParams.get('q') ?? ''
  const isTodo = fulfilment === 'open'
  const isDone = fulfilment === 'processed'

  const [reloadKey, setReloadKey] = useState(0)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [flash, setFlash] = useState<Flash>(undefined)
  const [dialog, setDialog] = useState<
    | { kind: 'fulfil'; order: AdminOrder }
    | { kind: 'refund'; order: AdminOrder }
    | { kind: 'delete'; order: AdminOrder }
    | null
  >(null)
  const noticeShown = useRef(false)
  // Bumped after anything that changes what is left to make (a tick, a sent,
  // refunded or deleted order), so the "To make" totals reload.
  const [toMakeVersion, setToMakeVersion] = useState(0)
  const bumpToMake = () => setToMakeVersion((n) => n + 1)

  const filtersKey = `${token ?? ''}|${status}|${fulfilment ?? ''}|${query}|${reloadKey}`
  const [view, setView] = useState<OrdersView | null>(null)
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)

  useEffect(() => {
    if (!token) return
    let cancelled = false
    // Filters live on the server now, so the search box debounces slightly to
    // avoid firing a request for every keystroke.
    const handle = setTimeout(() => {
      fetchAdminOrders(token, {
        status: status === 'all' ? undefined : status,
        q: query || undefined,
        fulfilment: fulfilment ?? undefined,
      })
        .then((result) => {
          if (cancelled) return
          setFailure(null)
          setView({
            key: filtersKey,
            orders: result.orders,
            stats: result.stats,
            todoCount: result.todoCount,
            doneCount: result.doneCount,
            total: result.total,
            paidTotalCents: result.paidTotalCents,
            nextCursor: result.nextCursor,
          })
        })
        .catch((error: unknown) => {
          if (cancelled) return
          setFailure({
            key: filtersKey,
            message: error instanceof Error ? error.message : 'Could not load orders',
          })
        })
    }, query ? 250 : 0)

    return () => { cancelled = true; clearTimeout(handle) }
  }, [token, status, fulfilment, query, filtersKey])

  // Coming back from "new order" carries its outcome in the route state, so the
  // message survives the redirect without a global store.
  useEffect(() => {
    const notice = (location.state as { notice?: string } | null)?.notice
    if (!notice || noticeShown.current) return
    noticeShown.current = true
    setFlash({ tone: 'success', text: notice })
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null })
  }, [location.state, location.pathname, location.search, navigate])

  const data = view?.key === filtersKey ? view : null
  const loadError = failure?.key === filtersKey ? failure.message : ''
  const loading = data === null && loadError === ''
  const hasFilters = query !== '' || isDone || (!isTodo && status !== 'all')

  async function loadMore() {
    if (!token || !data || !data.nextCursor || loadingMore) return
    setLoadingMore(true)
    try {
      const next = await fetchAdminOrders(token, {
        status: status === 'all' ? undefined : status,
        q: query || undefined,
        fulfilment: fulfilment ?? undefined,
        cursor: data.nextCursor,
      })
      setView((current) =>
        current && current.key === filtersKey
          ? {
              ...current,
              orders: [...current.orders, ...next.orders],
              nextCursor: next.nextCursor,
            }
          : current,
      )
    } catch (error) {
      setFlash({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not load more orders',
      })
    } finally {
      setLoadingMore(false)
    }
  }

  function updateParams(
    patch: Record<string, string | null>,
    options?: { replace?: boolean },
  ) {
    const next = new URLSearchParams(searchParams)
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === '') next.delete(key)
      else next.set(key, value)
    }
    // Changing the view closes the row that no longer makes sense to keep open.
    setExpanded(null)
    setSearchParams(next, { replace: options?.replace ?? false })
  }

  function applyUpdate(order: AdminOrder) {
    bumpToMake()
    setView((current) =>
      current
        ? {
            ...current,
            orders: current.orders.map((item) =>
              item.id === order.id ? order : item,
            ),
          }
        : current,
    )
  }

  // Ticks show straight away and roll back if the save fails, so working
  // through an order never waits on the network.
  function setItemChecked(order: AdminOrder, item: AdminOrderItem, checked: boolean) {
    const patch = (value: boolean) =>
      setView((current) =>
        current
          ? {
              ...current,
              orders: current.orders.map((row) =>
                row.id === order.id
                  ? { ...row, items: row.items.map((line) => (line.id === item.id ? { ...line, checked: value } : line)) }
                  : row,
              ),
            }
          : current,
      )
    if (!token) return
    patch(checked)
    setOrderItemChecked(token, order.id, item.id, checked).then(bumpToMake, (error: unknown) => {
      patch(!checked)
      setFlash({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not update the order line.',
      })
    })
  }

  async function sendOrder(order: AdminOrder, carrier: string, trackingCode: string, skipEmail: boolean) {
    if (!token) return
    setBusy(true)
    try {
      applyUpdate(
        await updateFulfillment(token, order.id, {
          status: 'processed',
          carrier,
          trackingCode,
          skipEmail,
        }),
      )
      setDialog(null)
      setFlash({
        tone: 'success',
        text: `${order.orderNumber} marked as sent.`,
      })
    } catch (error) {
      setFlash({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not update fulfilment.',
      })
    } finally {
      setBusy(false)
    }
  }

  async function deleteOrder(order: AdminOrder) {
    if (!token) return
    setBusy(true)
    try {
      await deleteAdminOrder(token, order.id)
      setDialog(null)
      setExpanded(null)
      // Reload rather than drop the row locally, so the counts stay right too.
      setReloadKey((key) => key + 1)
      setFlash({
        tone: 'success',
        text: `${order.orderNumber} deleted.${order.stockDeductedAt ? ' Its products are back in the inventory.' : ''}`,
      })
    } catch (error) {
      setFlash({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not delete the order.',
      })
    } finally {
      setBusy(false)
    }
  }

  async function refundOrder(order: AdminOrder) {
    if (!token) return
    setBusy(true)
    try {
      applyUpdate(await refundAdminOrder(token, order.id))
      setDialog(null)
      setFlash({
        tone: 'success',
        text: `${order.orderNumber} refunded and the customer was notified.`,
      })
    } catch (error) {
      setFlash({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not refund.',
      })
    } finally {
      setBusy(false)
    }
  }

  const count = data?.total ?? 0
  const loaded = data?.orders.length ?? 0

  return (
    <div className="admin-page">
      <header className="admin-page-head">
        <div>
          <h1>Orders</h1>
          <p className="admin-page-sub">
            {loading || !data
              ? isTodo
                ? 'Paid orders still waiting to be sent.'
                : isDone
                  ? 'Orders that have been sent.'
                  : 'Everything bought online and in the shop.'
              : `${count} ${isTodo ? 'to send' : isDone ? 'sent' : 'in view'} · ${formatEuros(data.paidTotalCents)} paid${
                  loaded < count ? ` · showing ${loaded}` : ''
                }`}
          </p>
        </div>
        <div className="admin-page-actions">
          <Link to="/admin/orders/new" className="btn btn-primary">
            + New order
          </Link>
        </div>
      </header>

      <div className="admin-toolbar">
        <StatusFilter
          value={status}
          fulfilment={fulfilment}
          counts={data?.stats ?? {}}
          todoCount={data?.todoCount ?? 0}
          doneCount={data?.doneCount ?? 0}
          onChange={(next) =>
            updateParams({
              status: next.status,
              fulfilment: next.fulfilment,
            })
          }
        />
        <div className="admin-toolbar-right">
          <div className="admin-search">
            <input
              type="search"
              value={query}
              placeholder="Search order, customer or city"
              aria-label="Search orders"
              onChange={(event) =>
                updateParams({ q: event.target.value || null }, { replace: true })
              }
            />
            {query !== '' && (
              <button
                type="button"
                className="admin-search-clear"
                onClick={() => updateParams({ q: null })}
                aria-label="Clear search"
              >
                ×
              </button>
            )}
          </div>
        </div>
      </div>

      {isTodo && <ToMakePanel token={token} refreshKey={`${reloadKey}|${toMakeVersion}`} />}

      {flash && (
        <p className={`admin-flash is-${flash.tone}`} role="status">
          <span>{flash.text}</span>
          <button type="button" onClick={() => setFlash(undefined)} aria-label="Dismiss">
            ×
          </button>
        </p>
      )}

      {loading && <p className="admin-note">Loading orders…</p>}

      {loadError !== '' && (
        <p className="form-note is-error">
          {loadError}{' '}
          <button
            type="button"
            className="admin-link-button"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            Try again
          </button>
        </p>
      )}

      {data && data.orders.length === 0 && (
        <div className="admin-empty">
          <h2>
            {isTodo && query === ''
              ? 'Nothing to send'
              : hasFilters
                ? 'Nothing matches'
                : 'No orders here yet'}
          </h2>
          <p>
            {isTodo && query === ''
              ? 'Paid orders that still need sending will appear here.'
              : hasFilters
                ? 'Try another filter, or clear the search.'
                : 'Online orders and sales recorded in the shop both land here.'}
          </p>
          {!hasFilters && !isTodo && (
            <Link to="/admin/orders/new" className="btn btn-primary">
              Record a sale
            </Link>
          )}
        </div>
      )}

      {data && data.orders.length > 0 && (
        <>
          <OrdersTable
            orders={data.orders}
            token={token ?? ''}
            expanded={expanded}
            onToggleExpand={(id) => setExpanded((current) => (current === id ? null : id))}
            onItemChecked={setItemChecked}
            onAction={(action: OrderRowAction, order: AdminOrder) =>
              setDialog(
                action === 'process'
                  ? { kind: 'fulfil', order }
                  : action === 'delete'
                    ? { kind: 'delete', order }
                    : { kind: 'refund', order },
              )
            }
          />

          {data.nextCursor && (
            <div className="admin-load-more">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void loadMore()}
                disabled={loadingMore}
              >
                {loadingMore
                  ? 'Loading…'
                  : `Load more (${data.total - data.orders.length} older)`}
              </button>
            </div>
          )}

          {dialog?.kind === 'fulfil' && (
            <FulfillmentDialog
              order={dialog.order}
              busy={busy}
              onClose={() => setDialog(null)}
              onConfirm={({ carrier, trackingCode, skipEmail }) =>
                void sendOrder(dialog.order, carrier, trackingCode, skipEmail)
              }
            />
          )}
          {dialog?.kind === 'refund' && (
            <RefundDialog
              order={dialog.order}
              busy={busy}
              onClose={() => setDialog(null)}
              onConfirm={() => void refundOrder(dialog.order)}
            />
          )}
          {dialog?.kind === 'delete' && (
            <DeleteDialog
              order={dialog.order}
              busy={busy}
              onClose={() => setDialog(null)}
              onConfirm={() => void deleteOrder(dialog.order)}
            />
          )}
        </>
      )}
    </div>
  )
}

function RefundDialog({
  order,
  busy,
  onClose,
  onConfirm,
}: {
  order: AdminOrder
  busy: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <Modal
      title="Refund"
      description="The payment provider is asked for the money back and the customer is emailed. This cannot be undone here."
      onClose={onClose}
    >
      <div className="admin-confirmation">
        <strong>
          {order.orderNumber} · {formatEuros(order.totalCents)}
        </strong>
        <span>{order.customer.email ?? `${order.customer.firstName} ${order.customer.lastName}`}</span>
      </div>
      <div className="admin-modal-actions">
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Keep the order
        </button>
        <button type="button" className="btn btn-danger" onClick={onConfirm} disabled={busy}>
          {busy ? 'Refunding…' : 'Refund anyway'}
        </button>
      </div>
    </Modal>
  )
}

function DeleteDialog({
  order,
  busy,
  onClose,
  onConfirm,
}: {
  order: AdminOrder
  busy: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <Modal
      title="Delete custom order"
      description="The order and its invoice are removed. If it was already sent, its products go back into the inventory. If you already gave the customer the invoice, keep a copy for your books first. This cannot be undone."
      onClose={onClose}
    >
      <div className="admin-confirmation">
        <strong>
          {order.orderNumber} · {formatEuros(order.totalCents)}
        </strong>
        <span>{order.customer.email ?? `${order.customer.firstName} ${order.customer.lastName}`}</span>
      </div>
      <div className="admin-modal-actions">
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Keep the order
        </button>
        <button type="button" className="btn btn-danger" onClick={onConfirm} disabled={busy}>
          {busy ? 'Deleting…' : 'Delete order'}
        </button>
      </div>
    </Modal>
  )
}
