import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as XLSX from 'xlsx'
import { importMulti } from '../netlify/lib/drive-import.mjs'
import { parseKdpWorkbook } from '../public/kdp-parser.js'
import { mergeSales } from '../netlify/lib/sales.mjs'

const HEAD = ['Tantiemendatum', 'Bestelldatum', 'Titel', 'Name des Autors', 'ISBN', 'Marketplace', 'Tantiementyp', 'Transaktionsart',
  'Verkaufte Einheiten', 'Rückerstattete Einheiten', 'Verkaufte Einheiten (netto)', 'Durchschn. Listenpreis ohne Steuer',
  'Durchschn. Angebotspreis ohne Steuer', 'Durchschn. Herstellungskosten', 'Tantiemen', 'Währung', 'ASIN']

function kdpXlsx(rows) {
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), 'Taschenbuchtantiemen')
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })).toString('base64')
}

function fakeKind(initial = []) {
  const k = { stateKey: 'drive-import', parse: parseKdpWorkbook, merge: mergeSales, rows: initial }
  k.get = async () => k.rows
  k.save = async (rows) => { k.rows = rows }
  return k
}

// Zwei KDP-Konten: DE-Bericht wird früher abgelegt als der US-Bericht – beide müssen ankommen
const DE = kdpXlsx([['2026-12-03', '2026-12-03', 'JuniorDoku', 'Duy', '9798165352492', 'Amazon.de', '60%', 'Standard', 120, 0, 120, 14, 14, 2.7, 1000, 'EUR', 'B0HP8S61SH']])
const US = kdpXlsx([['2026-12-03', '2026-12-01', 'JuniorDoku EN', 'Duy', '9798167313774', 'Amazon.com', '60%', 'Standard', 2, 0, 2, 12.99, 12.34, 2.97, 9.64, 'USD', 'B0HQF5HHGX']])

test('mehrere KDP-Berichte (zwei Konten): DE und US werden beide importiert', async () => {
  const k = fakeKind()
  const states = {}
  const body = {
    multi: true, scriptVersion: 6, files: [
      { id: 'us', name: 'KDP_Dashboard-us.xlsx', modifiedTime: '2026-12-03T23:21:24.026Z', data: US },
      { id: 'de', name: 'KDP_Dashboard-de.xlsx', modifiedTime: '2026-12-03T23:17:47.824Z', data: DE },
    ],
  }
  const r = await importMulti(k, 'sales', body, {}, '2026-12-04T09:00:00Z', { saveState: async (key, v) => { states[key] = v } })
  assert.equal(r.imported, true)
  assert.equal(r.added, 2)
  assert.deepEqual(k.rows.map((x) => x.marketplace).sort(), ['Amazon.com', 'Amazon.de'])
  assert.equal(k.rows.find((x) => x.marketplace === 'Amazon.de').units, 120)
  // Neueste Datei steht im Status, beide gelten als gesehen
  assert.equal(states['drive-import'].fileId, 'us')
  assert.deepEqual(states['drive-import'].seen, ['de@2026-12-03T23:17:47.824Z', 'us@2026-12-03T23:21:24.026Z'])
})

test('mehrere KDP-Berichte: unveränderte Dateien werden nicht erneut importiert', async () => {
  const k = fakeKind()
  const body = { multi: true, scriptVersion: 6, files: [{ id: 'de', name: 'KDP_Dashboard-de.xlsx', modifiedTime: '2026-12-03T23:17:47.824Z', unchanged: true }] }
  const r = await importMulti(k, 'sales', body, { importedAt: 'x' }, 'now', { saveState: async () => {} })
  assert.equal(r.unchanged, true)
  assert.equal(k.rows.length, 0)
})

test('mehrere KDP-Berichte: bei gleicher Zeile gewinnt die neuere Datei', async () => {
  const k = fakeKind()
  const old = kdpXlsx([['2026-12-03', '2026-12-03', 'JuniorDoku', 'Duy', '9798165352492', 'Amazon.de', '60%', 'Standard', 100, 0, 100, 14, 14, 2.7, 900, 'EUR', 'B0HP8S61SH']])
  const body = {
    multi: true, files: [
      { id: 'neu', name: 'b.xlsx', modifiedTime: '2026-12-04T08:00:00.000Z', data: DE },
      { id: 'alt', name: 'a.xlsx', modifiedTime: '2026-12-03T08:00:00.000Z', data: old },
    ],
  }
  await importMulti(k, 'sales', body, {}, 'now', { saveState: async () => {} })
  assert.equal(k.rows.length, 1)
  assert.equal(k.rows[0].units, 120)
})
