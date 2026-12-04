import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as XLSX from 'xlsx'
import { importList } from '../netlify/lib/drive-import.mjs'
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

const FILES = { de: DE, us: US }
const listBody = {
  list: true, scriptVersion: 7, files: [
    { id: 'us', name: 'KDP_Dashboard-us.xlsx', modifiedTime: '2026-12-03T23:21:24.026Z' },
    { id: 'de', name: 'KDP_Dashboard-de.xlsx', modifiedTime: '2026-12-03T23:17:47.824Z' },
  ],
}
const opts = (extra = {}) => {
  const calls = []
  const states = {}
  return {
    calls, states,
    o: { fetchFile: async (id) => { calls.push(id); return { id, data: FILES[id] } }, deadline: Date.now() + 8000, saveState: async (key, v) => { states[key] = v }, ...extra },
  }
}

test('zwei KDP-Konten: DE- und US-Bericht werden beide einzeln geholt und importiert', async () => {
  const k = fakeKind()
  const { calls, states, o } = opts()
  const r = await importList(k, 'sales', listBody, {}, '2026-12-04T09:00:00Z', o)
  assert.equal(r.imported, true)
  assert.equal(r.added, 2)
  assert.deepEqual(calls, ['de', 'us']) // älteste zuerst
  assert.deepEqual(k.rows.map((x) => x.marketplace).sort(), ['Amazon.com', 'Amazon.de'])
  assert.equal(k.rows.find((x) => x.marketplace === 'Amazon.de').units, 120)
  assert.equal(states['drive-import'].fileId, 'us')
  assert.equal(states['drive-import'].pending, 0)
  assert.deepEqual(states['drive-import'].seen, ['de@2026-12-03T23:17:47.824Z', 'us@2026-12-03T23:21:24.026Z'])
})

test('schon geladene Dateien werden nicht erneut geholt', async () => {
  const k = fakeKind()
  const { calls, o } = opts()
  const state = { seen: ['de@2026-12-03T23:17:47.824Z', 'us@2026-12-03T23:21:24.026Z'] }
  const r = await importList(k, 'sales', listBody, state, 'now', o)
  assert.equal(r.unchanged, true)
  assert.equal(calls.length, 0)
})

test('reicht die Zeit nicht, bleiben Dateien offen und kommen beim nächsten Lauf', async () => {
  const k = fakeKind()
  const first = opts({ deadline: Date.now() + 1000 }) // zu knapp für eine Datei
  const r1 = await importList(k, 'sales', listBody, {}, 'now', first.o)
  assert.equal(r1.pending, 2)
  assert.equal(first.calls.length, 0)
  const second = opts()
  const r2 = await importList(k, 'sales', listBody, first.states['drive-import'], 'now', second.o)
  assert.equal(r2.pending, 0)
  assert.equal(k.rows.length, 2)
})

test('Zeitüberschreitung bei einer Datei wird gemeldet, die Datei bleibt offen', async () => {
  const k = fakeKind()
  const { o } = opts({ fetchFile: async () => { const e = new Error('x'); e.name = 'TimeoutError'; throw e } })
  const r = await importList(k, 'sales', listBody, {}, 'now', o)
  assert.match(r.error, /Zeitüberschreitung/)
  assert.equal(r.pending, 2)
})

test('bei gleicher Zeile gewinnt die neuere Datei', async () => {
  const k = fakeKind()
  const old = kdpXlsx([['2026-12-03', '2026-12-03', 'JuniorDoku', 'Duy', '9798165352492', 'Amazon.de', '60%', 'Standard', 100, 0, 100, 14, 14, 2.7, 900, 'EUR', 'B0HP8S61SH']])
  const body = { list: true, files: [{ id: 'neu', name: 'b.xlsx', modifiedTime: '2026-12-04T08:00:00.000Z' }, { id: 'alt', name: 'a.xlsx', modifiedTime: '2026-12-03T08:00:00.000Z' }] }
  const data = { neu: DE, alt: old }
  await importList(k, 'sales', body, {}, 'now', { fetchFile: async (id) => ({ data: data[id] }), deadline: Date.now() + 8000, saveState: async () => {} })
  assert.equal(k.rows.length, 1)
  assert.equal(k.rows[0].units, 120)
})
