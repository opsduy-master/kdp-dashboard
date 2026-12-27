import * as cheerio from 'cheerio'

import { fetchProductHtml, isBlocked } from './fetch-amazon.mjs'
import { marketplace } from './marketplaces.mjs'

export { isBlocked }

export const productUrl = (asin, mp) => `https://${marketplace(mp).host}/dp/${asin}`

/**
 * "12,99 €" -> 12.99, "1.234" -> 1234 (deutsche Schreibweise, Standard).
 * Mit locale 'en' (amazon.com, amazon.co.uk): "$11.99" -> 11.99, "#1,234" -> 1234. Spanien und Frankreich nutzen die deutsche Schreibweise
 * (Tausender in Frankreich mit Leerzeichen, die hier wegfallen).
 */
export function parseNumber(text, locale = 'de') {
  if (text == null) return null
  const cleaned = String(text).replace(/[^\d.,]/g, '')
  if (!cleaned) return null
  let normalized
  if (locale === 'en') normalized = cleaned.replace(/,/g, '')
  else if (cleaned.includes(',')) normalized = cleaned.replace(/\./g, '').replace(',', '.')
  else if (/^\d{1,3}(\.\d{3})+$/.test(cleaned)) normalized = cleaned.replace(/\./g, '')
  else normalized = cleaned
  const n = Number(normalized)
  return Number.isFinite(n) ? n : null
}

// Zahlenformat der gerade geparsten Seite (parseProduct ist synchron, daher genügt eine Modulvariable)
let LOCALE = 'de'
const num = (t) => parseNumber(t, LOCALE)

function firstText($, selectors) {
  for (const sel of selectors) {
    const t = $(sel).first().text().trim()
    if (t) return t
  }
  return ''
}

// Nur Preise aus der Buybox des angezeigten Produkts – kein seitenweiter Fallback, sonst landet z. B. der Preis
// aus „Wird oft zusammen gekauft“ oder aus Werbung für ein anderes Buch im Dashboard.
function parsePrice($) {
  const raw = firstText($, [
    '#corePriceDisplay_desktop_feature_div .a-price:not(.a-text-price) .a-offscreen',
    '#corePrice_feature_div .a-price:not(.a-text-price) .a-offscreen',
    '#corePrice_desktop .a-price:not(.a-text-price) .a-offscreen',
    '#apex_desktop .a-price:not(.a-text-price) .a-offscreen',
    '#newBuyBoxPrice',
    '#kindle-price',
    '#price',
    '#buybox .a-price:not(.a-text-price) .a-offscreen',
  ])
  return num(raw)
}

/** Normiert Formatnamen der Ausgaben-Kacheln: Kindle/eBook, Taschenbuch, gebundene Ausgabe, Hörbuch. */
export function formatKey(name) {
  const n = String(name || '').toLowerCase()
  if (/kindle|ebook|e-book/.test(n)) return 'ebook'
  if (/taschenbuch|paperback|broschiert|tapa blanda|libro de bolsillo|broch[ée]|poche/.test(n)) return 'paperback'
  if (/gebunden|hardcover|tapa dura|reli[ée]/.test(n)) return 'hardcover'
  if (/hörbuch|audible|audio/.test(n)) return 'audio'
  return null
}

/**
 * Liest alle Ausgaben aus den Format-Kacheln (Kindle, Taschenbuch, …) mit Preis und – falls verlinkt – ASIN.
 * Unterstützt das neue Raster (#tmm-grid-swatch-*) und die ältere Liste (#tmmSwatches li.swatchElement).
 */
const isSelected = (e) => /(^|\s)selected(\s|$)/.test(e.attr('class') || '')

export function parseFormats($) {
  const out = []
  const push = (name, priceText, href, selected) => {
    const key = formatKey(name)
    if (!key || out.some((f) => f.key === key)) return
    const asin = String(href || '').match(/\/dp\/([A-Z0-9]{10})/)?.[1] || null
    out.push({ key, name: name.replace(/\s+/g, ' ').trim(), price: num(priceText), asin, selected })
  }
  $('[id^="tmm-grid-swatch-"]').each((_, el) => {
    const e = $(el)
    const title = e.find('.slot-title').first().text() || e.find('[aria-label$="Format:"]').first().text()
    const price = e.find('.slot-price').first().text()
    push(title, price, e.find('a[href*="/dp/"]').attr('href'), isSelected(e))
  })
  $('#tmmSwatches li.swatchElement, #tmmSwatches .swatchElement').each((_, el) => {
    const e = $(el)
    const title = e.find('.a-button-text > span').first().text() || e.find('a span').first().text()
    const price = e.find('.a-color-price, .slot-price, .a-color-secondary').first().text()
    push(title, price, e.find('a[href*="/dp/"]').attr('href'), isSelected(e) || e.find('.a-button-selected').length > 0)
  })
  return out
}

function parseRating($) {
  const candidates = [
    $('#acrPopover').attr('title'),
    $('#acrPopover .a-icon-alt').first().text(),
    $('[data-hook="rating-out-of-text"]').first().text(),
    $('#averageCustomerReviews .a-icon-alt').first().text(),
  ]
  for (const c of candidates) {
    const m = c && c.match(/([\d]+[,.]?\d*)\s*(von|out of|de|sur)\s*5/i)
    if (m) return num(m[1])
  }
  return null
}

function parseReviewCount($) {
  const raw = firstText($, ['#acrCustomerReviewText', '[data-hook="total-review-count"]'])
  if (!raw) return null
  const m = raw.match(/\d{1,3}(?:[.,\s]\d{3})+|\d+/) // „1.234“, „1,234“ oder französisch „1 234“
  return m ? num(m[0]) : null
}

const RANK_HEADING = /Bestseller-Rang|Best Sellers Rank|Clasificación en los más vendidos|Classement des meilleures ventes/i
// Deutschland/USA: Rang immer mit „Nr.“ bzw. „#“
const RANK_MARKED = /(?:Nr\.|#)\s*([\d.,]+)\s+in\s+(.+?)(?=\s*\(|\s*(?:Nr\.|#)\s*\d|\s*Kundenrezensionen|\s*Customer Reviews|$)/gi
// UK „12,345 in Books“, Spanien „nº12.345 en Libros“, Frankreich „12 345 en Livres“: Kennzeichen fehlt oder ist optional
const RANK_NUM = String.raw`(?:#|n\.?\s*[º°])?\s*(?:\d{1,3}(?:[.,\s]\d{3})+|\d+)\s+(?:in|en|dans)\s`
const RANK_PLAIN = new RegExp(String.raw`(?:#|n\.?\s*[º°])?\s*(\d{1,3}(?:[.,\s]\d{3})+|\d+)\s+(?:in|en|dans)\s+(.+?)(?=\s*\(|\s*${RANK_NUM}|\s*Customer Reviews|\s*Opiniones de|\s*Valoración|\s*Commentaires client|\s*Évaluation|$)`, 'gi')

function parseBsr($, { rankMarker = true } = {}) {
  const blocks = [
    '#detailBulletsWrapper_feature_div',
    '#detailBullets_feature_div',
    '#productDetails_detailBullets_sections1',
    '#productDetails_db_sections',
    '#prodDetails',
    '#SalesRank',
  ]
  let text = ''
  for (const sel of blocks) text += ' ' + $(sel).text()
  text = text.replace(/\s+/g, ' ')
  const idx = text.search(RANK_HEADING)
  if (idx === -1) return { bsr: null, bsrCategory: null, subRanks: [] }
  // „(Siehe Top 100 in Bücher)“ entfernen, sonst sähe „100 en Libros“ ohne Kennzeichen wie ein Rang aus
  const section = text.slice(idx, idx + 1200).replace(/\((?:Siehe|See|Ver|Voir)[^)]*\)/gi, ' ( ')
  const ranks = []
  for (const m of section.matchAll(rankMarker ? RANK_MARKED : RANK_PLAIN)) {
    if (ranks.length >= 6) break
    const rank = num(m[1])
    const category = m[2].trim().replace(/[\s:.]+$/, '')
    if (rank != null && category) ranks.push({ rank, category })
  }
  if (!ranks.length) return { bsr: null, bsrCategory: null, subRanks: [] }
  const [main, ...rest] = ranks
  return { bsr: main.rank, bsrCategory: main.category, subRanks: rest }
}

function parseFormat($) {
  const sub = $('#productSubtitle').text().replace(/\s+/g, ' ').trim()
  if (sub) return sub.split('–')[0].split('-')[0].trim()
  const sel = $('#tmmSwatches .a-button-selected .slot-title, #tmmSwatches .a-button-selected a span').first().text().trim()
  return sel || null
}

export function parseProduct(html, { marketplace: mpKey } = {}) {
  const mp = marketplace(mpKey)
  LOCALE = mp.locale
  const $ = cheerio.load(html)
  const title = $('#productTitle').text().trim() || $('#ebooksProductTitle').text().trim() || null
  const image =
    $('#landingImage').attr('data-old-hires') ||
    $('#landingImage').attr('src') ||
    $('#imgBlkFront').attr('src') ||
    $('#ebooksImgBlkFront').attr('src') ||
    $('#main-image').attr('src') ||
    null
  return {
    title,
    image,
    format: parseFormat($),
    price: parsePrice($),
    formats: parseFormats($),
    currency: mp.currency,
    rating: parseRating($),
    reviews: parseReviewCount($),
    ...parseBsr($, mp),
  }
}

/** Lädt die Produktseite und parst sie. `deadline` begrenzt die Gesamtdauer inkl. Wiederholungen. */
export async function scrapeProduct(asin, { marketplace: mpKey, deadline, log } = {}) {
  const { html, method } = await fetchProductHtml(productUrl(asin, mpKey), { deadline, log })
  const data = parseProduct(html, { marketplace: mpKey })
  if (!data.title && data.price == null && data.bsr == null) {
    throw new Error('Seite enthielt keine Produktdaten (evtl. Layout geändert oder blockiert)')
  }
  return { ...data, method }
}
