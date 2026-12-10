import { useEffect, useMemo, useState } from 'react'
import { fetchShopStock, saveShopStock, type ShopStockProduct } from '../../admin/api'
import { getProduct, products as catalog } from '../../data/products'
import { siteMeta } from '../../lib/seo'
import { useAdmin } from './admin-context'

export function meta() {
  return siteMeta({ title: 'Stock · EarthyGlow Admin', robots: 'noindex, nofollow' })
}

// At or below this many, the product page shows "Only 3 left". Mirrors the
// storefront (ProductPage).
const URGENT = 5

type Filter = 'all' | 'limited' | 'soldOut'
type Flash = { tone: 'success' | 'error'; text: string }

// The shop's own order (collections, then products), like the inventory.
const catalogOrder = new Map(catalog.map((product, index) => [product.id, index]))
function byCatalog(a: ShopStockProduct, b: ShopStockProduct) {
  return (catalogOrder.get(a.id) ?? Infinity) - (catalogOrder.get(b.id) ?? Infinity) || a.name.localeCompare(b.name)
}

function withoutDraft(drafts: Record<string, string>, productId: string) {
  const next = { ...drafts }
  delete next[productId]
  return next
}

// What the field shows: empty for unlimited, the number otherwise.
const fieldValue = (stock: number | null) => (stock === null ? '' : String(stock))

export default function StockPage() {
  const { token } = useAdmin()
  const [products, setProducts] = useState<ShopStockProduct[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [flash, setFlash] = useState<Flash | undefined>(undefined)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  // What is typed but not saved yet, per product id.
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState<string | null>(null)

  useEffect(() => {
    if (!token) return
    let cancelled = false
    fetchShopStock(token)
      .then((next) => {
        if (cancelled) return
        setLoadError('')
        setProducts(next)
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : 'Could not load the stock')
      })
    return () => { cancelled = true }
  }, [token, reloadKey])

  async function save(product: ShopStockProduct) {
    const draft = drafts[product.id]
    if (!token || draft === undefined) return
    const text = draft.trim()
    const number = text === '' ? null : Number(text)
    if (number !== null && (!Number.isInteger(number) || number < 0)) {
      setFlash({ tone: 'error', text: `Enter a whole number for ${product.name}, or leave it empty for unlimited.` })
      return
    }
    // Empty is unlimited, 0 is sold out.
    const shopStock = number
    if (shopStock === product.shopStock) {
      setDrafts((current) => withoutDraft(current, product.id))
      return
    }
    setSaving(product.id)
    try {
      const saved = await saveShopStock(token, product.id, shopStock)
      setProducts((current) => current && current.map((item) => (item.id === saved.id ? saved : item)))
      setDrafts((current) => withoutDraft(current, product.id))
      setFlash({
        tone: 'success',
        text: saved.shopStock === null
          ? `${saved.name} is unlimited again.`
          : saved.shopStock === 0
            ? `${saved.name} is sold out.`
            : `${saved.name}: ${saved.shopStock} left in the shop.`,
      })
    } catch (error) {
      setFlash({ tone: 'error', text: error instanceof Error ? error.message : 'Could not save the stock' })
    } finally {
      setSaving(null)
    }
  }

  const sorted = useMemo(() => [...(products ?? [])].sort(byCatalog), [products])
  const counts = useMemo(() => ({
    limited: sorted.filter((product) => product.shopStock !== null && product.shopStock > 0).length,
    soldOut: sorted.filter((product) => product.shopStock === 0).length,
  }), [sorted])

  const visible = sorted.filter((product) => {
    if (filter === 'limited' && !(product.shopStock !== null && product.shopStock > 0)) return false
    if (filter === 'soldOut' && product.shopStock !== 0) return false
    const needle = query.trim().toLowerCase()
    return needle === '' || product.name.toLowerCase().includes(needle)
  })

  return (
    <div className="admin-page">
      <header className="admin-page-head">
        <div>
          <h1>Stock</h1>
          <p className="admin-page-sub">
            How many of each product customers can still order on the website, over all its sizes and colours.
            Leave it empty for unlimited, enter 0 for sold out. Paid and pending web orders count it down; a payment
            that fails or expires gives it back. At {URGENT} or fewer the product page says &ldquo;Only 3 left&rdquo;.
            Separate from the inventory.
          </p>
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

      <div className="admin-toolbar">
        <div className="admin-filters" role="group" aria-label="Filter the stock">
          {([
            ['all', 'All', null],
            ['limited', 'Limited', counts.limited],
            ['soldOut', 'Sold out', counts.soldOut],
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
          <div className="admin-search">
            <input
              type="search"
              value={query}
              placeholder="Search product"
              aria-label="Search the stock"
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
        {products === null ? (
          <p className="admin-muted">{loadError ? '' : 'Loading the stock…'}</p>
        ) : visible.length === 0 ? (
          <p className="admin-empty-inline">Nothing matches.</p>
        ) : (
          <ul className="admin-inventory-list">
            {visible.map((product) => {
              const info = getProduct(product.id)
              const image = info?.images?.[0] ?? info?.image
              const draft = drafts[product.id]
              return (
                <li key={product.id} className="admin-inventory-product">
                  <div className="admin-inventory-row admin-stock-row">
                    <span className="admin-inventory-name">
                      {image && <img src={image} alt="" width={40} height={40} loading="lazy" />}
                      <strong>{product.name}</strong>
                    </span>
                    <StockStatus stock={product.shopStock} />
                    <input
                      type="number"
                      inputMode="numeric"
                      min={0}
                      step={1}
                      className="admin-stock-input"
                      placeholder="Unlimited"
                      aria-label={`Stock for ${product.name}`}
                      value={draft ?? fieldValue(product.shopStock)}
                      disabled={saving === product.id}
                      onChange={(event) => setDrafts((current) => ({ ...current, [product.id]: event.target.value }))}
                      onBlur={() => void save(product)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') event.currentTarget.blur()
                        if (event.key === 'Escape') {
                          setDrafts((current) => withoutDraft(current, product.id))
                          event.currentTarget.blur()
                        }
                      }}
                    />
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}

function StockStatus({ stock }: { stock: number | null }) {
  if (stock === null) return <span className="admin-inventory-make is-none">Unlimited</span>
  if (stock === 0) {
    return (
      <span className="admin-inventory-make is-out">
        <strong>Sold out</strong>
        <small>Enter a new number to sell again</small>
      </span>
    )
  }
  return (
    <span className={`admin-inventory-make${stock <= URGENT ? ' is-low' : ''}`}>
      <strong>{stock}</strong> left
      {stock <= URGENT && <small>&ldquo;Only {stock} left&rdquo; on the product page</small>}
    </span>
  )
}
