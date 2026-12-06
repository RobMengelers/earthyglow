import { defineCopy, useCopy } from '../../i18n'

const promoCopy = defineCopy({
  en: { lead: 'Order your Christmas candles now!', offer: 'Enjoy 10% off with code' },
  nl: { lead: 'Bestel nu je kerstkaarsen!', offer: 'Krijg 10% korting met code' },
  de: { lead: 'Jetzt Weihnachtskerzen bestellen!', offer: '10 % Rabatt mit dem Code' },
})

export function PromoBanner() {
  const copy = useCopy(promoCopy)

  return (
    <div className="promo-banner">
      <p className="promo-banner-text">
        <span aria-hidden="true">🎁</span> {copy.lead} {copy.offer}{' '}
        <strong>GLOWMAS10</strong>
      </p>
    </div>
  )
}
