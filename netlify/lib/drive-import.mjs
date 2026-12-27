import * as XLSX from 'xlsx'
import { parseAdsWorkbook, parseKdpWorkbook } from '../../public/kdp-parser.js'
import { mergeAds, mergeSales } from './sales.mjs'
import { getAds, getJSON, getSales, saveAds, saveSales, setJSON } from './store.mjs'

/** Welche Dateien aus dem Drive-Ordner importiert werden. */
const KINDS = {
  // multi: alle KDP-Berichte der letzten Tage holen (ab Apps Script Version 7), weil es pro KDP-Konto einen eigenen Bericht gibt
  // (z. B. JuniorDoku DE in einem Konto, die US-Ausgaben in einem anderen). Sonst gewinnt nur die zuletzt abgelegte Datei.
  // Erst die Liste, dann jede Datei einzeln (alles auf einmal dauerte zu lange).
  sales: { prefix: 'KDP_Dashboard', stateKey: 'drive-import', label: 'KDP-Bericht', parse: parseKdpWorkbook, get: getSales, save: saveSales, merge: mergeSales, multi: true, multiScript: 7 },
  // Deutschland und alle weiteren Länder außer USA: „Sponsored_Products….xlsx“, „…_UK.csv“, „…_ES.csv“, „…_FR.csv“.
  // latestPerName: Die Berichte sind fortlaufend, deshalb zählt je Dateiname nur die neueste Datei.
  ads: { prefix: 'Sponsored_Products', stateKey: 'drive-import-ads', label: 'Werbebericht', parse: parseAdsWorkbook, get: getAds, save: saveAds, merge: mergeAds, multi: true, multiScript: 7, latestPerName: true },
  // Werbebericht aus der US-Werbekonsole (amazon.com): Datei in Drive mit „US_“ vor dem Namen ablegen.
  // optional: fehlt die Datei oder ist das Apps Script älter als Version 4, gilt das nicht als Fehler.
  // Erkannt werden „US_Sponsored_Products…“ und „Sponsored_Products…_US.csv/.xlsx“ (ab Apps Script Version 5).
  adsUs: { prefix: 'US_Sponsored_Products', stateKey: 'drive-import-ads-us', label: 'Werbebericht USA', parse: parseAdsWorkbook, get: getAds, save: saveAds, merge: mergeAds, optional: true, minScript: 5 },
}

/** Kurzform der Bereitstellungs-ID aus der Web-App-URL, z. B. „AKfycb…X4PoA“ – zum Abgleich mit „Bereitstellungen verwalten“. */
export function deploymentLabel(url) {
  const id = String(url).match(/\/macros\/s\/([^/]+)\//)?.[1]
  return id ? `${id.slice(0, 6)}…${id.slice(-5)}` : 'unbekannte URL'
}

export const driveConfigured = () => Boolean(process.env.DRIVE_SCRIPT_URL)

export async function getDriveState() {
  const [sales, ads, adsUs] = await Promise.all(Object.values(KINDS).map((k) => getJSON(k.stateKey, {})))
  return { sales, ads, adsUs }
}

/**
 * Liest XLSX oder CSV. CSV wird ohne automatische Typerkennung gelesen, weil SheetJS sonst
 * deutsche Datumsangaben wie „10.11.2026“ amerikanisch (als 11. Oktober) deutet.
 */
export function readSheets(buf, name = '') {
  const wb = /\.csv$/i.test(name)
    ? XLSX.read(Buffer.from(buf).toString('utf8').replace(/^\uFEFF/, ''), { type: 'string', raw: true })
    : XLSX.read(buf, { type: 'buffer', cellDates: true })
  return wb.SheetNames.map((name) => ({
    name,
    rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' }),
  }))
}

/** Liest eine XLSX-Datei (Buffer) und liefert die KDP-Verkaufszeilen. */
export const parseWorkbookBuffer = (buf) => parseKdpWorkbook(readSheets(buf))

/**
 * Holt über die Apps-Script-Web-App die neueste Datei einer Art (KDP-Bericht oder Werbebericht) und importiert sie.
 * Ist die Datei seit dem letzten Import unverändert, wird nichts heruntergeladen (außer bei force).
 */
export async function importFromDrive({ kind = 'sales', force = false, timeoutMs = 8000 } = {}) {
  if (!driveConfigured()) return { configured: false }
  const k = KINDS[kind]
  const state = await getJSON(k.stateKey, {})
  const url = new URL(process.env.DRIVE_SCRIPT_URL.trim())
  url.searchParams.set('token', (process.env.DRIVE_SCRIPT_TOKEN || '').trim())
  url.searchParams.set('prefix', k.prefix)
  const started = Date.now()
  if (k.multi) url.searchParams.set('list', '1')
  if (!force && state.modifiedTime) {
    url.searchParams.set('since', state.modifiedTime)
    url.searchParams.set('id', state.fileId || '')
  }
  const checkedAt = new Date().toISOString()
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
    const text = await res.text()
    let body
    try { body = JSON.parse(text) } catch {
      throw new Error(`Apps Script antwortet nicht mit JSON (HTTP ${res.status}) – ist die Web-App mit Zugriff „Jeder“ bereitgestellt?`)
    }
    // Scripts vor Version 3 kennen „prefix“ nicht, vor Version 4 kennen sie den US-Werbebericht nicht
    if (k.optional && ((body.prefix || 'KDP_Dashboard') !== k.prefix || (body.scriptVersion || 0) < k.minScript)) {
      const next = { ...state, checkedAt, error: null, notFound: true, needsScript: k.minScript }
      await setJSON(k.stateKey, next)
      return { configured: true, kind, notFound: true, ...next }
    }
    if (k.multi && body.list && Array.isArray(body.files)) {
      const fetchFile = async (fileId, ms) => {
        const u = new URL(url)
        for (const p of ['list', 'since', 'id']) u.searchParams.delete(p)
        u.searchParams.set('fileId', fileId)
        const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(Math.max(500, ms)) })
        try { return JSON.parse(await r.text()) } catch { throw new Error(`Apps Script antwortet nicht mit JSON (HTTP ${r.status})`) }
      }
      return await importList(k, kind, body, state, checkedAt, { fetchFile, deadline: started + timeoutMs, force })
    }
    if (body.notFound) {
      const next = { ...state, checkedAt, error: null, notFound: true, needsScript: null }
      await setJSON(k.stateKey, next)
      return { configured: true, kind, notFound: true, ...next }
    }
    if (body.error) {
      // Alte Script-Version (vor scriptVersion 2) liefert nur die knappe Meldung
      const hint = body.scriptVersion ? '' : ` – Hinweis: Die aufgerufene Bereitstellung (${deploymentLabel(url)}) liefert noch den alten Code. ` +
        'Im Apps Script unter „Bereitstellen → Bereitstellungen verwalten“ genau diese Bereitstellung bearbeiten und „Neue Version“ wählen – oder die URL in DRIVE_SCRIPT_URL auf die neue Bereitstellung ändern.'
      throw new Error(`Google Drive: ${body.error}${hint}`)
    }
    // Scripts vor Version 3 kennen „prefix“ nicht und liefern immer den KDP-Bericht
    if ((body.prefix || 'KDP_Dashboard') !== k.prefix) {
      throw new Error('Google Drive: Für Werbeberichte bitte den Apps-Script-Code aus dem Repo (Version 3) einfügen und eine neue Version bereitstellen.')
    }
    if (body.unchanged) {
      const next = { ...state, checkedAt, error: null, notFound: false }
      await setJSON(k.stateKey, next)
      return { configured: true, kind, unchanged: true, ...next }
    }
    const { rows, sheetsUsed, headers } = k.parse(readSheets(Buffer.from(body.data, 'base64'), body.name), { fileName: body.name })
    if (!rows.length) {
      const cols = (headers?.[0] || []).slice(0, 14).join(', ')
      throw new Error(`${body.name}: keine Daten erkannt${cols ? ` – unbekanntes Spaltenformat (${cols} …)` : ''}`)
    }
    const { rows: merged, added, replaced } = k.merge(await k.get(), rows)
    await k.save(merged)
    const next = {
      fileId: body.id, name: body.name, modifiedTime: body.modifiedTime,
      importedAt: checkedAt, checkedAt, rows: rows.length, added, replaced, sheetsUsed, error: null, notFound: false, needsScript: null,
      // Altes Apps Script liefert nur die neueste Datei → bei zwei KDP-Konten fehlt der Bericht, der früher abgelegt wurde
      ...(k.multi ? { needsMultiScript: k.multiScript } : {}),
    }
    await setJSON(k.stateKey, next)
    return { configured: true, kind, imported: true, ...next }
  } catch (err) {
    const msg = err?.name === 'TimeoutError' ? 'Google Drive: Zeitüberschreitung' : String(err?.message || err)
    await setJSON(k.stateKey, { ...state, checkedAt, error: msg })
    // Fehler nach dem Status, sonst überschreibt ein altes „error: null“ die Meldung
    return { configured: true, kind, ...state, error: msg }
  }
}

const fileKey = (f) => `${f.id}@${f.modifiedTime}`

/**
 * Mehrere Dateien (Apps Script ab Version 7): Liste kommt zuerst, dann wird jede neue bzw. geänderte Datei einzeln geholt,
 * älteste zuerst, damit bei gleichen Zeilen (Tag, ASIN, Marktplatz, Format) die neueste Datei gewinnt.
 * Reicht die Zeit nicht für alle, bleiben die übrigen als „pending“ für den nächsten Lauf.
 */
export async function importList(k, kind, body, state, checkedAt, { fetchFile, deadline, force = false, saveState = setJSON }) {
  let listed = [...body.files].sort((a, b) => String(a.modifiedTime).localeCompare(String(b.modifiedTime)))
  if (k.latestPerName) listed = listed.filter((f, i) => !listed.slice(i + 1).some((g) => g.name === f.name))
  if (!listed.length) {
    const next = { ...state, checkedAt, error: null, notFound: true, needsScript: null, needsMultiScript: null, pending: 0 }
    await saveState(k.stateKey, next)
    return { configured: true, kind, notFound: true, ...next }
  }
  const seen = new Set(force ? [] : state.seen || [])
  const todo = listed.filter((f) => !seen.has(fileKey(f)))
  let existing = null
  let added = 0
  let replaced = 0
  let rowsTotal = 0
  const sheetsUsed = new Set()
  const errors = []
  const importedFiles = []
  for (const f of todo) {
    const left = deadline - Date.now()
    if (left < 1500) break
    let file
    try {
      file = await fetchFile(f.id, left - 300)
    } catch (err) {
      errors.push(`${f.name}: ${err?.name === 'TimeoutError' ? 'Zeitüberschreitung' : String(err?.message || err)}`)
      break
    }
    if (file.error || !file.data) {
      errors.push(`${f.name}: ${file.error || 'keine Daten'}`)
      seen.add(fileKey(f))
      continue
    }
    const { rows, sheetsUsed: used, headers } = k.parse(readSheets(Buffer.from(file.data, 'base64'), f.name), { fileName: f.name })
    if (rows.length) {
      existing ??= await k.get()
      const r = k.merge(existing, rows)
      existing = r.rows
      added += r.added
      replaced += r.replaced
      rowsTotal += rows.length
      for (const x of used || []) sheetsUsed.add(x)
    } else if (!used?.length) {
      // Leere Berichte (Konto ohne Verkäufe) sind kein Fehler; nur unbekannte Formate melden
      const cols = (headers?.[0] || []).slice(0, 14).join(', ')
      errors.push(`${f.name}: keine Daten erkannt${cols ? ` – unbekanntes Spaltenformat (${cols} …)` : ''}`)
    }
    seen.add(fileKey(f))
    importedFiles.push(f.name)
  }
  if (existing) await k.save(existing)
  const listedKeys = new Set(listed.map(fileKey))
  const pending = listed.filter((f) => !seen.has(fileKey(f))).length
  const latest = listed.at(-1)
  const next = {
    ...state,
    fileId: latest.id, name: latest.name, modifiedTime: latest.modifiedTime, checkedAt, notFound: false,
    needsScript: null, needsMultiScript: null, pending,
    seen: [...seen].filter((x) => listedKeys.has(x)),
    files: listed.map(({ id, name, modifiedTime }) => ({ id, name, modifiedTime })),
    error: errors.length ? errors.join(' · ') : null,
    ...(importedFiles.length ? { importedAt: checkedAt, rows: rowsTotal, added, replaced, sheetsUsed: [...sheetsUsed], importedFiles } : {}),
  }
  await saveState(k.stateKey, next)
  if (!importedFiles.length && !errors.length) return { configured: true, kind, unchanged: true, ...next }
  const name = importedFiles.length > 1 ? `${importedFiles.length} Dateien` : importedFiles[0] || latest.name
  return { configured: true, kind, imported: importedFiles.length > 0, ...next, added, replaced, name }
}

/** KDP-Bericht und Werbeberichte aller Länder abholen. */
export async function importAllFromDrive(opts = {}) {
  if (!driveConfigured()) return { configured: false }
  const started = Date.now()
  const { timeoutMs = 8000 } = opts
  // Werbeberichte nacheinander, weil beide in dieselbe Liste „ads“ schreiben. USA zuerst: Reicht die Zeit danach nicht für alle
  // übrigen Länder, bleiben deren Dateien als „pending“ für den nächsten Lauf stehen.
  const [sales, ads] = await Promise.all([
    importFromDrive({ ...opts, kind: 'sales' }),
    importFromDrive({ ...opts, kind: 'adsUs' }).then(async (us) =>
      [await importFromDrive({ ...opts, kind: 'ads', timeoutMs: Math.max(2500, started + timeoutMs - Date.now()) }), us]),
  ])
  return { configured: true, sales, ads: ads[0], adsUs: ads[1] }
}
