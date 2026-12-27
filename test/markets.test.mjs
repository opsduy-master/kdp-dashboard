import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatKey, parseProduct, productUrl } from '../netlify/lib/scrape.mjs'
import { proxyProvider } from '../netlify/lib/fetch-amazon.mjs'
import { importList } from '../netlify/lib/drive-import.mjs'
import { mergeAds } from '../netlify/lib/sales.mjs'
import { adMarket, bookLanguage, bookListings, countryFromFileName, marketFromName } from '../public/markets.js'
import { parseAdsWorkbook, parseKdpWorkbook } from '../public/kdp-parser.js'

const page = ({ price, rating, reviews, rank }) => `
<span id="productTitle">JuniorDoku</span>
<div id="corePriceDisplay_desktop_feature_div"><span class="a-price"><span class="a-offscreen">${price}</span></span></div>
<span id="acrPopover" title="${rating}"></span>
<span id="acrCustomerReviewText">${reviews}</span>
<div id="detailBulletsWrapper_feature_div"><ul><li>${rank}</li></ul></div>`

test('amazon.co.uk: Pfund und Rang ohne „#“', () => {
  const p = parseProduct(page({
    price: '£9.99', rating: '4.6 out of 5 stars', reviews: '1,234 ratings',
    rank: `<span>Best Sellers Rank:</span> 12,345 in Books (<a>See Top 100 in Books</a>) <ul><li>7 in Puzzles for Children</li><li>1,024 in Sudoku for Ages 9 &amp; Up</li></ul> Customer Reviews: 4.6`,
  }), { marketplace: 'uk' })
  assert.deepEqual([p.currency, p.price, p.rating, p.reviews, p.bsr, p.bsrCategory], ['GBP', 9.99, 4.6, 1234, 12345, 'Books'])
  assert.deepEqual(p.subRanks, [{ rank: 7, category: 'Puzzles for Children' }, { rank: 1024, category: 'Sudoku for Ages 9 & Up' }])
})

test('amazon.es: Rang mit „nº“ und deutscher Zahlenschreibweise', () => {
  const p = parseProduct(page({
    price: '12,99 €', rating: '4,5 de 5 estrellas', reviews: '1.234 valoraciones',
    rank: `<span>Clasificación en los más vendidos de Amazon:</span> nº23.543 en Libros (<a>Ver el Top 100 en Libros</a>) <ul><li>nº12 en Juegos de lógica para niños</li><li>n.º 105 en Sudokus</li></ul> Opiniones de los clientes: 4,5 de 5`,
  }), { marketplace: 'es' })
  assert.deepEqual([p.currency, p.price, p.rating, p.reviews, p.bsr, p.bsrCategory], ['EUR', 12.99, 4.5, 1234, 23543, 'Libros'])
  assert.deepEqual(p.subRanks, [{ rank: 12, category: 'Juegos de lógica para niños' }, { rank: 105, category: 'Sudokus' }])
})

test('amazon.fr: Tausender mit (geschütztem) Leerzeichen', () => {
  const p = parseProduct(page({
    price: '12,99\u00a0€', rating: '4,7 sur 5 étoiles', reviews: '1\u202f234 évaluations',
    rank: `<span>Classement des meilleures ventes d'Amazon :</span> 12\u00a0345 en Livres (<a>Voir les 100 premiers en Livres</a>) <ul><li>3 en Énigmes pour enfants</li><li>1\u202f020 en Sudoku</li></ul> Commentaires client : 4,7 sur 5`,
  }), { marketplace: 'fr' })
  assert.deepEqual([p.currency, p.price, p.rating, p.reviews, p.bsr, p.bsrCategory], ['EUR', 12.99, 4.7, 1234, 12345, 'Livres'])
  assert.deepEqual(p.subRanks, [{ rank: 3, category: 'Énigmes pour enfants' }, { rank: 1020, category: 'Sudoku' }])
})

test('Ausgaben auf Spanisch und Französisch, URLs und Proxy-Länder', () => {
  assert.deepEqual(['Tapa blanda', 'Tapa dura', 'Broché', 'Relié', 'Format Kindle'].map(formatKey), ['paperback', 'hardcover', 'paperback', 'hardcover', 'ebook'])
  assert.equal(productUrl('B0HQF5HHGX', 'uk'), 'https://www.amazon.co.uk/dp/B0HQF5HHGX')
  assert.match(proxyProvider({ SCRAPERAPI_KEY: 'k' }).url(productUrl('X', 'uk')), /country_code=uk&/)
  assert.match(proxyProvider({ SCRAPINGBEE_KEY: 'k' }).url(productUrl('X', 'uk')), /country_code=gb&/)
  assert.match(proxyProvider({ SCRAPEDO_TOKEN: 'k' }).url(productUrl('X', 'fr')), /geoCode=fr&/)
})

test('Sprache und Produktseiten eines Buchs', () => {
  assert.equal(bookLanguage({}), 'de')
  assert.equal(bookLanguage({ marketplace: 'com' }), 'en')
  assert.equal(bookLanguage({ marketplace: 'com', language: 'es' }), 'es')
  assert.deepEqual(bookListings({ asin: 'A', marketplace: 'com', markets: ['uk', 'com', 'xx'] }).map((l) => [l.key, l.marketplace]), [['A', 'com'], ['A@uk', 'uk']])
  assert.deepEqual(['Amazon.co.uk', 'Amazon.es', 'Amazon.fr', 'Amazon.com', 'Amazon.com.au', 'Amazon.nl'].map(marketFromName), ['uk', 'es', 'fr', 'com', null, null])
})

test('KDP-Bericht: UK-Verkäufe in Pfund', () => {
  const { rows } = parseKdpWorkbook([{ name: 'Paperback Royalty', rows: [
    ['Royalty Date', 'Title', 'ASIN', 'Marketplace', 'Net Units Sold', 'Royalty'],
    ['2026-12-27', 'JuniorDoku', 'B0HQF5HHGX', 'Amazon.co.uk', 2, 7.6]] }])
  assert.equal(rows[0].currency, 'GBP')
})

const AD_HEAD = ['Datum', 'Währung des Budgets', 'Kampagnenname', 'Land der Kampagne', 'Targeting', 'Impressions', 'Klicks', 'Gesamtkosten', 'Verkäufe']
const adSheet = (country, cur, name = 'JuniorDoku / A') => [{ name: 'x', rows: [AD_HEAD, ['27.12.2026', cur, name, country, 'close-match', 10, 1, 0.5, 0]] }]

test('Werbung: gleichnamige Kampagnen aus DE, ES, FR und UK bleiben getrennt', () => {
  const all = [['DE', 'EUR'], ['ES', 'EUR'], ['FR', 'EUR'], ['GB', 'GBP'], ['US', 'USD']].flatMap(([c, cur]) => parseAdsWorkbook(adSheet(c, cur)).rows)
  assert.deepEqual(all.map((r) => r.campaign), ['JuniorDoku / A', 'JuniorDoku / A [ES]', 'JuniorDoku / A [FR]', 'JuniorDoku / A [UK]', 'JuniorDoku / A [US]'])
  assert.deepEqual(all.map(adMarket), ['de', 'es', 'fr', 'uk', 'com'])
  assert.equal(mergeAds([], all).rows.length, 5)
  assert.equal(adMarket({ campaign: 'x [IT]', currency: 'EUR' }), null)
})

test('Werbung: fehlt die Länderspalte, entscheidet der Dateiname', () => {
  assert.deepEqual(['Sponsored_Products_Targeting_Bericht_ES.csv', 'UK_Sponsored_Products.xlsx', 'Sponsored_Products.xlsx', 'Sponsored_Products_US.csv'].map(countryFromFileName), ['ES', 'UK', '', ''])
  assert.equal(parseAdsWorkbook(adSheet('', 'EUR'), { fileName: 'Sponsored_Products_ES.csv' }).rows[0].campaign, 'JuniorDoku / A [ES]')
  assert.equal(parseAdsWorkbook(adSheet('DE', 'EUR'), { fileName: 'Sponsored_Products_ES.csv' }).rows[0].campaign, 'JuniorDoku / A')
})

test('Drive: je Land wird nur der neueste Werbebericht geholt, alle Länder kommen an', async () => {
  const csv = (country, cur) => Buffer.from([AD_HEAD.join(','), ['27.12.2026', cur, 'JuniorDoku / A', country, 'close-match', 10, 1, 0.5, 0].join(',')].join('\n')).toString('base64')
  const files = {
    deAlt: { name: 'Sponsored_Products.csv', modifiedTime: '2026-12-26T08:00:00Z' },
    de: { name: 'Sponsored_Products.csv', modifiedTime: '2026-12-27T08:00:00Z', data: csv('DE', 'EUR') },
    uk: { name: 'Sponsored_Products_UK.csv', modifiedTime: '2026-12-27T08:01:00Z', data: csv('GB', 'GBP') },
    es: { name: 'Sponsored_Products_ES.csv', modifiedTime: '2026-12-27T08:02:00Z', data: csv('ES', 'EUR') },
  }
  let saved = []
  const calls = []
  const k = { stateKey: 'x', latestPerName: true, parse: parseAdsWorkbook, merge: mergeAds, get: async () => saved, save: async (r) => { saved = r } }
  const body = { files: Object.entries(files).map(([id, f]) => ({ id, name: f.name, modifiedTime: f.modifiedTime })) }
  const r = await importList(k, 'ads', body, {}, 'now', { fetchFile: async (id) => { calls.push(id); return files[id] }, deadline: Date.now() + 8000, saveState: async () => {} })
  assert.deepEqual(calls, ['de', 'uk', 'es'])
  assert.equal(r.pending, 0)
  assert.deepEqual(saved.map(adMarket).sort(), ['de', 'es', 'uk'])
})
