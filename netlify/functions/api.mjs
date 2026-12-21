import { timingSafeEqual, createHash } from 'node:crypto'
import { fetchMode, fetchProductHtml, proxyProvider } from '../lib/fetch-amazon.mjs'
import { refreshBook, refreshIntervalMs } from '../lib/refresh.mjs'
import { parseProduct, productUrl } from '../lib/scrape.mjs'
import { getRates } from '../lib/fx.mjs'
import { MARKETPLACES } from '../lib/marketplaces.mjs'
import { driveConfigured, getDriveState, importAllFromDrive } from '../lib/drive-import.mjs'
import { mergeAds, mergeSales } from '../lib/sales.mjs'
import { getTestleser } from '../lib/testleser.mjs'
import { getAds, getAdsMap, getBooks, getHistory, getSales, getStatus, saveAds, saveAdsMap, saveBooks, saveSales, saveStatus, store } from '../lib/store.mjs'

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })

const digest = (s) => createHash('sha256').update(String(s)).digest()

function authorized(req) {
  const expected = process.env.DASHBOARD_PASSWORD
  if (!expected) return 'missing'
  const given = req.headers.get('x-dashboard-token') || ''
  return timingSafeEqual(digest(given), digest(expected))
}

const ASIN_RE = /^[A-Z0-9]{10}$/
const PRICE_FORMATS = ['auto', 'paperback', 'ebook', 'hardcover']
const marketplaceKey = (v) => (MARKETPLACES[v] ? v : 'de')
const normalizeIds = (ids) =>
  [...new Set((Array.isArray(ids) ? ids : String(ids || '').split(/[\s,;]+/))
    .map((s) => String(s).trim().toUpperCase().replace(/-/g, ''))
    .filter((s) => /^[A-Z0-9]{10,13}$/.test(s)))]

export default async (req) => {
  const auth = authorized(req)
  if (auth === 'missing') return json({ error: 'DASHBOARD_PASSWORD ist in Netlify nicht gesetzt.' }, 500)
  if (!auth) return json({ error: 'Falsches Passwort' }, 401)

  const url = new URL(req.url)
  const route = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, '')
  const method = req.method

  try {
    if (route === 'data' && method === 'GET') {
      const [books, status, sales, drive, ads, adsMap, fx] = await Promise.all([getBooks(), getStatus(), getSales(), getDriveState(), getAds(), getAdsMap(), getRates()])
      const histories = Object.fromEntries(
        await Promise.all(books.map(async (b) => [b.asin, await getHistory(b.asin)])),
      )
      const fetching = { mode: fetchMode(), provider: proxyProvider()?.name || null, intervalHours: refreshIntervalMs() / 3600000 }
      return json({ books, status, histories, sales, ads, adsMap, fx, fetching, drive: { configured: driveConfigured(), ...drive }, now: new Date().toISOString() })
    }

    if (route === 'testleser' && method === 'GET') {
      return json(await getTestleser())
    }

    if (route === 'books' && method === 'POST') {
      const body = await req.json()
      const asin = String(body.asin || '').trim().toUpperCase()
      if (!ASIN_RE.test(asin)) return json({ error: 'Ungültige ASIN (10 Zeichen, z. B. B0ABC12345)' }, 400)
      const books = await getBooks()
      const existing = books.find((b) => b.asin === asin)
      const ids = normalizeIds([asin, ...normalizeIds(body.ids)])
      if (existing) {
        existing.ids = ids
        if (body.label !== undefined) existing.label = String(body.label).slice(0, 120)
        if (body.priceFormat !== undefined) existing.priceFormat = PRICE_FORMATS.includes(body.priceFormat) ? body.priceFormat : 'auto'
        if (body.marketplace !== undefined) existing.marketplace = marketplaceKey(body.marketplace)
      } else {
        books.push({
          asin, ids, label: String(body.label || '').slice(0, 120), added: new Date().toISOString(),
          priceFormat: PRICE_FORMATS.includes(body.priceFormat) ? body.priceFormat : 'auto',
          marketplace: marketplaceKey(body.marketplace),
        })
      }
      await saveBooks(books)
      return json({ books })
    }

    const del = route.match(/^books\/([A-Z0-9]{10})$/i)
    if (del && method === 'DELETE') {
      const asin = del[1].toUpperCase()
      const books = (await getBooks()).filter((b) => b.asin !== asin)
      await saveBooks(books)
      const status = await getStatus()
      delete status[asin]
      await saveStatus(status)
      if (url.searchParams.get('history') === 'delete') await store().delete(`history/${asin}`)
      return json({ books })
    }

    const ref = route.match(/^refresh\/([A-Z0-9]{10})$/i)
    if (ref && method === 'POST') {
      // Synchrone Functions haben ~10 s Limit; was nicht rechtzeitig klappt, übernimmt der Hintergrundjob
      return json(await refreshBook(ref[1].toUpperCase(), { deadline: Date.now() + 8500, queueOnFailure: true }))
    }

    const diag = route.match(/^diagnose\/([A-Z0-9]{10})$/i)
    if (diag && method === 'GET') {
      const log = []
      const asin = diag[1].toUpperCase()
      const mp = (await getBooks()).find((b) => b.asin === asin)?.marketplace
      const result = { mode: fetchMode(), provider: proxyProvider()?.name || null, log, url: productUrl(asin, mp) }
      try {
        const { html, method: via } = await fetchProductHtml(result.url, { deadline: Date.now() + 8500, log })
        result.ok = true
        result.via = via
        result.parsed = parseProduct(html, { marketplace: mp })
      } catch (err) {
        result.ok = false
        result.error = String(err?.message || err)
      }
      return json(result)
    }

    if (route === 'drive-import' && method === 'POST') {
      return json(await importAllFromDrive({ force: url.searchParams.get('force') === '1' }))
    }

    if (route === 'sales' && method === 'POST') {
      const body = await req.json()
      if (!Array.isArray(body.rows)) return json({ error: 'rows fehlt' }, 400)
      const { rows, added, replaced } = mergeSales(await getSales(), body.rows)
      await saveSales(rows)
      return json({ added, replaced, total: rows.length })
    }

    if (route === 'ads' && method === 'POST') {
      const body = await req.json()
      if (!Array.isArray(body.rows)) return json({ error: 'rows fehlt' }, 400)
      const { rows, added, replaced } = mergeAds(await getAds(), body.rows)
      await saveAds(rows)
      return json({ added, replaced, total: rows.length })
    }

    if (route === 'ads' && method === 'DELETE') {
      await saveAds([])
      return json({ total: 0 })
    }

    if (route === 'ads-map' && method === 'POST') {
      const { campaign, asin } = await req.json()
      if (!campaign) return json({ error: 'campaign fehlt' }, 400)
      const map = await getAdsMap()
      if (asin) map[String(campaign).slice(0, 200)] = String(asin).toUpperCase()
      else delete map[campaign]
      await saveAdsMap(map)
      return json({ adsMap: map })
    }

    if (route === 'sales' && method === 'DELETE') {
      await saveSales([])
      return json({ total: 0 })
    }

    return json({ error: 'Nicht gefunden' }, 404)
  } catch (err) {
    console.error(err)
    return json({ error: String(err?.message || err) }, 500)
  }
}

export const config = { path: '/api/*' }
