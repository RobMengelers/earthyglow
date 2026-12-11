# To-do

The one list of open points for the shop, ads, SEO and YouTube. New points go here; finished or dropped points come off (dropped ones move to the bottom).

Last updated: 2026-12-11

## Dated checks

- [ ] **Around 12 December:** review the YouTube Shorts of 7–11 December: views per video and time slot, subscribers, and shop visits from YouTube in GA4 (`utm_source=youtube`). Then plan the rest of the YouTube backlog together (54 clips in `~/Youtube/Regular`; the Halloween and ghost clips wait for autumn 2027).
  Also check the new Champagne Candle (bids the standard €0.30 per click); if the campaign runs past 18 December, consider a higher bid for New Year's Eve.
- [ ] **18 December:** the ads campaign ends (ads reviewed on 11 December: €75 spent so far, kept running to the 18th, ending around €115). Decide whether to extend it or stop.
- [ ] **After Christmas:** remove the GLOWMAS10 banner (`<PromoBanner />` in `src/components/layout/Navbar.tsx`). The Merchant Center promotion ends by itself on 24 December.

## Waiting on us (Rob / Naomi)

- [ ] **Advertiser verification and shop logo.** Verify the business in Google Ads (Admin → Policy → Account, with the KvK details). Then upload a square logo (about 1200×1200) and a wide one in Merchant Center (Business info → logos). The logo files on the site are only 280 px, so the original artwork is needed; Claude makes both versions from it.
- [ ] **Google Klantreviews.** Turn it on in Merchant Center. Claude then adds Google's opt-in to the order confirmation page and a line to the privacy policy. Needed first: the usual delivery time in days. Stars appear after roughly 100 reviews in 12 months, so this is a long-term step.

## Parked work

- [ ] **SEO content, after the holidays.** `stash@{0}` ("content-guides WIP", 10 November) holds unfinished, unmerged work: a guides section with 4 guides (Christmas candle gifts, flower candles, how to use wax melts, candle tunnelling), FAQs, intro text on the collection pages, links in the About and Care texts, and sitemap and llms.txt entries. Restore it with `git stash branch feature/content-guides stash@{0}`. Do not drop this stash.

## Dropped

Decided against on 7 December; not to be suggested again.

- Christmas delivery deadline in the banner
- Free wax melt on orders over €50 in the banner
- YouTube: a weekly longer video, playlists, comments posted through the API
- Checking unpaid or expired orders
- "rouw" as an excluded keyword in the ads
- Fix for GA4 missing purchases when cookies are accepted on the confirmation page
