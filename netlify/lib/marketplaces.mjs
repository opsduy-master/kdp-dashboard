import { MARKETS, marketKey } from '../../public/markets.js'

// Zusatzangaben für den Abruf. locale: Zahlenformat der Seite ('en' = 1,234.56, 'de' = 1.234,56 bzw. „1 234,56“).
// country: Land der Proxy-IP (ISO). rankMarker: false = der BSR steht ohne „#“/„Nr.“ davor (z. B. „12,345 in Books“).
const FETCH = {
  de: { locale: 'de', country: 'de', acceptLanguage: 'de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7', sessionKey: 'amazon-session' },
  com: { locale: 'en', country: 'us', acceptLanguage: 'en-US,en;q=0.9', sessionKey: 'amazon-session-com' },
  uk: { locale: 'en', country: 'gb', acceptLanguage: 'en-GB,en;q=0.9', sessionKey: 'amazon-session-uk', rankMarker: false },
  es: { locale: 'de', country: 'es', acceptLanguage: 'es-ES,es;q=0.9,en;q=0.7', sessionKey: 'amazon-session-es', rankMarker: false },
  fr: { locale: 'de', country: 'fr', acceptLanguage: 'fr-FR,fr;q=0.9,en;q=0.7', sessionKey: 'amazon-session-fr', rankMarker: false },
}

/** Amazon-Marktplätze, auf denen Bücher abgefragt werden können. Schlüssel steht in book.marketplace bzw. book.markets. */
export const MARKETPLACES = Object.fromEntries(Object.entries(MARKETS).map(([key, m]) => [key, { key, ...m, ...FETCH[key] }]))

export const DEFAULT_MARKETPLACE = 'de'

/** Marktplatz-Objekt zu einem Schlüssel (unbekannt/leer → amazon.de, damit bestehende Bücher unverändert bleiben). */
export const marketplace = (key) => MARKETPLACES[marketKey(key)]

/** Marktplatz anhand einer Amazon-URL. */
export function marketplaceForUrl(url) {
  let host = ''
  try { host = new URL(url).hostname } catch {}
  return Object.values(MARKETPLACES).find((m) => m.host === host) || marketplace()
}
