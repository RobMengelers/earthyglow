import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import {
  adjustInventory,
  fetchInventory,
  type InventoryProduct,
  type InventoryResponse,
  type InventoryVersion,
} from '../../admin/api'
import { getProduct, products as catalog } from '../../data/products'
import { siteMeta } from '../../lib/seo'
import { useAdmin } from './admin-context'

export function meta() {
  return siteMeta({ title: 'Inventory · EarthyGlow Admin', robots: 'noindex, nofollow' })
}

// At or below this many, "can still make" turns amber: time to order.
const LOW = 3

type Filter = 'all' | 'shelf' | 'low'
type Flash = { tone: 'success' | 'error'; text: string }

const versionKey = (productId: string, version: { variantId: string; colorId: string }) =>
  `${productId}|${version.variantId}|${version.colorId}`

// The shop's own order (collections, then products), so the list reads like the
// store; anything not in the static catalog goes last, by name.
const catalogOrder = new Map(catalog.map((product, index) => [product.id, index]))
function byCatalog(a: InventoryProduct, b: InventoryProduct) {
  return (catalogOrder.get(a.id) ?? Infinity) - (catalogOrder.get(b.id) ?? Infinity) || a.name.localeCompare(b.name)
}

function productSummary(product: InventoryProduct) {
  const onShelf = product.versions.reduce((sum, version) => sum + version.stock, 0)
  const makeable = product.versions.map((version) => version.canMake).filter((n): n is number => n !== null)
  return {
    onShelf,
    noRecipe: makeable.length === 0,
    minMake: makeable.length ? Math.min(...makeable) : null,
    maxMake: makeable.length ? Math.max(...makeable) : null,
  }
}

function makeTone(canMake: number | null) {
  if (canMake === null) return ' is-none'
  if (canMake === 0) return ' is-out'
  if (canMake <= LOW) return ' is-low'
  return ''
}

export default function InventoryPage() {
  const { token } = useAdmin()
  const [data, setData] = useState<InventoryResponse | null>(null)
  const [loadError, setLoadError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [flash, setFlash] = useState<Flash | undefined>(undefined)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<Set<string>>(new Set())
  // On: + and − use and give back the recipe's materials. Off: only the shelf
  // count changes. Starts on with every visit, so it is never left off by accident.
  const [useMaterials, setUseMaterials] = useState(true)
  // Clicks still on their way to the server. The answer of the last one wins;
  // earlier answers would briefly undo the clicks made after them.
  const inFlight = useRef(0)

  useEffect(() => {
    if (!token) return
    let cancelled = false
    fetchInventory(token)
      .then((next) => {
        if (cancelled) return
        setLoadError('')
        setData(next)
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : 'Could not load the inventory')
      })
    return () => { cancelled = true }
  }, [token, reloadKey])

  async function adjust(product: InventoryProduct, version: InventoryVersion, delta: number) {
    if (!token) return
    const key = versionKey(product.id, version)
    // Show the new count at once; the server's answer then fills in what the
    // materials can still make.
    setData((current) => current && {
      products: current.products.map((item) => item.id !== product.id ? item : {
        ...item,
        versions: item.versions.map((v) => versionKey(item.id, v) === key ? { ...v, stock: v.stock + delta } : v),
      }),
    })
    inFlight.current++
    try {
      const next = await adjustInventory(token, { productId: product.id, variantId: version.variantId, colorId: version.colorId, delta, useMaterials })
      inFlight.current--
      if (inFlight.current === 0) setData(next)
    } catch (error) {
      inFlight.current--
      setFlash({ tone: 'error', text: error instanceof Error ? error.message : 'Could not change the stock' })
      setReloadKey((n) => n + 1)
    }
  }

  const sorted = useMemo(() => [...(data?.products ?? [])].sort(byCatalog), [data])

  // Materials that hold products back: the tightest ingredient of every
  // version that can make LOW or fewer, grouped so one line names what to order.
  const shortages = useMemo(() => {
    const byMaterial = new Map<string, { out: boolean; products: Set<string> }>()
    for (const product of sorted) {
      for (const version of product.versions) {
        if (version.canMake === null || version.canMake > LOW || !version.limitedBy) continue
        const entry = byMaterial.get(version.limitedBy) ?? { out: false, products: new Set<string>() }
        entry.out ||= version.canMake === 0
        entry.products.add(product.name)
        byMaterial.set(version.limitedBy, entry)
      }
    }
    return [...byMaterial.entries()]
      .map(([material, entry]) => ({ material, out: entry.out, products: [...entry.products] }))
      .sort((a, b) => Number(b.out) - Number(a.out) || b.products.length - a.products.length)
  }, [sorted])

  const needle = query.trim().toLowerCase()
  const visible = sorted
    .map((product) => {
      const nameHit = !needle || product.name.toLowerCase().includes(needle)
      const versions = product.versions.filter((version) => {
        if (!nameHit && !version.label.toLowerCase().includes(needle)) return false
        if (filter === 'shelf') return version.stock !== 0
        if (filter === 'low') return version.canMake !== null && version.canMake <= LOW
        return true
      })
      return { product, versions }
    })
    .filter(({ versions }) => versions.length > 0)

  const totals = sorted.reduce(
    (sum, product) => {
      const summary = productSummary(product)
      return {
        onShelf: sum.onShelf + summary.onShelf,
        low: sum.low + product.versions.filter((v) => v.canMake !== null && v.canMake <= LOW).length,
      }
    },
    { onShelf: 0, low: 0 },
  )

  // Searching or filtering opens the matching products, so the hits are visible.
  const expandAll = needle !== '' || filter !== 'all'

  function toggle(id: string) {
    setOpen((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="admin-page">
      <header className="admin-page-head">
        <div>
          <h1>Inventory</h1>
          <p className="admin-page-sub">
            Finished products on the shelf. + uses the recipe&apos;s materials, − gives them back;
            switch off Use materials to change only the count. Sending an order takes its products
            off. The shop itself never looks at this.
          </p>
        </div>
        <div className="admin-page-actions">
          <Link to="/admin/materials" className="btn btn-ghost">
            Materials &amp; recipes
          </Link>
        </div>
      </header>

      {loadError !== '' && (
        <p className="form-note is-error">
          {loadError}{' '}
          <button type="button" className="admin-link-button" onClick={() => setReloadKey((key) => key + 1)}>
            Try again
          </button>
        </p>
      )}

      {flash && (
        <p className={`admin-flash is-${flash.tone}`} role="status">
          <span>{flash.text}</span>
          <button type="button" onClick={() => setFlash(undefined)} aria-label="Dismiss">
            ×
          </button>
        </p>
      )}

      {!useMaterials && (
        <p className="admin-flash is-info" role="status">
          <span>+ and − now change only the shelf count; the materials stay as they are.</span>
        </p>
      )}

      {shortages.length > 0 && (
        <section className="admin-panel admin-inventory-short">
          <header className="admin-panel-head">
            <h2>Order soon</h2>
            <span className="admin-muted">Materials for {LOW} or fewer of these</span>
          </header>
          <ul>
            {shortages.map((shortage) => (
              <li key={shortage.material}>
                <strong className={shortage.out ? 'is-out' : 'is-low'}>{shortage.material}</strong>
                <span>{shortage.products.join(', ')}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="admin-toolbar">
        <div className="admin-filters" role="group" aria-label="Filter the inventory">
          {([
            ['all', 'All', null],
            ['shelf', 'On the shelf', totals.onShelf],
            ['low', 'Low on materials', totals.low],
          ] as const).map(([value, label, count]) => (
            <button
              key={value}
              type="button"
              className={`admin-filter is-plain${filter === value ? ' is-active' : ''}`}
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}
              {count !== null && <span className="admin-filter-count">{count}</span>}
            </button>
          ))}
        </div>
        <div className="admin-toolbar-right">
          <label className={`admin-inventory-materials${useMaterials ? '' : ' is-off'}`}>
            <input type="checkbox" role="switch" checked={useMaterials} onChange={(event) => setUseMaterials(event.target.checked)} />
            <span>Use materials</span>
          </label>
          <div className="admin-search">
            <input
              type="search"
              value={query}
              placeholder="Search product or colour"
              aria-label="Search the inventory"
              onChange={(event) => setQuery(event.target.value)}
            />
            {query !== '' && (
              <button type="button" className="admin-search-clear" onClick={() => setQuery('')} aria-label="Clear search">
                ×
              </button>
            )}
          </div>
        </div>
      </div>

      <section className="admin-panel admin-inventory">
        {data === null ? (
          <p className="admin-muted">{loadError ? '' : 'Loading the inventory…'}</p>
        ) : visible.length === 0 ? (
          <p className="admin-empty-inline">Nothing matches.</p>
        ) : (
          <ul className="admin-inventory-list">
            {visible.map(({ product, versions }) => {
              const summary = productSummary(product)
              const single = product.versions.length === 1
              const expanded = !single && (expandAll || open.has(product.id))
              const info = getProduct(product.id)
              const image = info?.images?.[0] ?? info?.image
              return (
                <li key={product.id} className={`admin-inventory-product${expanded ? ' is-open' : ''}`}>
                  <div className="admin-inventory-row">
                    {single ? (
                      <span className="admin-inventory-name">
                        {image && <img src={image} alt="" width={40} height={40} loading="lazy" />}
                        <strong>{product.name}</strong>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="admin-inventory-name is-toggle"
                        aria-expanded={expanded}
                        onClick={() => toggle(product.id)}
                      >
                        {image && <img src={image} alt="" width={40} height={40} loading="lazy" />}
                        <span className="admin-inventory-title">
                          <strong>{product.name}</strong>
                          <span className="admin-muted">{product.versions.length} versions</span>
                        </span>
                        <span className="admin-inventory-chevron" aria-hidden="true">›</span>
                      </button>
                    )}
                    <MakeFigure
                      canMake={single ? product.versions[0].canMake : summary.minMake}
                      upTo={single ? null : summary.maxMake}
                      limitedBy={single ? product.versions[0].limitedBy : null}
                    />
                    {single ? (
                      <Stepper version={product.versions[0]} name={product.name} onAdjust={(delta) => adjust(product, product.versions[0], delta)} />
                    ) : (
                      <span className={`admin-inventory-total${summary.onShelf < 0 ? ' is-negative' : ''}`}>
                        <strong>{summary.onShelf}</strong> on the shelf
                      </span>
                    )}
                  </div>
                  {expanded && (
                    <ul className="admin-inventory-versions">
                      {versions.map((version) => (
                        <li key={versionKey(product.id, version)} className="admin-inventory-row is-version">
                          <span className="admin-inventory-version">{version.label}</span>
                          <MakeFigure canMake={version.canMake} upTo={null} limitedBy={version.limitedBy} />
                          <Stepper
                            version={version}
                            name={`${product.name} ${version.label}`}
                            onAdjust={(delta) => adjust(product, version, delta)}
                          />
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}

// "Can still make": one number per version; for a product with versions the
// range across them, since they share materials and cannot all be made at once.
function MakeFigure({ canMake, upTo, limitedBy }: { canMake: number | null; upTo: number | null; limitedBy: string | null }) {
  if (canMake === null) {
    return <span className="admin-inventory-make is-none">No recipe</span>
  }
  const range = upTo !== null && upTo !== canMake ? `${canMake}–${upTo}` : String(canMake)
  return (
    <span className={`admin-inventory-make${makeTone(canMake)}`}>
      <strong>{range}</strong> can still make
      {limitedBy && canMake <= LOW && <small>short on {limitedBy.toLowerCase()}</small>}
    </span>
  )
}

function Stepper({ version, name, onAdjust }: { version: InventoryVersion; name: string; onAdjust: (delta: number) => void }) {
  return (
    <span className="admin-stepper">
      <button type="button" onClick={() => onAdjust(-1)} aria-label={`One less ${name}`}>−</button>
      <output className={version.stock < 0 ? 'is-negative' : undefined} aria-label={`${name} on the shelf`}>
        {version.stock}
      </output>
      <button type="button" onClick={() => onAdjust(1)} aria-label={`One more ${name}`}>+</button>
    </span>
  )
}
