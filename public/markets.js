// Marktplätze und Sprachen – gemeinsam genutzt von Browser (app.js, kdp-parser.js) und Functions (netlify/lib/marketplaces.mjs).

/** Schlüssel steht in book.marketplace (Hauptmarktplatz) und book.markets (weitere Marktplätze derselben ASIN). */
export const MARKETS = {
  de: { label: 'amazon.de', host: 'www.amazon.de', flag: '🇩🇪', short: 'DE', currency: 'EUR', language: 'de' },
  com: { label: 'amazon.com', host: 'www.amazon.com', flag: '🇺🇸', short: 'US', currency: 'USD', language: 'en' },
  uk: { label: 'amazon.co.uk', host: 'www.amazon.co.uk', flag: '🇬🇧', short: 'UK', currency: 'GBP', language: 'en' },
  es: { label: 'amazon.es', host: 'www.amazon.es', flag: '🇪🇸', short: 'ES', currency: 'EUR', language: 'es' },
  fr: { label: 'amazon.fr', host: 'www.amazon.fr', flag: '🇫🇷', short: 'FR', currency: 'EUR', language: 'fr' },
}

/** Sprachen in Anzeigereihenfolge. */
export const LANGUAGES = {
  de: { label: 'Deutsch', short: 'DE' },
  en: { label: 'Englisch', short: 'EN' },
  es: { label: 'Spanisch', short: 'ES' },
  fr: { label: 'Französisch', short: 'FR' },
}

export const marketKey = (key) => (Object.hasOwn(MARKETS, key ?? '') ? key : 'de')

/** Sprache eines Buchs: eigene Einstellung, sonst die des Hauptmarktplatzes. */
export const bookLanguage = (book) =>
  Object.hasOwn(LANGUAGES, book?.language ?? '') ? book.language : MARKETS[marketKey(book?.marketplace)].language

/**
 * Alle Produktseiten eines Buchs. Der Hauptmarktplatz behält die reine ASIN als Schlüssel (Verlauf und Status bleiben gültig),
 * weitere Marktplätze bekommen „ASIN@uk“.
 */
export function bookListings(book) {
  const main = marketKey(book.marketplace)
  const extra = [...new Set(book.markets || [])].filter((m) => Object.hasOwn(MARKETS, m) && m !== main)
  return [
    { key: book.asin, asin: book.asin, marketplace: main, primary: true },
    ...extra.map((m) => ({ key: `${book.asin}@${m}`, asin: book.asin, marketplace: m, primary: false })),
  ]
}

/** Marktplatz-Name aus dem KDP-Bericht („Amazon.co.uk“) → Schlüssel, null für nicht unterstützte wie Amazon.ca. */
export function marketFromName(name) {
  const n = String(name || '').trim().toLowerCase().replace(/^www\./, '')
  return Object.keys(MARKETS).find((k) => MARKETS[k].label === n) || null
}

/** Marktplatz einer Werbezeile: Länderkürzel am Kampagnennamen („… [UK]“), sonst über die Währung. null = anderes Land. */
export function adMarket(row) {
  const cc = String(row.campaign || '').match(/\[([A-Z]{2})\]$/)?.[1]
  if (cc) return Object.keys(MARKETS).find((k) => MARKETS[k].short === cc) || null
  return { USD: 'com', GBP: 'uk', EUR: 'de' }[row.currency || 'EUR'] || null
}

/** Land aus dem Dateinamen eines Werbeberichts („…_UK.csv“, „ES_Sponsored…“) – nur nötig, wenn die Spalte „Land der Kampagne“ fehlt. */
export function countryFromFileName(name) {
  const m = String(name || '').match(/^(UK|GB|ES|FR)_|_(UK|GB|ES|FR)\.(?:xlsx?|csv)$/i)
  return m ? (m[1] || m[2]).toUpperCase() : ''
}
