import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { getProduct, type Product, type ProductColor, type ProductVariant } from '../data/products'
import { capToStock, fetchCatalog, reconcileCatalogItems, shopStockFrom, type ShopStock } from './catalog'
import { COUPON_ALREADY_APPLIED, INVALID_COUPON, TOO_MANY_COUPONS, validateCoupon } from './coupons'
import { useLocale } from '../i18n'
import { centsToEuros, trackEvent } from '../lib/analytics'
import {
  CartContext,
  MAX_COUPONS,
  calcTotals,
  type AppliedCoupon,
  type CartContextValue,
  type CartItem,
} from './CartContext'

const STORAGE_KEY = 'earthyglow-cart-v1'
const COUPON_STORAGE_KEY = 'earthyglow-coupons-v2'
// Where a single code was kept before several could be applied; read once so
// a code typed before the update is not lost.
const LEGACY_COUPON_STORAGE_KEY = 'earthyglow-coupon-v1'

function isCartItem(value: unknown): value is CartItem {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Partial<CartItem>
  return (
    typeof item.id === 'string' &&
    typeof item.productId === 'string' &&
    typeof item.name === 'string' &&
    typeof item.priceCents === 'number' &&
    // Older carts predate the image field (or stored a since-renamed path);
    // missing images are healed from the catalog in loadItems below.
    (item.image === undefined || typeof item.image === 'string') &&
    typeof item.collectionTitle === 'string' &&
    typeof item.quantity === 'number' &&
    item.quantity > 0 &&
    (item.colorId === undefined || typeof item.colorId === 'string') &&
    (item.colorLabel === undefined || typeof item.colorLabel === 'string')
  )
}

// The image is a snapshot taken when the line was added. Re-resolve it from
// the catalog on every load so renamed or replaced photography never leaves
// a stale path behind (a 404 renders as an empty thumbnail).
function withCatalogImage(item: CartItem): CartItem {
  const stored = typeof item.image === 'string' ? item.image : ''
  const image = getProduct(item.productId)?.image ?? stored
  return image === item.image ? item : { ...item, image }
}

function loadItems(): CartItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isCartItem).map(withCatalogImage)
  } catch {
    return []
  }
}

// The coupons are remembered so a customer who typed a code does not have to
// type it again after a reload. It is only a convenience: the checkout sends
// the codes along and the server checks them again.
function toAppliedCoupon(value: unknown): AppliedCoupon | null {
  if (typeof value !== 'object' || value === null) return null
  const coupon = value as Partial<AppliedCoupon>
  if (typeof coupon.code !== 'string' || typeof coupon.type !== 'string') {
    return null
  }
  return {
    code: coupon.code,
    type: coupon.type as AppliedCoupon['type'],
    percentOff: coupon.percentOff ?? null,
    amountOffCents: coupon.amountOffCents ?? null,
    summary: coupon.summary ?? '',
    description: coupon.description ?? null,
  }
}

function loadCoupons(): AppliedCoupon[] {
  try {
    const raw = localStorage.getItem(COUPON_STORAGE_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed
        .map(toAppliedCoupon)
        .filter((coupon): coupon is AppliedCoupon => coupon !== null)
        .slice(0, MAX_COUPONS)
    }
    const legacy = localStorage.getItem(LEGACY_COUPON_STORAGE_KEY)
    if (!legacy) return []
    localStorage.removeItem(LEGACY_COUPON_STORAGE_KEY)
    const coupon = toAppliedCoupon(JSON.parse(legacy))
    return coupon ? [coupon] : []
  } catch {
    return []
  }
}

export function CartProvider({ children }: { children: ReactNode }) {
  // Cart contents live in localStorage, which does not exist on the server.
  // Start empty on both server and client, then hydrate after mount so the
  // server-rendered markup matches the first client render.
  const [items, setItems] = useState<CartItem[]>([])
  const [hydrated, setHydrated] = useState(false)
  const [isDrawerOpen, setIsDrawerOpen] = useState(false)
  const [coupons, setCoupons] = useState<AppliedCoupon[]>([])
  const locale = useLocale()
  const [couponError, setCouponError] = useState<string | null>(null)
  const [couponPending, setCouponPending] = useState(false)
  const [stock, setStock] = useState<ShopStock>({})

  useEffect(() => {
    // Storage can only be read after mount: the server render and the first
    // client render both start empty so hydration matches.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- post-mount hydration from localStorage
    setItems(loadItems())
    setCoupons(loadCoupons())
    setHydrated(true)
  }, [])

  useEffect(() => {
    if (!hydrated) return
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(items))
    } catch {
      // Storage can be unavailable (private mode); the cart still works in memory.
    }
  }, [items, hydrated])

  useEffect(() => {
    if (!hydrated) return
    try {
      if (coupons.length > 0) {
        localStorage.setItem(COUPON_STORAGE_KEY, JSON.stringify(coupons))
      } else {
        localStorage.removeItem(COUPON_STORAGE_KEY)
      }
    } catch {
      // Storage can be unavailable (private mode); the coupons still work.
    }
  }, [coupons, hydrated])

  // Reconcile line-item prices against the server catalog. Prices may have
  // changed since the item was added (or the client was tampered with); the
  // server is authoritative and its values always win here.
  useEffect(() => {
    let cancelled = false

    void fetchCatalog().then((catalog) => {
      if (cancelled) return
      const loaded = shopStockFrom(catalog)
      setStock(loaded)
      setItems((current) => capToStock(reconcileCatalogItems(current, catalog), loaded))
    })

    return () => {
      cancelled = true
    }
  }, [])

  const openDrawer = useCallback(() => setIsDrawerOpen(true), [])
  const closeDrawer = useCallback(() => setIsDrawerOpen(false), [])

  const addItem = useCallback(
    (
      product: Product,
      collectionTitle: string,
      quantity = 1,
      variant?: ProductVariant,
      color?: ProductColor,
    ) => {
      // Every combination of options is its own line: a small blush column is
      // not the same candle as a small natural column.
      const lineId = `${product.id}:${variant?.id ?? 'default'}:${color?.id ?? 'default'}`
      // Never more than the shop still has, counted over every line of
      // this product already in the cart.
      const limit = stock[product.id]
      if (limit !== undefined) {
        const inCart = items
          .filter((item) => item.productId === product.id)
          .reduce((sum, item) => sum + item.quantity, 0)
        quantity = Math.min(quantity, limit - inCart)
        if (quantity <= 0) return
      }
      setItems((current) => {
        const existing = current.find((item) => item.id === lineId)
        if (existing) {
          return current.map((item) =>
              item.id === lineId
              ? { ...item, quantity: item.quantity + quantity, image: product.image }
              : item,
          )
        }
        return [
          ...current,
          {
            id: lineId,
            productId: product.id,
            name: product.name,
            priceCents: variant?.priceCents ?? product.priceCents,
            image: product.image,
            collectionTitle,
            quantity,
            variantId: variant?.id,
            variantLabel: variant?.label,
            colorId: color?.id,
            colorLabel: color?.label,
          },
        ]
      })
      setIsDrawerOpen(true)

      const price = centsToEuros(variant?.priceCents ?? product.priceCents)
      const optionLabel = [variant?.label, color?.label].filter(Boolean).join(' / ')
      trackEvent('add_to_cart', {
        currency: 'EUR',
        value: Math.round(price * quantity * 100) / 100,
        items: [{
          item_id: product.id,
          item_name: product.name,
          item_category: collectionTitle,
          ...(optionLabel ? { item_variant: optionLabel } : {}),
          price,
          quantity,
        }],
      })
    },
    [stock, items],
  )

  const removeItem = useCallback((id: string) => {
    setItems((current) => current.filter((item) => item.id !== id))
  }, [])

  const updateQuantity = useCallback((id: string, quantity: number) => {
    setItems((current) => {
      const line = current.find((item) => item.id === id)
      const limit = line ? stock[line.productId] : undefined
      let wanted = Math.max(0, Math.floor(quantity))
      if (line && limit !== undefined) {
        const otherLines = current
          .filter((item) => item.productId === line.productId && item.id !== id)
          .reduce((sum, item) => sum + item.quantity, 0)
        wanted = Math.min(wanted, Math.max(0, limit - otherLines))
      }
      return current
        .map((item) => (item.id === id ? { ...item, quantity: wanted } : item))
        .filter((item) => item.quantity > 0)
    })
  }, [stock])

  const shopStock = useCallback((productId: string) => stock[productId] ?? null, [stock])

  const clearCart = useCallback(() => setItems([]), [])

  // Applying a code asks the API first: only the API knows whether a code is
  // expired, used up or not active at all. A code that does not work leaves
  // the codes already applied alone.
  const applyCoupon = useCallback(async (code: string) => {
    const normalized = code.trim().toUpperCase()
    if (coupons.some((coupon) => coupon.code === normalized)) {
      setCouponError(COUPON_ALREADY_APPLIED[locale])
      return false
    }
    if (coupons.length >= MAX_COUPONS) {
      setCouponError(TOO_MANY_COUPONS[locale])
      return false
    }
    setCouponPending(true)
    setCouponError(null)
    try {
      const validated = await validateCoupon(code, locale)
      setCoupons((current) =>
        current.some((coupon) => coupon.code === validated.code)
          ? current
          : [...current, validated],
      )
      return true
    } catch (error) {
      setCouponError(
        error instanceof Error
          ? error.message
          : INVALID_COUPON[locale],
      )
      return false
    } finally {
      setCouponPending(false)
    }
  }, [coupons, locale])

  const removeCoupon = useCallback((code: string) => {
    setCoupons((current) => current.filter((coupon) => coupon.code !== code))
    setCouponError(null)
  }, [])

  const clearCoupons = useCallback(() => {
    setCoupons([])
    setCouponError(null)
    try {
      localStorage.removeItem(COUPON_STORAGE_KEY)
    } catch {
      // ignore storage failures
    }
  }, [])

  const value = useMemo<CartContextValue>(() => {
    return {
      items,
      itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
      ...calcTotals(items, undefined, coupons),
      isDrawerOpen,
      openDrawer,
      closeDrawer,
      addItem,
      removeItem,
      updateQuantity,
      clearCart,
      shopStock,
      stockLeft: (productId: string) => {
        const limit = stock[productId]
        if (limit === undefined) return null
        const inCart = items
          .filter((item) => item.productId === productId)
          .reduce((sum, item) => sum + item.quantity, 0)
        return Math.max(0, limit - inCart)
      },
      coupons,
      couponError,
      couponPending,
      applyCoupon,
      removeCoupon,
      clearCoupons,
    }
  }, [
    items,
    stock,
    shopStock,
    coupons,
    couponError,
    couponPending,
    isDrawerOpen,
    openDrawer,
    closeDrawer,
    addItem,
    removeItem,
    updateQuantity,
    clearCart,
    applyCoupon,
    removeCoupon,
    clearCoupons,
  ])

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>
}
