import { useEffect, useMemo, useState } from 'react'
import { fetchToMake, type ToMakeLine, type ToMakeResponse } from '../../../admin/api'
import { getProduct, products as catalog } from '../../../data/products'

// The shop's own order, so the list reads like the store.
const catalogOrder = new Map(catalog.map((product, index) => [product.id, index]))

type ProductGroup = { key: string; productId: string; name: string; custom: boolean; total: number; versions: ToMakeLine[] }

// A custom item has no product, but its name often is one ("Winter Wonderland"
// for the Winter Wonderland Candle): borrow that product's photo when it is.
const byName = new Map(catalog.map((product) => [product.name.toLowerCase(), product]))
function customImage(name: string) {
  const lower = name.trim().toLowerCase()
  return (byName.get(lower) ?? byName.get(`${lower} candle`))?.image
}

// One group per product with its versions (size / colour) under it, most
// needed versions first.
function groupByProduct(lines: ToMakeLine[]): ProductGroup[] {
  const groups = new Map<string, ProductGroup>()
  for (const line of lines) {
    // Custom items are all product "custom": each name is its own group.
    const custom = Boolean(line.custom)
    const key = custom ? `custom:${line.name.toLowerCase()}` : line.productId
    const group = groups.get(key) ?? { key, productId: line.productId, name: line.name, custom, total: 0, versions: [] }
    group.total += line.quantity
    group.versions.push(line)
    groups.set(key, group)
  }
  return [...groups.values()]
    .map((group) => ({ ...group, versions: group.versions.sort((a, b) => b.quantity - a.quantity) }))
    // Shop products first in shop order, then the custom items by name.
    .sort((a, b) =>
      Number(a.custom) - Number(b.custom) ||
      (catalogOrder.get(a.productId) ?? Infinity) - (catalogOrder.get(b.productId) ?? Infinity) || a.name.localeCompare(b.name))
}

const versionLabel = (line: ToMakeLine) => [line.variantLabel, line.colorLabel].filter(Boolean).join(' · ')

// Everything the to-do orders still need, added up, so a whole batch can be
// poured in one go. Reloads whenever refreshKey changes (a tick, a sent order).
export function ToMakePanel({ token, refreshKey }: { token: string | null; refreshKey: string }) {
  const [data, setData] = useState<ToMakeResponse | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!token) return
    let cancelled = false
    fetchToMake(token)
      .then((next) => {
        if (cancelled) return
        setError('')
        setData(next)
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Could not load what to make')
      })
    return () => { cancelled = true }
  }, [token, refreshKey])

  const groups = useMemo(() => groupByProduct(data?.lines ?? []), [data])
  const total = groups.reduce((sum, group) => sum + group.total, 0)

  if (error) return <p className="form-note is-error">{error}</p>
  if (!data || (total === 0 && data.ticked === 0)) return null

  return (
    <section className="admin-panel admin-to-make" aria-label="To make">
      <header className="admin-panel-head">
        <h2>To make</h2>
        <span className="admin-muted">
          {total === 0
            ? 'Everything is made — only sending left'
            : `${total} item${total === 1 ? '' : 's'} for ${data.orders} order${data.orders === 1 ? '' : 's'}`}
          {data.ticked > 0 && ` · ${data.ticked} already ticked off`}
        </span>
      </header>
      {groups.length > 0 && (
        <ul className="admin-to-make-list">
          {groups.map((group) => {
            const image = group.custom ? customImage(group.name) : getProduct(group.productId)?.image
            const plain = group.custom || (group.versions.length === 1 && versionLabel(group.versions[0]) === '')
            return (
              <li key={group.key} className="admin-to-make-product">
                <span className="admin-to-make-count">{group.total}×</span>
                {image ? <img src={image} alt="" width={36} height={36} loading="lazy" /> : <span className="admin-to-make-noimage" />}
                <div className="admin-to-make-body">
                  <strong>
                    {group.name}
                    {group.custom && <span className="admin-to-make-tag">Custom</span>}
                  </strong>
                  {!plain && (
                    <ul className="admin-to-make-versions">
                      {group.versions.map((line) => (
                        <li key={versionLabel(line) || 'plain'}>
                          <b>{line.quantity}×</b> {versionLabel(line) || 'No option'}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
