import { guessBookForCampaign, parseAdsWorkbook, parseKdpWorkbook } from './kdp-parser.js'
import { LANGUAGES, MARKETS, adMarket, bookLanguage, bookListings, marketFromName, marketKey } from './markets.js'

const $ = (sel) => document.querySelector(sel)
const TOKEN_KEY = 'kdp-dashboard-token'
const PREFS_KEY = 'kdp-dashboard-prefs'
const AUTO_RELOAD_MS = 10 * 60 * 1000
const DAY = 86400000

const store = {
  get(key) { try { return localStorage.getItem(key) } catch { return null } },
  set(key, v) { try { localStorage.setItem(key, v) } catch {} },
  del(key) { try { localStorage.removeItem(key) } catch {} },
}
const prefs = (() => { try { return JSON.parse(store.get(PREFS_KEY)) || {} } catch { return {} } })()
const savePrefs = () => store.set(PREFS_KEY, JSON.stringify(prefs))

const state = {
  data: null,
  days: prefs.days ?? 30,
  marketplace: prefs.marketplace ?? 'all',
  view: prefs.view === 'all' ? 'all' : 'language', // Büchertabelle: nach Sprache gruppiert oder Gesamtübersicht
  chartLanguage: LANGUAGES[prefs.chartLanguage] ? prefs.chartLanguage : 'all',
  picked: new Set(prefs.picked || []), // in den Diagrammen ausgewählte Produktseiten (Schlüssel wie bookListings), leer = alle
  charts: {},
}

// ---------- Formatierung ----------
const nf = new Intl.NumberFormat('de-DE')
const nf1 = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
const money = (v, cur = 'EUR') =>
  new Intl.NumberFormat('de-DE', { style: 'currency', currency: cur || 'EUR' }).format(v)
const fmtNum = (v) => (v == null ? '–' : nf.format(v))
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const rel = (iso) => {
  if (!iso) return 'nie'
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000)
  if (m < 1) return 'gerade eben'
  if (m < 60) return `vor ${m} Min.`
  const h = Math.round(m / 60)
  if (h < 48) return `vor ${h} Std.`
  return `vor ${Math.round(h / 24)} Tagen`
}
const isoDay = (d) => {
  const x = new Date(d)
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`
}
// ---------- Marktplätze & Währungen ----------
const marketOf = (x) => MARKETS[marketKey(x?.marketplace)]
const allListings = () => state.data.books.flatMap(bookListings)
/** Sprachen, zu denen es Bücher gibt, in fester Reihenfolge. */
const usedLanguages = () => Object.keys(LANGUAGES).filter((l) => state.data.books.some((b) => bookLanguage(b) === l))

/** Kurs „Einheiten pro 1 EUR“ (EZB), z. B. USD 1,08. */
const fxRate = (cur) => (!cur || cur === 'EUR' ? 1 : state.data?.fx?.rates?.[cur] || null)
/** Betrag in EUR umrechnen; null, wenn für die Währung kein Kurs vorliegt. */
const toEur = (v, cur) => { const r = fxRate(cur); return r ? v / r : null }

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()
// Acht Farben; ab dem neunten Buch wiederholen sie sich, die Linie im Diagramm ist dann gepunktet
const seriesColor = (i) => cssVar(`--s${(i % 8) + 1}`)

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(`/api/${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'x-dashboard-token': store.get(TOKEN_KEY) || '', ...(opts.headers || {}) },
  })
  const body = await res.json().catch(() => ({}))
  if (res.status === 401) { showLogin('Passwort falsch oder abgelaufen.'); throw new Error('unauthorized') }
  if (!res.ok) throw new Error(body.error || `Fehler ${res.status}`)
  return body
}

// ---------- Login ----------
function showLogin(msg = '') {
  $('#app').hidden = true
  $('#login').hidden = false
  $('#login-error').textContent = msg
  $('#login-password').focus()
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  store.set(TOKEN_KEY, $('#login-password').value)
  $('#login-error').textContent = ''
  try { await load() } catch (err) { if (err.message !== 'unauthorized') $('#login-error').textContent = err.message }
})

// ---------- Daten ableiten ----------
/** key: ASIN (Hauptmarktplatz) oder „ASIN@uk“ (weiterer Marktplatz), siehe bookListings(). */
function latestOf(asin) {
  const { status, histories } = state.data
  const h = histories[asin] || []
  return status[asin]?.latest || h[h.length - 1] || null
}

/** Letzter Snapshot, der mindestens `ageMs` alt ist (für Veränderungen). */
function snapshotBefore(asin, ageMs) {
  const h = state.data.histories[asin] || []
  const cutoff = Date.now() - ageMs
  for (let i = h.length - 1; i >= 0; i--) if (Date.parse(h[i].t) <= cutoff) return h[i]
  return null
}

function rangeStart() {
  if (!state.days) return null
  return isoDay(Date.now() - (state.days - 1) * DAY)
}

function filteredSales({ from = rangeStart(), to = null } = {}) {
  return state.data.sales.filter((r) =>
    (state.marketplace === 'all' || r.marketplace === state.marketplace) &&
    (!from || r.date >= from) && (!to || r.date <= to))
}

function idToBook() {
  const map = new Map()
  for (const b of state.data.books) for (const id of [b.asin, ...(b.ids || [])]) map.set(id, b.asin)
  return map
}

// Buchpreise auf amazon.de enthalten 7 % MwSt., auf amazon.com und amazon.co.uk keine; Spanien 4 %, Frankreich 5,5 % (jeweils Buchsatz)
const VAT_IN_PRICE = { de: 0.07, com: 0, uk: 0, es: 0.04, fr: 0.055 }

/** Aktueller Amazon-Preis (ohne Steuer, in EUR) der Ausgabe einer Verkaufszeile – nur als Schätzung für ältere Importe ohne Preisspalte. */
function estimatedUnitPriceEur(row, owner) {
  const asin = owner.get(row.id)
  const book = asin && state.data.books.find((b) => b.asin === asin)
  const l = book && latestOf(asin)
  if (!l) return null
  const f = (l.formats || []).find((x) => x.key === row.format && x.price != null)
  const price = f ? f.price : displayPrice(book, l)?.price
  if (price == null) return null
  return toEur(price / (1 + (VAT_IN_PRICE[book.marketplace || 'de'] ?? 0)), l.currency || 'EUR')
}

/**
 * Umsatz einer Verkaufszeile in EUR (ohne Steuer):
 * Einheiten × Ø Angebotspreis laut KDP-Bericht; KENP zählt mit seinen Tantiemen (es gibt keinen Preis).
 * Fehlt der Preis (Import vor Einführung der Spalte), wird mit dem aktuellen Amazon-Preis geschätzt.
 */
function rowRevenueEur(r, owner) {
  const cur = r.currency || 'EUR'
  if (r.revenue != null) return { eur: toEur(r.revenue, cur) ?? 0, estimated: false }
  if (r.format === 'kenp' || !r.units) return { eur: r.format === 'kenp' ? toEur(r.royalty || 0, cur) ?? 0 : 0, estimated: false }
  const p = estimatedUnitPriceEur(r, owner)
  return { eur: p != null ? r.units * p : 0, estimated: true, missing: p == null }
}

function sumSales(rows) {
  const out = { units: 0, kenp: 0, royalty: {}, eur: 0, revenueEur: 0, estimatedEur: 0, missingPrice: 0, unitRoyaltyEur: 0, unitRevenueEur: 0 }
  const owner = idToBook()
  for (const r of rows) {
    out.units += r.units
    out.kenp += r.kenp
    if (r.royalty) out.royalty[r.currency || 'EUR'] = (out.royalty[r.currency || 'EUR'] || 0) + r.royalty
    const rev = rowRevenueEur(r, owner)
    out.revenueEur += rev.eur
    if (rev.estimated) out.estimatedEur += rev.eur
    if (rev.missing) out.missingPrice += r.units
    // Für den Break-even-ACOS nur verkaufte Exemplare (ohne KENP)
    if (r.format !== 'kenp' && r.units > 0 && rev.eur > 0) {
      out.unitRoyaltyEur += toEur(r.royalty || 0, r.currency || 'EUR') ?? 0
      out.unitRevenueEur += rev.eur
    }
  }
  // Summe in EUR (Fremdwährungen zum aktuellen EZB-Kurs); Währungen ohne Kurs bleiben außen vor
  for (const [cur, v] of Object.entries(out.royalty)) out.eur += toEur(v, cur) ?? 0
  return out
}

// ---------- Werbung ----------
/** Werbezeilen des gewählten Marktplatzes (bei „Alle“: sämtliche). */
function adsInMarket() {
  const all = state.data.ads || []
  if (state.marketplace === 'all') return all
  const key = marketFromName(state.marketplace)
  return key ? all.filter((r) => adMarket(r) === key) : []
}
function filteredAds({ from = rangeStart(), to = null } = {}) {
  return adsInMarket().filter((r) => (!from || r.date >= from) && (!to || r.date <= to))
}

const AD_FIELDS = ['impressions', 'clicks', 'spend', 'sales', 'orders', 'units', 'kenp', 'kenpRoyalty']
const AD_MONEY = new Set(['spend', 'sales', 'kenpRoyalty'])
/** Summiert Werbezeilen. Eine Währung → Beträge in dieser Währung; gemischt (z. B. DE + USA) → alles in EUR umgerechnet. */
function sumAds(rows) {
  const out = Object.fromEntries(AD_FIELDS.map((f) => [f, 0]))
  const currencies = new Set(rows.map((r) => r.currency || 'EUR'))
  out.currency = currencies.size === 1 ? [...currencies][0] : 'EUR'
  out.mixed = currencies.size > 1
  for (const r of rows) {
    for (const f of AD_FIELDS) {
      const v = r[f] || 0
      out[f] += out.mixed && AD_MONEY.has(f) ? toEur(v, r.currency || 'EUR') ?? 0 : v
    }
  }
  out.spendEur = out.currency === 'EUR' ? out.spend : toEur(out.spend, out.currency) ?? 0
  return out
}
/** Betrag in Originalwährung, bei Fremdwährung mit EUR-Wert dahinter. */
const moneyEur = (v, cur) => {
  if (!cur || cur === 'EUR') return money(v)
  const eur = toEur(v, cur)
  return `${money(v, cur)}${eur != null ? ` <span class="muted small nowrap">≈ ${money(eur)}</span>` : ''}`
}

const pct = (v) => (v == null || !Number.isFinite(v) ? '–' : `${nf1.format(v * 100)} %`)
const acos = (a) => (a.sales > 0 ? a.spend / a.sales : null)
const acosText = (a) => (a.sales > 0 ? pct(a.spend / a.sales) : a.spend > 0 ? '<span class="muted">kein Umsatz</span>' : '–')
const ctr = (a) => (a.impressions > 0 ? a.clicks / a.impressions : null)
/** TACoS = Werbekosten ÷ Gesamtumsatz (organisch + Werbung), beides in EUR ohne Steuer. */
const tacos = (spendEur, revenueEur) => (revenueEur > 0 ? spendEur / revenueEur : null)
const tacosText = (spendEur, revenueEur) =>
  revenueEur > 0 ? pct(spendEur / revenueEur) : spendEur > 0 ? '<span class="muted">kein Umsatz</span>' : '–'
/** Break-even-ACOS = Tantieme ÷ Umsatz je verkauftem Exemplar (= Marge in %). Darüber kostet jede Werbebestellung Geld. */
const breakEven = (s) => (s.unitRevenueEur > 0 ? s.unitRoyaltyEur / s.unitRevenueEur : null)
/** ACOS farbig: grün unter Break-even, rot darüber. */
function acosVsBreakEven(a, be) {
  const v = acos(a)
  if (v == null || be == null) return acosText(a)
  return `<span class="${v <= be ? 'good' : 'bad'}" title="${v <= be ? 'unter' : 'über'} Break-even (${pct(be)})">${pct(v)}</span>`
}
/** Organisch = alle Einheiten laut KDP minus über Werbeklicks verkaufte Einheiten (14 Tage nach Klick, daher Näherung). */
const organicUnits = (units, adUnits) => Math.max(0, units - adUnits)

const bookName = (b) => b.label || latestOf(b.asin)?.title || b.asin
/** Name mit Sprache für Auswahllisten, damit sich gleichnamige Ausgaben unterscheiden lassen. */
const bookOption = (b) => `${bookName(b)} (${LANGUAGES[bookLanguage(b)].short})`
const bookOptions = (sel) => state.data.books.map((b) => `<option value="${b.asin}" ${b.asin === sel ? 'selected' : ''}>${esc(bookOption(b))}</option>`).join('')
/** Vorschlag nur aus Büchern, die auf dem Marktplatz der Kampagne geführt werden: „… [US]“ → amazon.com, ohne Kürzel → amazon.de. */
function campaignGuess(campaign) {
  const mp = adMarket({ campaign })
  if (!mp) return null
  const listed = state.data.books.filter((b) => bookListings(b).some((l) => l.marketplace === mp))
  // Marktplatz beim Buch noch nicht eingetragen → Bücher in der Sprache des Landes
  const books = listed.length ? listed : state.data.books.filter((b) => bookLanguage(b) === MARKETS[mp].language)
  return guessBookForCampaign(campaign.replace(/\s*\[[A-Z]{2}\]$/, ''), books.map((b) => ({ asin: b.asin, name: `${b.label || ''} ${latestOf(b.asin)?.title || ''}` })))
}

/** Werbedaten je Buch – nur bestätigte Kampagnen-Zuordnungen zählen. */
function adsByBook(rows = filteredAds()) {
  const map = state.data.adsMap || {}
  const out = new Map()
  for (const r of rows) {
    const asin = map[r.campaign]
    if (!asin) continue
    if (!out.has(asin)) out.set(asin, [])
    out.get(asin).push(r)
  }
  return out
}

/**
 * Tantiemen: Hauptwert ist die Summe in EUR (Fremdwährungen zum EZB-Kurs umgerechnet),
 * darunter die Beträge in Fremdwährung, z. B. „davon 23,98 $“.
 */
function royaltyText(royalty) {
  const entries = Object.entries(royalty).filter(([, v]) => Math.abs(v) > 0.004)
  if (!entries.length) return { main: money(0), rest: '' }
  const foreign = entries.filter(([c]) => c !== 'EUR').sort((a, b) => b[1] - a[1])
  const eur = entries.reduce((s, [c, v]) => s + (toEur(v, c) ?? 0), 0)
  const missing = foreign.filter(([c]) => !fxRate(c))
  const main = foreign.length ? `${foreign.length === entries.length && !missing.length ? '≈ ' : ''}${money(eur)}` : money(eur)
  const rest = foreign.map(([c, v]) => `${fxRate(c) ? 'davon' : '+'} ${money(v, c)}${fxRate(c) ? '' : ' (kein Kurs)'}`).join(' · ')
  return { main, rest }
}

function deltaHtml(diff, { goodWhenNegative = false, suffix = '', fmt = fmtNum } = {}) {
  if (diff == null || !Number.isFinite(diff)) return ''
  if (diff === 0) return `<span class="delta flat">± 0${suffix}</span>`
  const good = goodWhenNegative ? diff < 0 : diff > 0
  const arrow = good ? '▲' : '▼'
  const sign = diff > 0 ? '+' : '−'
  return `<span class="delta ${good ? 'up' : 'down'}" title="${good ? 'besser' : 'schlechter'}">${arrow} ${sign}${fmt(Math.abs(diff))}${suffix}</span>`
}

// ---------- Rendering ----------
function render() {
  const { books, status } = state.data
  $('#updated').textContent = `Stand: ${new Date(state.data.now).toLocaleString('de-DE')} · neuester Amazon-Abruf ${
    rel(Object.values(status).map((s) => s.lastSuccess).filter(Boolean).sort().pop())}`

  document.querySelectorAll('#range button').forEach((b) =>
    b.setAttribute('aria-checked', String(Number(b.dataset.days) === state.days)))
  renderMarketplaces()
  renderKdpStatus()
  renderKpis()
  renderTable()
  renderUnmapped()
  renderCampaignHint()
  if ($('#dlg-campaigns').open) renderCampaigns()
  renderChartFilter()
  renderCharts()
  $('#empty').hidden = books.length > 0
  const d = state.data.drive || {}
  $('#footer-info').textContent = fetchingText() + (d.configured
    ? ` Verkäufe und Werbung: automatisch aus Google Drive${d.sales?.importedAt ? ` (KDP-Bericht ${rel(d.sales.importedAt)} importiert)` : ''}.`
    : ' Verkäufe und Werbung stammen aus deinen hochgeladenen Berichten.')
  $('#books-table').hidden = books.length === 0
}

/** Stand des letzten KDP-Berichts neben dem Link zum Amazon-Tantiemen-Dashboard; Warnung, wenn seit über 2 Tagen kein neuer kam. */
function renderKdpStatus() {
  const d = state.data.drive || {}
  const s = (d.configured && d.sales) || {}
  const lastSale = state.data.sales.reduce((m, r) => (r.date > m ? r.date : m), '')
  const sales = lastSale ? `Verkäufe bis ${lastSale.slice(8, 10)}.${lastSale.slice(5, 7)}.` : ''
  const old = s.modifiedTime && Date.now() - Date.parse(s.modifiedTime) > 2 * DAY
  const when = s.modifiedTime && new Date(s.modifiedTime).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  const parts = [
    when ? `Letzter KDP-Bericht: ${when} (${rel(s.modifiedTime)})` : d.configured ? 'Noch kein KDP-Bericht importiert' : '',
    sales,
    s.error ? '⚠ Import mit Fehler, siehe ⚙' : s.pending ? 'Import läuft noch' : old ? '⚠ neuer Bericht fehlt' : '',
  ].filter(Boolean)
  const el = $('#kdp-status')
  el.textContent = parts.join(' · ')
  el.classList.toggle('warn-text', Boolean(s.error || old))
}

function renderMarketplaces() {
  const mps = [...new Set(state.data.sales.map((r) => r.marketplace))].sort()
  if (state.marketplace !== 'all' && !mps.includes(state.marketplace)) state.marketplace = 'all'
  $('#marketplace').innerHTML = `<option value="all">Alle</option>` +
    mps.map((m) => `<option ${m === state.marketplace ? 'selected' : ''}>${esc(m)}</option>`).join('')
}

function renderKpis() {
  const cur = sumSales(filteredSales())
  let prev = null
  if (state.days) {
    const from = isoDay(Date.now() - (2 * state.days - 1) * DAY)
    const to = isoDay(Date.now() - state.days * DAY)
    prev = sumSales(filteredSales({ from, to }))
  }
  const rt = royaltyText(cur.royalty)
  const prevEur = prev ? prev.eur : null

  const latest = state.data.books.map((b) => ({ b, l: latestOf(b.asin) })).filter((x) => x.l)
  const totalReviews = latest.reduce((s, x) => s + (x.l.reviews || 0), 0)
  const weighted = latest.reduce((s, x) => s + (x.l.rating || 0) * (x.l.reviews || 0), 0)
  const avgRating = totalReviews ? weighted / totalReviews : null
  const reviewsWeekAgo = state.data.books.reduce((s, b) => {
    const old = snapshotBefore(b.asin, 7 * DAY)
    return old?.reviews != null ? s + old.reviews : s
  }, 0)
  const best = allListings().map((b) => ({ b, l: latestOf(b.key) })).filter((x) => x.l?.bsr).sort((a, b) => a.l.bsr - b.l.bsr)[0]
  const fx = state.data.fx || {}
  const fxUsed = [['USD', '$'], ['GBP', '£']].filter(([c]) => cur.royalty[c] && fx.rates?.[c]).map(([c, sign]) => `${nf.format(fx.rates[c])} ${sign}`)
  const fxNote = fxUsed.length
    ? `<span class="muted small">1 € = ${fxUsed.join(' = ')} (EZB${fx.date ? ` ${new Date(fx.date).toLocaleDateString('de-DE')}` : ''})</span>` : ''
  const periodLabel = state.days ? `letzte ${state.days === 365 ? '12 Monate' : state.days + ' Tage'}` : 'gesamt'
  const vsPrev = prev ? ' ggü. Vorperiode' : ''

  const hasAds = (state.data.ads || []).length > 0
  const ads = sumAds(filteredAds())
  const prevAds = prev ? sumAds(filteredAds({ from: isoDay(Date.now() - (2 * state.days - 1) * DAY), to: isoDay(Date.now() - state.days * DAY) })) : null

  const tNow = tacos(ads.spendEur, cur.revenueEur)
  const tPrev = prev ? tacos(prevAds.spendEur, prev.revenueEur) : null
  // TACoS je Marktplatz, nur wo auch Werbung läuft
  const perMarket = state.marketplace !== 'all' ? [] : Object.entries(MARKETS).map(([key, m]) => {
    const a = sumAds(filteredAds().filter((r) => adMarket(r) === key))
    if (!(a.spendEur > 0)) return null
    const s = sumSales(filteredSales().filter((r) => marketFromName(r.marketplace) === key))
    return `<span class="nowrap">${m.flag} ${m.short} ${tacosText(a.spendEur, s.revenueEur)}</span>`
  }).filter(Boolean)
  const pp = (v) => `${nf1.format(v * 100)} Pp.`
  const tacosTile = !hasAds ? [] : [{
    label: `TACoS · ${periodLabel}`, value: tacosText(ads.spendEur, cur.revenueEur),
    sub: [
      `Werbekosten ${money(ads.spendEur)} ÷ Umsatz ${money(cur.revenueEur)}`,
      perMarket.length > 1 ? perMarket.join(' · ') : '',
      cur.estimatedEur > 0.5 ? `<span class="muted small" title="Für ältere Importe ohne Preisspalte mit dem aktuellen Amazon-Preis (ohne MwSt.) geschätzt">davon ${money(cur.estimatedEur)} Umsatz geschätzt</span>` : '',
      tNow != null && tPrev != null ? deltaHtml(tNow - tPrev, { goodWhenNegative: true, fmt: pp }) + vsPrev : '',
    ].filter(Boolean).join('<br>'),
  }]
  const adUnits = ads.units || 0
  const organicTile = !hasAds ? [] : [{
    label: `Organischer Anteil · ${periodLabel}`,
    value: cur.units > 0 ? `${nf.format(Math.round(organicUnits(cur.units, adUnits) / cur.units * 100))} %` : '–',
    sub: cur.units > 0
      ? `${fmtNum(organicUnits(cur.units, adUnits))} organisch · ${fmtNum(Math.min(adUnits, cur.units))} über Werbung<br><span class="muted small">Werbe-Einheiten laut Amazon Ads (14 Tage nach Klick)</span>`
      : 'noch keine Verkäufe im Zeitraum',
  }]
  const adTiles = !hasAds ? [] : [
    {
      label: `Werbekosten · ${periodLabel}`, value: money(ads.spend, ads.currency),
      sub: [`ACOS ${acosText(ads)} · ${fmtNum(ads.clicks)} Klicks · ${fmtNum(ads.orders)} Bestellungen`,
        ads.mixed ? '<span class="muted small">mehrere Marktplätze, Fremdwährungen in EUR umgerechnet</span>' : '',
        prevAds ? deltaHtml(ads.spendEur - prevAds.spendEur, { goodWhenNegative: true, fmt: (v) => money(v) }) + vsPrev : ''].filter(Boolean).join('<br>'),
    },
    {
      label: `Ergebnis nach Werbung · ${periodLabel}`, value: money(cur.eur - ads.spendEur),
      sub: 'Tantiemen minus Werbekosten, alles in EUR',
    },
  ]

  const tiles = [
    { label: `Verkaufte Einheiten · ${periodLabel}`, value: fmtNum(cur.units), sub: prev ? deltaHtml(cur.units - prev.units) + vsPrev : '' },
    {
      label: `Tantiemen · ${periodLabel}`, value: rt.main,
      sub: [prev ? deltaHtml(cur.eur - prevEur, { fmt: (v) => money(v) }) + vsPrev : '', rt.rest, fxNote].filter(Boolean).join('<br>'),
    },
    ...adTiles,
    ...tacosTile,
    ...organicTile,
    {
      label: 'Rezensionen gesamt', value: fmtNum(totalReviews),
      sub: (avgRating ? `Ø ${nf1.format(avgRating)} ★ ` : '') + (reviewsWeekAgo ? deltaHtml(totalReviews - reviewsWeekAgo) + ' in 7 Tagen' : ''),
    },
    {
      label: 'Bester BSR', value: best ? `#${fmtNum(best.l.bsr)}` : '–',
      sub: best ? `${esc(bookName(state.data.books.find((b) => b.asin === best.b.asin)))} · ${marketOf(best.b).label}` : 'noch keine Daten',
    },
  ]
  $('#kpis').innerHTML = tiles.map((t) =>
    `<div class="kpi"><div class="label">${t.label}</div><div class="value">${t.value}</div><div class="sub">${t.sub || '&nbsp;'}</div></div>`).join('')
}

const FORMAT_LABEL = { paperback: 'Taschenbuch', ebook: 'eBook', hardcover: 'Gebunden', audio: 'Hörbuch' }

/** Preis der gewünschten Ausgabe: laut Buch-Einstellung, sonst Taschenbuch > gebunden > Preis der abgerufenen Seite. */
function displayPrice(book, l) {
  const formats = l.formats || []
  const pref = book.priceFormat || 'auto'
  const order = pref === 'auto' ? ['paperback', 'hardcover'] : [pref]
  for (const key of order) {
    const f = formats.find((x) => x.key === key && x.price != null)
    if (f) return { price: f.price, key }
  }
  // Seite selbst ist die gewünschte (oder einzige) Ausgabe
  const pageKey = formats.find((x) => x.selected)?.key || null
  if (l.price != null && (pref === 'auto' || pageKey === pref || !pageKey)) return { price: l.price, key: pageKey }
  return null
}

function priceCell(book, l) {
  const p = displayPrice(book, l)
  if (!p) return '–'
  const others = (l.formats || []).filter((f) => f.key !== p.key && f.price != null && f.key !== 'audio')
  return `${money(p.price, l.currency)}${p.key ? `<br><span class="muted small">${FORMAT_LABEL[p.key]}</span>` : ''}` +
    (others.length ? `<br><span class="muted small nowrap">${others.map((f) => `${FORMAT_LABEL[f.key]} ${money(f.price, l.currency)}`).join(' · ')}</span>` : '')
}

function stars(r) {
  if (r == null) return ''
  const full = Math.round(r)
  return `<span class="stars" aria-hidden="true">${'★'.repeat(full)}${'☆'.repeat(5 - full)}</span>`
}

// ---------- Sortierung der Büchertabelle ----------
/** Sortierwert je Spalte (data-sort im Tabellenkopf). null = kein Wert → landet immer am Ende. */
const SORT_COLUMNS = {
  title: ({ b, l }) => b.label || l.title || b.asin,
  language: ({ b }) => Object.keys(LANGUAGES).indexOf(bookLanguage(b)),
  price: ({ b, l }) => { const p = displayPrice(b, l); return p ? toEur(p.price, l.currency || 'EUR') : null },
  rating: ({ l }) => l.rating,
  reviews: ({ l }) => l.reviews,
  bsr: ({ l }) => l.bsr || null,
  category: ({ l }) => (l.subRanks || [])[0]?.rank,
  units: ({ s }) => s.units,
  week: ({ w }) => w.now,
  perDay: ({ w }) => w.now / 7,
  royalty: ({ s }) => s.eur,
  impressions: ({ a }) => a?.impressions,
  spend: ({ a }) => a?.spendEur,
  acos: ({ a }) => (a ? acos(a) : null),
  breakEven: ({ be }) => be,
  tacos: ({ a, s }) => (a ? tacos(a.spendEur, s.revenueEur) : null),
  result: ({ a, s }) => (a ? s.eur - a.spendEur : null),
  updated: ({ b }) => { const t = Date.parse(state.data.status?.[b.asin]?.lastSuccess); return Number.isFinite(t) ? t : null },
}
state.sort = SORT_COLUMNS[prefs.sort?.key] ? prefs.sort : null

/** Klick auf Spaltenkopf: aufsteigend → absteigend → ursprüngliche Reihenfolge. */
function toggleSort(key) {
  const cur = state.sort
  if (cur?.key !== key) state.sort = { key, dir: 'asc' }
  else if (cur.dir === 'asc') state.sort = { key, dir: 'desc' }
  else state.sort = null
  prefs.sort = state.sort
  savePrefs()
  renderTable()
}

function renderSortHeaders() {
  for (const th of document.querySelectorAll('#books-table th[data-sort]')) {
    const on = state.sort?.key === th.dataset.sort
    const dir = on ? state.sort.dir : null
    th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none')
    th.classList.toggle('sorted', on)
    let ind = th.querySelector('.sort-ind')
    if (!ind) {
      ind = document.createElement('span')
      ind.className = 'sort-ind'
      ind.setAttribute('aria-hidden', 'true')
      th.append(ind)
    }
    ind.textContent = dir === 'asc' ? '▲' : dir === 'desc' ? '▼' : '↕'
  }
}

for (const th of document.querySelectorAll('#books-table th[data-sort]')) {
  th.tabIndex = 0
  th.addEventListener('click', () => toggleSort(th.dataset.sort))
  th.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleSort(th.dataset.sort) }
  })
}

/** Kennzahlen einer Buch- oder Gruppenzeile aus Verkaufs- und Werbezeilen. */
function rowStats({ sales, ads, allSales, week }) {
  return { s: sumSales(sales), a: ads.length ? sumAds(ads) : null, be: breakEven(sumSales(allSales)), w: week }
}

/** Zellen Einheiten … Ergebnis (gleich für Buch-, Marktplatz- und Summenzeilen). */
function metricCells({ s, a, be, w }, { compact = false } = {}) {
  const rt = royaltyText(s.royalty)
  if (compact) rt.rest = '' // Summenzeilen: nur der EUR-Betrag, Fremdwährungen stehen bei den Büchern
  return `
      <td class="num">${fmtNum(s.units)}${a && s.units > 0 ? `<br><span class="muted small nowrap" title="Organisch = Einheiten laut KDP minus Einheiten über Werbeklicks">${fmtNum(organicUnits(s.units, a.units))} org. · ${fmtNum(Math.min(a.units, s.units))} Werb.</span>` : ''}</td>
      <td class="num">${fmtNum(w.now)}<br><span class="nowrap" title="letzte 7 Tage ggü. den 7 Tagen davor (${fmtNum(w.prev)})">${deltaHtml(w.now - w.prev)} <span class="muted small">Vorw.</span></span></td>
      <td class="num">${nf1.format(w.now / 7)}<br><span class="nowrap" title="Ø der 7 Tage davor: ${nf1.format(w.prev / 7)}">${deltaHtml((w.now - w.prev) / 7, { fmt: (v) => nf1.format(v) })} <span class="muted small">Vorw.</span></span></td>
      <td class="num">${rt.main}${rt.rest ? `<br><span class="muted small">${rt.rest.split(' · ').map((x) => `<span class="nowrap">${x}</span>`).join('<br>')}</span>` : ''}</td>
      <td class="num">${a ? `${fmtNum(a.impressions)}<br><span class="muted small nowrap">${fmtNum(a.clicks)} Klicks · CTR ${pct(ctr(a))}</span>` : '–'}</td>
      <td class="num">${a ? moneyEur(a.spend, a.currency) : '–'}</td>
      <td class="num">${a ? acosVsBreakEven(a, be) : '–'}</td>
      <td class="num">${be != null ? pct(be) : '–'}</td>
      <td class="num">${a ? tacosText(a.spendEur, s.revenueEur) : '–'}</td>
      <td class="num">${a ? `<span class="${s.eur - a.spendEur >= 0 ? 'good' : 'bad'}">${money(s.eur - a.spendEur)}</span>` : '–'}</td>`
}

/** Zellen Preis … Top-Kategorie einer Produktseite. */
function listingCells(b, l, key) {
  const d24 = snapshotBefore(key, 20 * 3600 * 1000)
  const d7 = snapshotBefore(key, 7 * DAY)
  const top = (l.subRanks || [])[0]
  return `
      <td class="num">${priceCell(b, l)}</td>
      <td class="num">${l.rating != null ? `${nf1.format(l.rating)} ${stars(l.rating)}` : '–'}</td>
      <td class="num">${fmtNum(l.reviews)}<br>${d7 && l.reviews != null && d7.reviews != null ? `<span class="nowrap">${deltaHtml(l.reviews - d7.reviews)} <span class="muted small">7 T.</span></span>` : ''}</td>
      <td class="num"><strong>${l.bsr ? '#' + fmtNum(l.bsr) : '–'}</strong><br>${d24 && l.bsr && d24.bsr ? `<span class="nowrap">${deltaHtml(l.bsr - d24.bsr, { goodWhenNegative: true })} <span class="muted small">24 h</span></span>` : ''}</td>
      <td class="cat">${top ? `#${fmtNum(top.rank)} in ${esc(top.category)}` : '–'}</td>`
}

function statusCell(key) {
  const st = state.data.status[key] || {}
  return `<td><span class="small">${rel(st.lastSuccess)}</span>${st.lastError ? `<br><span class="status-err" title="${esc(st.lastError)}">⚠ ${esc(shortError(st.lastError))}</span>` : ''}${st.queued ? '<br><span class="muted small">⏳ wird im Hintergrund erneut versucht</span>' : ''}</td>`
}

const marketBadge = (l) => `<span class="badge market" title="${marketOf(l).label}">${marketOf(l).flag} ${marketOf(l).label.replace('amazon', '')}</span>`

function renderTable() {
  const { books } = state.data
  const owner = idToBook()
  // Break-even aus allen importierten Verkäufen (Marge ist über die Zeit stabil), 7 Tage vs. Vorwoche unabhängig vom Zeitraum
  const w1 = isoDay(Date.now() - 6 * DAY)
  const w0 = isoDay(Date.now() - 13 * DAY)
  const inRange = new Set(filteredSales())
  const adsBook = adsByBook()
  const byBook = new Map(books.map((b) => [b.asin, []]))
  for (const r of state.data.sales) byBook.get(owner.get(r.id))?.push(r)

  /** Kennzahlen eines Buchs, optional nur für einen Marktplatz. */
  const parts = (asin, market = null) => {
    const allSales = byBook.get(asin).filter((r) => !market || marketFromName(r.marketplace) === market)
    const week = { now: 0, prev: 0 }
    for (const r of allSales) {
      if (r.date < w0 || (state.marketplace !== 'all' && r.marketplace !== state.marketplace)) continue
      week[r.date >= w1 ? 'now' : 'prev'] += r.units
    }
    return { allSales, week, sales: allSales.filter((r) => inRange.has(r)), ads: (adsBook.get(asin) || []).filter((r) => !market || adMarket(r) === market) }
  }
  /** Summe mehrerer Bücher. */
  const total = (rows) => rowStats({
    sales: rows.flatMap((r) => r.p.sales), ads: rows.flatMap((r) => r.p.ads), allSales: rows.flatMap((r) => r.p.allSales),
    week: { now: rows.reduce((n, r) => n + r.w.now, 0), prev: rows.reduce((n, r) => n + r.w.prev, 0) },
  })

  const rows = books.map((b, i) => {
    const p = parts(b.asin)
    return { b, i, p, l: latestOf(b.asin) || {}, ...rowStats(p) }
  })
  const col = SORT_COLUMNS[state.sort?.key]
  if (col) {
    const dir = state.sort.dir === 'desc' ? -1 : 1
    const val = (r) => {
      const v = col(r)
      return v == null || (typeof v === 'number' && !Number.isFinite(v)) || v === '' ? null : v
    }
    rows.sort((x, y) => {
      const vx = val(x), vy = val(y)
      // Fehlende Werte (z. B. kein BSR) immer ans Ende, egal in welche Richtung sortiert wird
      if (vx == null || vy == null) return vx == null && vy == null ? x.i - y.i : vx == null ? 1 : -1
      const c = typeof vx === 'string' ? vx.localeCompare(vy, 'de', { sensitivity: 'base' }) : vx - vy
      return c ? c * dir : x.i - y.i
    })
  }
  renderSortHeaders()

  const bookRow = (r) => {
    const { b, i, l } = r
    const [main, ...extra] = bookListings(b)
    const selected = bookListings(b).some((x) => state.picked.has(x.key)) ? 'selected' : ''
    return `<tr data-asin="${b.asin}" class="${selected}">
      <td><div class="book-cell">
        ${l.image ? `<img src="${esc(l.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<div class="ph"></div>'}
        <div>
          <div class="book-title"><span class="swatch" style="background:${seriesColor(i)}"></span>${esc(bookName(b))}</div>
          <div class="book-meta">${marketBadge(main)} <a href="https://${marketOf(main).host}/dp/${b.asin}" target="_blank" rel="noopener noreferrer">${b.asin}</a>${l.format ? ' · ' + esc(l.format) : ''}</div>
        </div></div></td>
      <td class="col-lang">${LANGUAGES[bookLanguage(b)].label}</td>${listingCells(b, l, b.asin)}${metricCells(r)}
      ${statusCell(b.asin)}
      <td><button class="btn icon" data-edit="${b.asin}" title="Bearbeiten" aria-label="Bearbeiten">✎</button><button class="btn icon" data-del="${b.asin}" title="Entfernen" aria-label="Entfernen">✕</button></td>
    </tr>` + extra.map((x) => `<tr data-asin="${b.asin}" class="listing-row ${selected}">
      <td><div class="listing-cell"><span class="muted" title="in der Buchzeile darüber bereits enthalten">↳ davon</span> ${marketBadge(x)}
        <a href="https://${marketOf(x).host}/dp/${b.asin}" target="_blank" rel="noopener noreferrer">Seite öffnen</a></div></td>
      <td class="col-lang"></td>${listingCells(b, latestOf(x.key) || {}, x.key)}${metricCells(rowStats(parts(b.asin, x.marketplace)))}
      ${statusCell(x.key)}<td></td>
    </tr>`).join('')
  }
  const sumRow = (label, group, cls) => `<tr class="${cls}">
      <th scope="${cls === 'group-row' ? 'rowgroup' : 'row'}">${label} <span class="muted small">${group.length} ${group.length === 1 ? 'Buch' : 'Bücher'}</span></th>
      <td class="col-lang"></td><td colspan="5"></td>${metricCells(total(group), { compact: true })}<td colspan="2"></td></tr>`

  $('#books-table').classList.toggle('grouped', state.view === 'language')
  document.querySelectorAll('#view button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.view === state.view)))
  $('#books-table tbody').innerHTML = (state.view === 'language'
    ? usedLanguages().map((lang) => {
      const group = rows.filter((r) => bookLanguage(r.b) === lang)
      return sumRow(LANGUAGES[lang].label, group, 'group-row') + group.map(bookRow).join('')
    }).join('')
    : rows.map(bookRow).join('')) + (rows.length > 1 ? sumRow('Alle Sprachen', rows, 'total-row') : '')
}

/** Marktplatz mit den meisten Einheiten einer nicht zugeordneten ID. */
const topMarket = (g) => Object.entries(g.markets).sort((a, b) => b[1] - a[1])[0]?.[0] || ''

function renderUnmapped() {
  const owner = idToBook()
  const groups = new Map()
  for (const r of state.data.sales) {
    if (owner.has(r.id)) continue
    const g = groups.get(r.id) || { id: r.id, title: r.title, units: 0, markets: {} }
    g.units += r.units
    g.markets[r.marketplace] = (g.markets[r.marketplace] || 0) + r.units
    g.title ||= r.title
    groups.set(r.id, g)
  }
  if (!groups.size || !state.data.books.length) { $('#unmapped').innerHTML = ''; return }
  $('#unmapped').innerHTML = `<div class="unmapped">
    <strong class="small">Nicht zugeordnete IDs aus dem KDP-Report</strong>
    <span class="muted small">(z. B. ISBN des Taschenbuchs oder eBook-ASIN), bitte einem Buch zuordnen oder als neues Buch anlegen:</span>
    <ul>${[...groups.values()].map((g) => `<li>
      <code>${esc(g.id)}</code> ${esc(g.title)} <span class="muted">(${fmtNum(g.units)} Einh. gesamt${topMarket(g) ? `, meist ${esc(topMarket(g))}` : ''})</span>
      <select data-map-select="${esc(g.id)}" aria-label="Buch für ${esc(g.id)}">${bookOptions()}</select>
      <button class="btn" data-map="${esc(g.id)}">Zuordnen</button>${/^B[A-Z0-9]{9}$/.test(g.id) ? `
      <button class="btn" data-new-book="${esc(g.id)}" data-market="${marketFromName(topMarket(g)) || ''}">Als neues Buch</button>` : ''}</li>`).join('')}</ul></div>`
}

/** Kampagnen mit Ausgaben im gewählten Zeitraum, die noch keinem Buch zugeordnet sind (ihre Kosten fehlen sonst beim Buch). */
function renderCampaignHint() {
  const map = state.data.adsMap || {}
  const open = filteredAds().filter((r) => !map[r.campaign] && r.spend > 0)
  const names = new Set(open.map((r) => r.campaign))
  const el = $('#campaign-hint')
  el.hidden = !names.size
  el.innerHTML = names.size
    ? `<span>⚠ ${names.size === 1 ? 'Eine Kampagne ist' : `${names.size} Kampagnen sind`} keinem Buch zugeordnet. ${money(sumAds(open).spendEur)} Werbekosten fehlen deshalb bei ACOS, TACoS und Ergebnis der Bücher.</span>
      <button class="btn small-btn" data-open-campaigns>Jetzt zuordnen</button>` : ''
}

/** Dialog „Kampagnen zuordnen“: offene zuerst, dann nach Ausgaben (gesamter importierter Zeitraum). */
function renderCampaigns() {
  const map = state.data.adsMap || {}
  const byCampaign = new Map()
  for (const r of state.data.ads || []) {
    if (!byCampaign.has(r.campaign)) byCampaign.set(r.campaign, [])
    byCampaign.get(r.campaign).push(r)
  }
  const campaigns = [...byCampaign.entries()].map(([name, rs]) => ({ name, a: sumAds(rs), mapped: map[name] }))
    .sort((x, y) => Boolean(x.mapped) - Boolean(y.mapped) || y.a.spendEur - x.a.spendEur || x.name.localeCompare(y.name))
  $('#campaign-list').innerHTML = campaigns.length ? campaigns.map(({ name, a, mapped }) => {
    const guess = mapped ? null : campaignGuess(name)
    return `<li class="${mapped ? '' : 'open'}">
      <div><strong>${esc(name)}</strong><br><span class="muted small">${moneyEur(a.spend, a.currency)} Ausgaben${mapped ? '' : ' · nicht zugeordnet'}</span></div>
      <div class="camp-book"><select data-camp="${esc(name)}" aria-label="Buch für ${esc(name)}"><option value="">– nicht zugeordnet –</option>${bookOptions(mapped || guess)}</select>${
        guess ? `<button type="button" class="btn small-btn" data-camp-ok="${esc(name)}" title="Vorgeschlagene Zuordnung speichern">✓ Übernehmen</button>` : ''}</div>
    </li>`
  }).join('') : '<li class="muted">Noch keine Werbedaten importiert.</li>'
}

function openCampaigns() {
  renderCampaigns()
  $('#dlg-campaigns').showModal()
}
$('#campaign-hint').addEventListener('click', (e) => { if (e.target.closest('[data-open-campaigns]')) openCampaigns() })
$('#btn-campaigns').addEventListener('click', () => { $('#dlg-settings').close(); openCampaigns() })

async function saveCampaign(campaign, asin) {
  await api('ads-map', { method: 'POST', body: JSON.stringify({ campaign, asin }) })
  await load()
}

$('#campaign-list').addEventListener('change', (e) => {
  const sel = e.target.closest('select[data-camp]')
  if (sel) saveCampaign(sel.dataset.camp, sel.value)
})
$('#campaign-list').addEventListener('click', (e) => {
  const ok = e.target.closest('[data-camp-ok]')
  if (!ok) return
  const sel = ok.parentElement.querySelector('select[data-camp]')
  saveCampaign(ok.dataset.campOk, sel.value)
})

// ---------- Charts ----------
function chartDefaults() {
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily
  Chart.defaults.font.size = 12
  Chart.defaults.color = cssVar('--text-2')
  Chart.defaults.borderColor = cssVar('--grid')
}

function baseOptions(extra = {}) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: cssVar('--surface'), titleColor: cssVar('--text'), bodyColor: cssVar('--text'),
        borderColor: cssVar('--border'), borderWidth: 1, padding: 10, boxPadding: 4, usePointStyle: true,
      },
    },
    ...extra,
  }
}

function setChart(id, config) {
  state.charts[id]?.destroy()
  state.charts[id] = new Chart(document.getElementById(id), config)
}

function dailySeries(field, rows = filteredSales()) {
  const byDay = new Map()
  for (const r of rows) byDay.set(r.date, (byDay.get(r.date) || 0) + r[field])
  let start = rangeStart()
  if (!start) start = rows[0]?.date || isoDay(Date.now() - 29 * DAY)
  const out = []
  for (let t = Date.parse(start + 'T12:00:00'); t <= Date.now(); t += DAY) {
    const d = isoDay(t)
    out.push({ x: d, y: byDay.get(d) || 0 })
  }
  return out
}

function barChart(id, field, label, subId, { rows, fmt = fmtNum } = {}) {
  const data = dailySeries(field, rows)
  const total = data.reduce((s, p) => s + p.y, 0)
  if (subId) $(`#${subId}`).textContent = state.data.sales.length ? `Summe ${fmtNum(total)}` : 'Noch kein KDP-Report importiert'
  setChart(id, {
    type: 'bar',
    data: { datasets: [{ label, data, backgroundColor: cssVar('--s1'), borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: 'bottom', maxBarThickness: 22, categoryPercentage: 0.9, barPercentage: 0.9 }] },
    options: baseOptions({
      scales: {
        x: { type: 'time', time: { unit: data.length > 120 ? 'month' : data.length > 21 ? 'week' : 'day', tooltipFormat: 'dd.MM.yyyy', displayFormats: { day: 'dd.MM.', week: 'dd.MM.', month: 'MMM yy' } }, grid: { display: false }, border: { color: cssVar('--axis') } },
        y: { beginAtZero: true, ticks: fmt === fmtNum ? { precision: 0 } : { callback: (v) => fmt(v) }, border: { display: false } },
      },
      plugins: { ...baseOptions().plugins, tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (c) => ` ${label}: ${fmt(c.parsed.y)}` } } },
    }),
  })
}

/** Alle Linien der Verlaufs-Diagramme nach Sprache geordnet, begrenzt auf die gewählte Sprache. */
function chartSeries() {
  return state.data.books.flatMap((b, i) => bookListings(b).map((l) => ({
    b, l, key: l.key, color: seriesColor(i),
    // gestrichelt = weiterer Marktplatz desselben Buchs, gepunktet = Farbe kommt zum zweiten Mal vor
    dash: !l.primary ? 'dashed' : i >= 8 ? 'dotted' : 'solid',
  }))).filter(({ b }) => state.chartLanguage === 'all' || bookLanguage(b) === state.chartLanguage)
    .sort((x, y) => SORT_COLUMNS.language(x) - SORT_COLUMNS.language(y))
}
const DASH = { solid: [], dashed: [8, 5], dotted: [2, 4] }

function historyDatasets(field) {
  const from = state.days ? Date.now() - state.days * DAY : 0
  const all = chartSeries()
  const picked = all.filter((x) => state.picked.has(x.key))
  return (picked.length ? picked : all).map(({ b, l, key, color, dash }) => {
    const pts = (state.data.histories[key] || [])
      .filter((s) => s[field] != null && Date.parse(s.t) >= from)
      .map((s) => ({ x: s.t, y: s[field] }))
    return {
      label: `${bookName(b)} · ${MARKETS[l.marketplace].label}`,
      data: pts,
      borderColor: color,
      backgroundColor: color,
      borderDash: DASH[dash],
      borderWidth: picked.length ? 3 : 2,
      pointRadius: pts.length < 40 ? 3 : 0,
      pointHoverRadius: 5,
      tension: 0.2,
    }
  })
}

function lineChart(id, field, { reverseLog = false } = {}) {
  const datasets = historyDatasets(field)
  setChart(id, {
    type: 'line',
    data: { datasets },
    options: baseOptions({
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      plugins: {
        ...baseOptions().plugins,
        tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (c) => ` ${c.dataset.label}: ${reverseLog ? '#' : ''}${fmtNum(c.parsed.y)}` } },
      },
      scales: {
        x: { type: 'time', time: { tooltipFormat: 'dd.MM.yyyy HH:mm', displayFormats: { hour: 'HH:mm', day: 'dd.MM.', week: 'dd.MM.', month: 'MMM yy' } }, ticks: { maxRotation: 0, autoSkipPadding: 16 }, grid: { display: false }, border: { color: cssVar('--axis') } },
        y: reverseLog
          ? { type: 'logarithmic', reverse: true, border: { display: false }, ticks: { callback: (v) => (/^[125]/.test(String(v)) ? '#' + fmtNum(v) : '') } }
          : { beginAtZero: false, ticks: { precision: 0 }, border: { display: false } },
      },
    }),
  })
}

/** Buchauswahl über den Verlaufs-Diagrammen: Sprache, dann Titel an- und abwählen. Ohne Auswahl sind alle Linien zu sehen. */
function renderChartFilter() {
  const langs = usedLanguages()
  if (!langs.includes(state.chartLanguage)) state.chartLanguage = 'all'
  const el = $('#chart-lang')
  el.hidden = langs.length < 2
  el.innerHTML = [['all', 'Alle Sprachen'], ...langs.map((l) => [l, LANGUAGES[l].label])].map(([k, label]) =>
    `<button data-lang="${k}" role="radio" aria-checked="${k === state.chartLanguage}">${label}</button>`).join('')
  const series = chartSeries()
  const n = series.filter((x) => state.picked.has(x.key)).length
  $('#chart-books').innerHTML = series.map(({ b, l, key, color, dash }) => {
    const bsr = latestOf(key)?.bsr
    return `<button type="button" class="pick" data-pick="${key}" aria-pressed="${state.picked.has(key)}" title="${esc(bookName(b))} · ${MARKETS[l.marketplace].label}">
      <i class="line" style="border-top:3px ${dash} ${color}"></i>
      <span class="pick-title">${esc(bookName(b))}</span>
      <span class="muted small nowrap">${marketOf(l).label.replace('amazon', '')}${bsr ? ` · #${fmtNum(bsr)}` : ''}</span></button>`
  }).join('')
  $('#chart-books').classList.toggle('has-picks', n > 0)
  $('#chart-reset').disabled = !n
  $('#chart-pick-info').textContent = n ? `${n} von ${series.length} ausgewählt` : `alle ${series.length} sichtbar`
  $('#reviews-sub').textContent = `Gleiche Auswahl wie beim BSR-Verlauf (${n ? `${n} von ${series.length}` : 'alle'})`
}

function updateLineCharts() {
  prefs.picked = [...state.picked]
  prefs.chartLanguage = state.chartLanguage
  savePrefs()
  renderChartFilter()
  lineChart('chart-bsr', 'bsr', { reverseLog: true })
  lineChart('chart-reviews', 'reviews')
}

function renderCharts() {
  chartDefaults()
  barChart('chart-units', 'units', 'Einheiten', 'units-sub')
  lineChart('chart-bsr', 'bsr', { reverseLog: true })
  lineChart('chart-reviews', 'reviews')
}

// ---------- Laden ----------
// ---------- Testleser (familydoku.com, MailerLite) ----------
const TL_BUCH = { mini: 'MiniDoku', junior: 'JuniorDoku', teen: 'TeenDoku' }
async function loadTestleser() {
  let d
  try { d = await api('testleser') } catch (err) {
    if (err.message === 'unauthorized') return
    $('#tl-card').hidden = false
    $('#tl-sub').innerHTML = `<span class="error">⚠ ${esc(err.message)}</span>`
    return
  }
  $('#tl-card').hidden = false
  if (!d.configured) {
    $('#tl-sub').textContent = 'MAILERLITE_TOKEN in Netlify setzen, dann erscheinen hier die Testleser.'
    $('#tl-books').innerHTML = ''
    $('#tl-table tbody').innerHTML = ''
    return
  }
  const n = d.notify || {}
  $('#tl-sub').innerHTML = `${fmtNum(d.leser.length)} Testleser · ${(() => { const r = d.leser.filter((l) => l.rueckmeldung).length; return `${fmtNum(r)} Rückmeldung${r === 1 ? '' : 'en'}` })()}` +
    (n.lastError ? ` · <span class="error" title="${esc(n.lastError)}">⚠ E-Mail-Hinweis: ${esc(n.lastError)}</span>`
      : n.lastSent ? ` · letzte E-Mail ${rel(n.lastSent)}` : n.checkedAt ? ' · E-Mail-Hinweis aktiv' : '')
  $('#tl-books').innerHTML = Object.values(d.books).map((b) => `<div class="tl-book">
      <strong>${esc(b.name)}</strong><span>${fmtNum(b.vergeben)} von ${fmtNum(b.plaetze)} Plätzen · ${fmtNum(b.rueckmeldungen)} Rückmeldung${b.rueckmeldungen === 1 ? '' : 'en'}</span>
      <div class="tl-bar"><i style="width:${Math.min(100, (100 * b.vergeben) / b.plaetze)}%"></i></div></div>`).join('')
  $('#tl-table tbody').innerHTML = d.leser.length ? d.leser.map((l) => `<tr>
      <td class="small" style="white-space:nowrap">${l.datum ? new Date(l.datum).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '–'}</td>
      <td><strong>${esc(l.name || '–')}</strong><br><span class="muted small">${esc(l.email)}</span>${l.nachricht ? `<br><span class="small">„${esc(l.nachricht)}“</span>` : ''}</td>
      <td>${esc(TL_BUCH[l.buch] || l.buch || '–')}</td>
      <td class="small">${esc(l.wer || '–')}<br><span class="muted">${esc(l.wo || '')}</span></td>
      <td class="small">${l.rueckmeldung ? `✓ ${l.sterne ? esc(l.sterne) + ' ★' : ''}${l.gefallen ? `<br>${esc(l.gefallen)}` : ''}${l.rezension ? `<br><span class="muted">Rezension: ${esc(l.rezension)}</span>` : ''}` : '<span class="muted">noch offen</span>'}</td>
    </tr>`).join('') : '<tr><td colspan="5" class="muted">Noch keine Anmeldungen.</td></tr>'
}

async function load() {
  const data = await api('data')
  state.data = data
  // Auswahl gelöschter Bücher oder Marktplätze vergessen
  const keys = new Set(allListings().map((l) => l.key))
  for (const k of state.picked) if (!keys.has(k)) state.picked.delete(k)
  $('#login').hidden = true
  $('#app').hidden = false
  render()
  loadTestleser()
}

function progress(text, kind = 'warn') {
  $('#progress').hidden = !text
  $('#progress').className = `banner ${kind}`
  $('#progress').textContent = text || ''
}

function driveResultText(r) {
  if (!r?.configured) return ''
  if (r.error && !r.sales) return `⚠ ${r.error}`
  const one = (x, label) => {
    if (!x) return ''
    const more = x.pending > 0 ? ` Noch ${x.pending} Datei(en) offen – kommen beim nächsten Aktualisieren.` : ''
    if (x.error && x.imported) return `✓ ${label} „${x.name}“ importiert (${fmtNum(x.added)} neu, ${fmtNum(x.replaced)} aktualisiert). ⚠ ${x.error}${more}`
    if (x.error) return `⚠ ${label}: ${x.error.replace(/^Google Drive: /, '')}${more}`
    if (x.imported) return `✓ ${label} „${x.name}“ importiert (${fmtNum(x.added)} neu, ${fmtNum(x.replaced)} aktualisiert).${more}`
    if (x.unchanged) return `${label} unverändert.`
    return ''
  }
  return [one(r.sales, 'KDP-Bericht'), one(r.ads, 'Werbebericht'), one(r.adsUs, 'Werbebericht USA')].filter(Boolean).join(' ')
}

async function importDrive({ force = false } = {}) {
  progress('Prüfe Google Drive auf neue Berichte …', 'info')
  try {
    return await api(`drive-import${force ? '?force=1' : ''}`, { method: 'POST' })
  } catch (e) {
    return { configured: true, error: e.message }
  }
}

/** asins: Schlüssel der Produktseiten (ASIN oder ASIN@Marktplatz). */
async function refreshAll(asins = allListings().map((l) => l.key), { withDrive = true } = {}) {
  const btn = $('#btn-refresh')
  btn.disabled = true
  const errors = []
  let queued = 0
  let driveMsg = ''
  try {
    if (withDrive && state.data.drive?.configured) driveMsg = driveResultText(await importDrive())
    for (let i = 0; i < asins.length; i++) {
      progress(`Rufe Amazon-Daten ab … ${i + 1} / ${asins.length}`, 'info')
      try {
        const r = await api(`refresh/${asins[i]}`, { method: 'POST' })
        if (r.lastError) errors.push(`${asins[i]}: ${r.lastError}`)
        if (r.queued) queued++
      } catch (e) { errors.push(`${asins[i]}: ${e.message}`) }
    }
    await load()
    const first = (errors[0]?.replace(/^[A-Z0-9]{10}(@[a-z]+)?: /, '') || '').replace(/([^.])$/, '$1.')
    const amazonMsg = errors.length
      ? `⚠ ${errors.length} von ${asins.length} Abruf(en) fehlgeschlagen: ${first}` +
        (queued ? ` Der Hintergrundjob versucht es innerhalb von 15 Minuten erneut.` : '')
      : ''
    const msg = [amazonMsg, driveMsg].filter(Boolean).join(' ')
    progress(msg, /⚠/.test(msg) ? 'warn' : 'ok')
  } finally {
    btn.disabled = false
  }
}

// ---------- Events ----------
$('#range').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-days]')
  if (!b) return
  state.days = Number(b.dataset.days)
  prefs.days = state.days; savePrefs()
  render()
})
$('#marketplace').addEventListener('change', (e) => {
  state.marketplace = e.target.value
  prefs.marketplace = state.marketplace; savePrefs()
  render()
})
$('#btn-refresh').addEventListener('click', () => refreshAll())

$('#books-table tbody').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-del]')
  const edit = e.target.closest('[data-edit]')
  if (del) {
    const asin = del.dataset.del
    if (!confirm(`Buch ${asin} aus dem Dashboard entfernen?`)) return
    const keep = confirm('BSR-/Bewertungsverlauf behalten (falls du es später wieder hinzufügst)?\nOK = behalten, Abbrechen = löschen')
    await api(`books/${asin}${keep ? '' : '?history=delete'}`, { method: 'DELETE' })
    return load()
  }
  if (edit) return openBookDialog(state.data.books.find((b) => b.asin === edit.dataset.edit))
  if (e.target.closest('a')) return
  const row = e.target.closest('tr[data-asin]')
  if (!row) return
  // Klick auf eine Buchzeile wählt das Buch (alle Marktplätze) in den Diagrammen aus bzw. ab
  const book = state.data.books.find((b) => b.asin === row.dataset.asin)
  const keys = bookListings(book).map((l) => l.key)
  const on = keys.some((k) => state.picked.has(k))
  for (const k of keys) on ? state.picked.delete(k) : state.picked.add(k)
  // Buch sichtbar machen, auch wenn im Diagramm gerade eine andere Sprache gewählt ist
  if (!on && state.chartLanguage !== 'all' && bookLanguage(book) !== state.chartLanguage) state.chartLanguage = 'all'
  renderTable()
  updateLineCharts()
})

$('#view').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]')
  if (!b) return
  state.view = b.dataset.view
  prefs.view = state.view; savePrefs()
  renderTable()
})
$('#chart-lang').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-lang]')
  if (!b) return
  state.chartLanguage = b.dataset.lang
  updateLineCharts()
})
$('#chart-books').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-pick]')
  if (!b) return
  const key = b.dataset.pick
  if (!state.picked.delete(key)) state.picked.add(key)
  updateLineCharts()
  renderTable()
  document.querySelector(`[data-pick="${key}"]`)?.focus()
})
$('#chart-reset').addEventListener('click', () => {
  state.picked.clear()
  updateLineCharts()
  renderTable()
})

$('#unmapped').addEventListener('click', async (e) => {
  const neu = e.target.closest('[data-new-book]')
  if (neu) return openBookDialog(null, { asin: neu.dataset.newBook, marketplace: neu.dataset.market || 'de' })
  const btn = e.target.closest('[data-map]')
  if (!btn) return
  const id = btn.dataset.map
  const asin = document.querySelector(`[data-map-select="${CSS.escape(id)}"]`).value
  const book = state.data.books.find((b) => b.asin === asin)
  await api('books', { method: 'POST', body: JSON.stringify({ asin, ids: [...(book.ids || []), id] }) })
  load()
})

/** Marktplatz-Auswahl im Dialog: Hauptmarktplatz ist bei den weiteren gesperrt. */
function syncMarketChoice() {
  const f = $('#form-add')
  for (const c of f.querySelectorAll('input[name="markets"]')) {
    c.disabled = c.value === f.marketplace.value
    if (c.disabled) c.checked = false
  }
  f.language.options[0].textContent = `Automatisch (${LANGUAGES[MARKETS[marketKey(f.marketplace.value)].language].label})`
}
$('#form-add').marketplace.innerHTML = Object.entries(MARKETS).map(([k, m]) => `<option value="${k}">${m.label} (${m.currency})</option>`).join('')
$('#form-add').language.innerHTML = '<option value="">Automatisch</option>' + Object.entries(LANGUAGES).map(([k, l]) => `<option value="${k}">${l.label}</option>`).join('')
$('#add-markets').innerHTML = Object.entries(MARKETS).map(([k, m]) => `<label><input type="checkbox" name="markets" value="${k}"> ${m.label}</label>`).join('')
$('#form-add').marketplace.addEventListener('change', syncMarketChoice)

function openBookDialog(book, preset = {}) {
  const f = $('#form-add')
  f.reset()
  $('#add-error').textContent = ''
  $('#add-title').textContent = book ? 'Buch bearbeiten' : 'Buch hinzufügen'
  f.asin.readOnly = !!book
  if (book) {
    f.asin.value = book.asin
    f.label.value = book.label || ''
    f.ids.value = (book.ids || []).filter((x) => x !== book.asin).join(', ')
    f.priceFormat.value = book.priceFormat || 'auto'
    f.marketplace.value = marketKey(book.marketplace)
    f.language.value = LANGUAGES[book.language] ? book.language : ''
    for (const c of f.querySelectorAll('input[name="markets"]')) c.checked = (book.markets || []).includes(c.value)
  } else {
    if (preset.asin) f.asin.value = preset.asin
    f.marketplace.value = marketKey(preset.marketplace)
  }
  syncMarketChoice()
  $('#dlg-add').showModal()
}
$('#btn-add').addEventListener('click', () => openBookDialog(null))
$('#btn-add-empty').addEventListener('click', () => openBookDialog(null))

$('#add-submit').addEventListener('click', async (e) => {
  e.preventDefault()
  const f = $('#form-add')
  if (!f.reportValidity()) return
  const asin = f.asin.value.trim().toUpperCase()
  const known = new Set(allListings().map((l) => l.key))
  const markets = [...f.querySelectorAll('input[name="markets"]:checked')].map((c) => c.value)
  try {
    await api('books', { method: 'POST', body: JSON.stringify({ asin, label: f.label.value.trim(), ids: f.ids.value, priceFormat: f.priceFormat.value, marketplace: f.marketplace.value, markets, language: f.language.value }) })
    $('#dlg-add').close()
    await load()
    // Neue Produktseiten (neues Buch oder zusätzlicher Marktplatz) gleich abrufen
    const fresh = allListings().filter((l) => l.asin === asin && !known.has(l.key)).map((l) => l.key)
    if (fresh.length) refreshAll(fresh, { withDrive: false })
  } catch (err) {
    $('#add-error').textContent = err.message
  }
})

// Upload
let pendingRows = null
let pendingKind = 'sales'
$('#btn-upload').addEventListener('click', () => {
  pendingRows = null
  $('#form-upload').reset()
  $('#upload-preview').innerHTML = ''
  $('#upload-error').textContent = ''
  $('#upload-submit').disabled = true
  $('#dlg-upload').showModal()
})

async function handleFile(file) {
  $('#upload-error').textContent = ''
  $('#upload-preview').textContent = 'Lese Datei …'
  try {
    // CSV ohne Typerkennung lesen, sonst wird „10.11.2026“ zum 11. Oktober
    const wb = /\.csv$/i.test(file.name)
      ? XLSX.read((await file.text()).replace(/^\uFEFF/, ''), { type: 'string', raw: true })
      : XLSX.read(await file.arrayBuffer(), { cellDates: true })
    const sheets = wb.SheetNames.map((name) => ({
      name, rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' }),
    }))
    const ads = parseAdsWorkbook(sheets, { fileName: file.name })
    if (ads.rows.length) {
      const dates = ads.rows.map((r) => r.date).sort()
      const a = sumAds(ads.rows)
      pendingRows = ads.rows
      pendingKind = 'ads'
      $('#upload-preview').innerHTML = `<strong>Werbebericht: ${fmtNum(ads.rows.length)} Datensätze</strong> erkannt
        (${new Date(dates[0]).toLocaleDateString('de-DE')} – ${new Date(dates[dates.length - 1]).toLocaleDateString('de-DE')})<br>
        ${fmtNum(new Set(ads.rows.map((r) => r.campaign)).size)} Kampagnen · ${fmtNum(a.clicks)} Klicks · Ausgaben ${money(a.spend, a.currency)} · Umsatz ${money(a.sales, a.currency)}`
      $('#upload-submit').disabled = false
      return
    }
    const { rows, sheetsUsed, skipped } = parseKdpWorkbook(sheets)
    if (!rows.length) throw new Error('Keine Daten erkannt. Ist das ein KDP-Bericht (Tantiemen/Bestellungen) oder ein Sponsored-Products-Bericht?')
    pendingKind = 'sales'
    const dates = rows.map((r) => r.date).sort()
    const s = sumSales(rows)
    pendingRows = rows
    $('#upload-preview').innerHTML = `<strong>${fmtNum(rows.length)} Datensätze</strong> erkannt
      (${new Date(dates[0]).toLocaleDateString('de-DE')} – ${new Date(dates[dates.length - 1]).toLocaleDateString('de-DE')})<br>
      ${fmtNum(s.units)} Einheiten · ${fmtNum(s.kenp)} KENP · ${royaltyText(s.royalty).main}${royaltyText(s.royalty).rest ? ' (' + royaltyText(s.royalty).rest + ')' : ''}<br>
      <span class="muted">Blätter: ${sheetsUsed.map(esc).join(', ')}${skipped.length ? ` · übersprungen: ${skipped.map(esc).join(', ')}` : ''}</span>`
    $('#upload-submit').disabled = false
  } catch (err) {
    pendingRows = null
    $('#upload-preview').innerHTML = ''
    $('#upload-error').textContent = err.message
    $('#upload-submit').disabled = true
  }
}
$('#file').addEventListener('change', (e) => e.target.files[0] && handleFile(e.target.files[0]))
const drop = $('#drop')
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over') })
drop.addEventListener('dragleave', () => drop.classList.remove('over'))
drop.addEventListener('drop', (e) => {
  e.preventDefault(); drop.classList.remove('over')
  if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0])
})
$('#upload-submit').addEventListener('click', async (e) => {
  e.preventDefault()
  if (!pendingRows) return
  $('#upload-submit').disabled = true
  try {
    let added = 0, replaced = 0
    for (let i = 0; i < pendingRows.length; i += 3000) {
      const r = await api(pendingKind, { method: 'POST', body: JSON.stringify({ rows: pendingRows.slice(i, i + 3000) }) })
      added += r.added; replaced += r.replaced
    }
    $('#dlg-upload').close()
    progress(`✓ Import abgeschlossen: ${fmtNum(added)} neu, ${fmtNum(replaced)} aktualisiert.`, 'ok')
    setTimeout(() => progress(''), 6000)
    load()
  } catch (err) {
    $('#upload-error').textContent = err.message
    $('#upload-submit').disabled = false
  }
})

// Einstellungen
$('#btn-settings').addEventListener('click', () => {
  const n = state.data.sales.length
  const dates = state.data.sales.map((r) => r.date)
  const nAds = (state.data.ads || []).length
  $('#settings-info').textContent = (n
    ? `${fmtNum(n)} Verkaufsdatensätze gespeichert (${dates[0]} bis ${dates[dates.length - 1]}).`
    : 'Noch keine Verkaufsdaten importiert.') + (nAds ? ` ${fmtNum(nAds)} Werbedatensätze gespeichert.` : '')
  $('#fetch-info').textContent = fetchingText().replace(/^Amazon-Abruf: /, '')
  const fx = state.data.fx || {}
  $('#fx-info').innerHTML = fx.rates?.USD
    ? `1 € = ${nf.format(fx.rates.USD)} $${fx.rates.GBP ? ` = ${nf.format(fx.rates.GBP)} £` : ''} · Quelle ${esc(fx.source || 'EZB')}${fx.date ? `, Kurs vom ${new Date(fx.date).toLocaleDateString('de-DE')}` : ''}. Tantiemen und Werbekosten in Fremdwährung werden damit in EUR umgerechnet.` +
      (fx.error ? `<br><span class="error">⚠ Letzter Abruf fehlgeschlagen, es gilt der gespeicherte Kurs: ${esc(fx.error)}</span>` : '')
    : `<span class="error">⚠ Noch kein Wechselkurs verfügbar${fx.error ? `: ${esc(fx.error)}` : ''}. Beträge in Fremdwährung werden bis dahin nicht in EUR mitgezählt.</span>`
  renderDriveInfo()
  $('#diag-asin').innerHTML = state.data.books.flatMap((b) => bookListings(b).map((l) => `<option value="${l.key}">${esc(bookName(b))} · ${marketOf(l).label}</option>`)).join('')
  $('#diag-row').hidden = !state.data.books.length
  $('#diag-out').innerHTML = ''
  $('#dlg-settings').showModal()
})
function renderDriveInfo() {
  const d = state.data.drive || {}
  $('#drive-section').hidden = !d.configured
  if (!d.configured) return
  const line = (x = {}, label, prefix) => [
    `<strong>${label}:</strong> ` + (x.name
      ? `${esc(x.name)} (Datei vom ${new Date(x.modifiedTime).toLocaleString('de-DE')}, importiert ${rel(x.importedAt)})`
      : x.notFound ? `keine <code>${prefix}</code> im Ordner` : 'noch nichts importiert'),
    x.error ? `<span class="error">⚠ ${esc(x.error)}</span>` : '',
  ].filter(Boolean).join('<br>')
  const salesFiles = d.sales?.files?.length > 1
    ? `<span class="muted">${d.sales.files.length} KDP-Berichte der letzten 7 Tage gefunden (z. B. je KDP-Konto einer)${d.sales.pending > 0 ? `, davon ${d.sales.pending} noch nicht geladen` : ', alle geladen'}.</span>`
    : d.sales?.needsMultiScript
      ? `<span class="muted">Hinweis: Es wird nur der zuletzt abgelegte KDP-Bericht gelesen. Für mehrere KDP-Konten Apps Script Version ${d.sales.needsMultiScript} bereitstellen (Code aus dem Repo, bestehende Bereitstellung bearbeiten → „Neue Version“).</span>`
      : ''
  const adFiles = d.ads?.files?.length > 1
    ? `<span class="muted">${d.ads.files.length} Werbeberichte (ohne USA): ${d.ads.files.map((f) => esc(f.name)).join(', ')}${d.ads.pending > 0 ? ` · ${d.ads.pending} noch nicht geladen` : ''}.</span>`
    : ''
  $('#drive-info').innerHTML = [
    line(d.sales, 'KDP-Bericht', 'KDP_Dashboard*.xlsx'),
    salesFiles,
    line(d.ads, 'Werbebericht', 'Sponsored_Products*.xlsx'),
    adFiles,
    d.adsUs?.needsScript
      ? `<strong>Werbebericht USA:</strong> <span class="muted">Apps Script Version ${d.adsUs.needsScript} nötig (Code aus dem Repo einfügen, neue Version bereitstellen).</span>`
      : line(d.adsUs, 'Werbebericht USA', 'Sponsored_Products*_US.csv'),
    d.sales?.checkedAt ? `<span class="muted">Zuletzt geprüft ${rel(d.sales.checkedAt)}. Wird stündlich und bei „Jetzt aktualisieren“ geprüft.</span>` : '',
  ].filter(Boolean).join('<br>')
}

$('#btn-drive').addEventListener('click', async () => {
  $('#btn-drive').disabled = true
  const r = await importDrive({ force: true })
  await load()
  renderDriveInfo()
  const msg = driveResultText(r)
  progress(msg, /⚠/.test(msg) ? 'warn' : 'ok')
  $('#btn-drive').disabled = false
})

function shortError(msg) {
  if (/Bot-Schutz|Captcha|blockiert/i.test(msg)) return 'Von Amazon blockiert'
  if (/Kontingent|API-Key/i.test(msg)) return 'Scraping-Dienst: Key/Kontingent'
  if (/Zeitüberschreitung/i.test(msg)) return 'Zeitüberschreitung'
  if (/404/.test(msg)) return 'Nicht gefunden (ASIN?)'
  return msg.split(' – ')[0]
}

function fetchingText() {
  const f = state.data.fetching || {}
  const via = { direct: 'direkt von Amazon', proxy: `über ${f.provider}`, fallback: `direkt, bei Ablehnung über ${f.provider}` }[f.mode] || 'direkt'
  return `Amazon-Abruf: ${via}, jedes Buch etwa alle ${nf.format(f.intervalHours || 3)} Std.`
}

$('#btn-diag').addEventListener('click', async () => {
  const out = $('#diag-out')
  out.innerHTML = '<p class="muted">Teste Abruf … (bis zu 10 Sekunden)</p>'
  $('#btn-diag').disabled = true
  try {
    const r = await api(`diagnose/${$('#diag-asin').value}`)
    const steps = r.log.map((l) => `<tr><td>${esc(l.step)}</td><td class="num">${l.status ?? '–'}</td><td class="num">${fmtNum(l.ms)} ms</td><td>${
      l.error ? esc(l.error) : l.blocked ? '⚠ Bot-Schutz/Captcha' : l.status >= 400 ? '⚠ abgelehnt' : '✓'}</td></tr>`).join('')
    const p = r.parsed
    out.innerHTML = `<p><strong>${r.ok ? `✓ Erfolgreich (${esc(r.via)})` : '⚠ Fehlgeschlagen'}</strong>${r.error ? ` – ${esc(r.error)}` : ''}</p>
      <table class="diag"><thead><tr><th>Schritt</th><th class="num">HTTP</th><th class="num">Dauer</th><th>Ergebnis</th></tr></thead><tbody>${steps}</tbody></table>
      ${r.url ? `<p class="muted small">${esc(r.url)}</p>` : ''}
      ${p ? `<p class="muted">Gelesen: Preis ${p.price != null ? money(p.price, p.currency) : '–'} · Bewertung ${p.rating != null ? nf1.format(p.rating) : '–'} · Rezensionen ${fmtNum(p.reviews)} · BSR ${p.bsr ? '#' + fmtNum(p.bsr) : '–'}</p>
      <p class="muted">Ausgaben: ${(p.formats || []).length ? p.formats.map((f) => `${FORMAT_LABEL[f.key] || esc(f.name)} ${f.price != null ? money(f.price, p.currency) : '–'}${f.asin ? ` (${f.asin})` : ''}${f.selected ? ' ← diese Seite' : ''}`).join(' · ') : 'keine Format-Kacheln gefunden'}</p>` : ''}`
  } catch (err) {
    out.innerHTML = `<p class="error">${esc(err.message)}</p>`
  } finally {
    $('#btn-diag').disabled = false
  }
})

$('#btn-clear-sales').addEventListener('click', async () => {
  if (!confirm('Wirklich alle importierten Verkaufsdaten löschen? Amazon-Daten (BSR, Bewertungen) bleiben erhalten.')) return
  await api('sales', { method: 'DELETE' })
  $('#dlg-settings').close()
  load()
})
$('#btn-clear-ads').addEventListener('click', async () => {
  if (!confirm('Wirklich alle importierten Werbedaten löschen? Die Kampagnen-Zuordnungen bleiben erhalten.')) return
  await api('ads', { method: 'DELETE' })
  $('#dlg-settings').close()
  load()
})
$('#btn-logout').addEventListener('click', () => {
  store.del(TOKEN_KEY)
  $('#dlg-settings').close()
  showLogin()
})

// Automatisch neu laden, solange die Seite offen ist
setInterval(() => { if (!document.hidden && state.data) load().catch(() => {}) }, AUTO_RELOAD_MS)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.data && Date.now() - Date.parse(state.data.now) > AUTO_RELOAD_MS) load().catch(() => {})
})
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => state.data && render())

// Start
if (store.get(TOKEN_KEY)) load().catch((err) => { if (err.message !== 'unauthorized') showLogin(err.message) })
else showLogin()
