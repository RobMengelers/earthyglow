import { useEffect, useMemo, useState } from 'react'
import { fetchToMake, type ToMakeLine, type ToMakeResponse } from '../../../admin/api'
import { getProduct, products as catalog } from '../../../data/products'

// The shop's own order, so the list reads like the store.
const catalogOrder = new Map(catalog.map((product, index) => [product.id, index]))

type ProductGroup = { productId: string; name: string; total: number; versions: ToMakeLine[] }

// One group per product with its versions (size / colour) under it, most
// needed versions first.
function groupByProduct(lines: ToMakeLine[]): ProductGroup[] {
  const groups = new Map<string, ProductGroup>()
  for (const line of lines) {
    const key = line.productId || line.name
    const group = groups.get(key) ?? { productId: line.productId, name: line.name, total: 0, versions: [] }
    group.total += line.quantity
    group.versions.push(line)
    groups.set(key, group)
  }
  return [...groups.values()]
    .map((group) => ({ ...group, versions: group.versions.sort((a, b) => b.quantity - a.quantity) }))
    .sort((a, b) =>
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
            const info = getProduct(group.productId)
            const image = info?.image
            const plain = group.versions.length === 1 && versionLabel(group.versions[0]) === ''
            return (
              <li key={group.productId || group.name} className="admin-to-make-product">
                <span className="admin-to-make-count">{group.total}×</span>
                {image ? <img src={image} alt="" width={36} height={36} loading="lazy" /> : <span className="admin-to-make-noimage" />}
                <div className="admin-to-make-body">
                  <strong>{group.name}</strong>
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
