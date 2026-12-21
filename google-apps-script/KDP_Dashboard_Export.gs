/**
 * Liefert dem KDP-Dashboard die neueste KDP_Dashboard-*.xlsx, Sponsored_Products*.xlsx bzw. US_Sponsored_Products*.xlsx
 * (Werbebericht amazon.com) aus dem Google-Drive-Ordner.
 *
 * Einrichtung (einmalig, siehe README):
 *  1. https://script.google.com → Neues Projekt → diesen Code einfügen.
 *  2. TOKEN unten durch ein langes, zufälliges Geheimnis ersetzen.
 *  3. Bereitstellen → Neue Bereitstellung → Typ „Web-App“, Ausführen als „Ich“, Zugriff „Jeder“.
 *  4. Web-App-URL und TOKEN in Netlify als DRIVE_SCRIPT_URL und DRIVE_SCRIPT_TOKEN eintragen.
 */
const FOLDER_ID = '1QqhLbM0RAVXXT2pcFqCNRViYkGVZEeRA'
// Erlaubte Dateiarten (Parameter „prefix“), die erste ist der Standard
const PREFIXES = ['KDP_Dashboard', 'Sponsored_Products', 'US_Sponsored_Products']
const TOKEN = 'HIER-EIN-LANGES-GEHEIMNIS-EINTRAGEN'
const SCRIPT_VERSION = 8
// Mehrere KDP-Berichte (z. B. zwei KDP-Konten): so viele Tage zurück und höchstens so viele Dateien
const MULTI_DAYS = 7
const MULTI_MAX = 12

function doGet(e) {
  const params = (e && e.parameter) || {}
  const expected = String(TOKEN || '').trim()
  const given = String(params.token || '').trim()
  if (!expected || expected.indexOf('HIER-') === 0) {
    return json({ error: 'TOKEN im Apps Script ist noch der Platzhalter. Token eintragen, speichern und unter „Bereitstellen → Bereitstellungen verwalten“ eine NEUE VERSION bereitstellen.', scriptVersion: SCRIPT_VERSION })
  }
  if (!given) {
    return json({ error: 'Netlify schickt keinen Token: DRIVE_SCRIPT_TOKEN in Netlify setzen und neu deployen.', scriptVersion: SCRIPT_VERSION })
  }
  if (given !== expected) {
    // Nur Längen und erstes Zeichen verraten, nie den Token selbst
    return json({
      error: `Token stimmt nicht überein (Netlify: ${given.length} Zeichen, beginnt mit „${given[0]}“ · Script: ${expected.length} Zeichen, beginnt mit „${expected[0]}“). ` +
        'Nach Änderungen im Script eine NEUE VERSION bereitstellen; nach Änderungen in Netlify neu deployen.',
      scriptVersion: SCRIPT_VERSION,
    })
  }

  // Ab Version 8: E-Mail-Benachrichtigung (z. B. neue Testleser). Geht immer nur an den Besitzer dieses Scripts.
  if (params.notify === '1') return json(notify(params))

  const prefix = PREFIXES.indexOf(params.prefix) >= 0 ? params.prefix : PREFIXES[0]
  // Ab Version 7: erst nur die Liste (schnell), dann jede Datei einzeln – so gibt es keine Zeitüberschreitung
  if (params.list === '1') return json(list(prefix))
  if (params.fileId) return json(one(prefix, params.fileId))
  if (params.multi === '1') return json(multi(prefix, params.seen))
  const files = DriveApp.getFolderById(FOLDER_ID).getFiles()
  let latest = null
  while (files.hasNext()) {
    const f = files.next()
    const name = f.getName()
    if (!matches(name, prefix) || f.isTrashed()) continue
    if (!latest || f.getLastUpdated() > latest.getLastUpdated()) latest = f
  }
  if (!latest) return json({ notFound: true, prefix, scriptVersion: SCRIPT_VERSION, error: `Keine ${prefix}*.xlsx im Ordner gefunden` })

  const meta = { id: latest.getId(), name: latest.getName(), modifiedTime: latest.getLastUpdated().toISOString(), prefix, scriptVersion: SCRIPT_VERSION }
  // Unverändert seit dem letzten Import → nur Metadaten zurückgeben
  if (params.since && params.since === meta.modifiedTime && params.id === meta.id) {
    return json(Object.assign({ unchanged: true }, meta))
  }
  return json(Object.assign({ data: Utilities.base64Encode(latest.getBlob().getBytes()) }, meta))
}

/** Ab Version 7: nur Metadaten aller passenden Dateien der letzten MULTI_DAYS Tage (neueste zuerst). */
function list(prefix) {
  const cutoff = new Date(Date.now() - MULTI_DAYS * 86400000)
  const out = []
  const files = DriveApp.getFolderById(FOLDER_ID).getFiles()
  while (files.hasNext()) {
    const f = files.next()
    const name = f.getName()
    if (!matches(name, prefix) || f.isTrashed()) continue
    const t = f.getLastUpdated()
    if (t < cutoff) continue
    out.push({ id: f.getId(), name: name, modifiedTime: t.toISOString() })
  }
  out.sort(function (a, b) { return a.modifiedTime < b.modifiedTime ? 1 : -1 })
  return { list: true, files: out.slice(0, 20), prefix, scriptVersion: SCRIPT_VERSION }
}

/** Ab Version 7: genau eine Datei – nur aus dem Berichte-Ordner und nur mit passendem Namen. */
function one(prefix, fileId) {
  let f
  try { f = DriveApp.getFileById(fileId) } catch (err) { return { error: 'Datei nicht gefunden', prefix, scriptVersion: SCRIPT_VERSION } }
  let inFolder = false
  const parents = f.getParents()
  while (parents.hasNext()) if (parents.next().getId() === FOLDER_ID) inFolder = true
  if (!inFolder || !matches(f.getName(), prefix) || f.isTrashed()) return { error: 'Datei nicht im Berichte-Ordner', prefix, scriptVersion: SCRIPT_VERSION }
  return { id: f.getId(), name: f.getName(), modifiedTime: f.getLastUpdated().toISOString(), prefix, scriptVersion: SCRIPT_VERSION, data: Utilities.base64Encode(f.getBlob().getBytes()) }
}

/**
 * Ab Version 6: alle passenden Dateien der letzten MULTI_DAYS Tage (neueste zuerst), z. B. je ein KDP-Bericht pro KDP-Konto.
 * „seen“ = kommagetrennte Liste „id@modifiedTime“ schon importierter Dateien → für diese nur Metadaten.
 */
function multi(prefix, seenParam) {
  const seen = String(seenParam || '').split(',').filter(Boolean)
  const cutoff = new Date(Date.now() - MULTI_DAYS * 86400000)
  const found = []
  const files = DriveApp.getFolderById(FOLDER_ID).getFiles()
  while (files.hasNext()) {
    const f = files.next()
    if (!matches(f.getName(), prefix) || f.isTrashed() || f.getLastUpdated() < cutoff) continue
    found.push(f)
  }
  found.sort(function (a, b) { return b.getLastUpdated() - a.getLastUpdated() })
  const out = found.slice(0, MULTI_MAX).map(function (f) {
    const meta = { id: f.getId(), name: f.getName(), modifiedTime: f.getLastUpdated().toISOString() }
    if (seen.indexOf(meta.id + '@' + meta.modifiedTime) >= 0) return Object.assign({ unchanged: true }, meta)
    return Object.assign({ data: Utilities.base64Encode(f.getBlob().getBytes()) }, meta)
  })
  if (!out.length) return { notFound: true, multi: true, prefix, scriptVersion: SCRIPT_VERSION, error: `Keine ${prefix}*.xlsx der letzten ${MULTI_DAYS} Tage im Ordner gefunden` }
  return { multi: true, files: out, prefix, scriptVersion: SCRIPT_VERSION }
}

// US-Werbeberichte: „US_Sponsored_Products…“ oder „Sponsored_Products…_US.csv/.xlsx“
function isUs(name) {
  return /^US_/i.test(name) || /_US\.(xlsx|csv)$/i.test(name)
}

function matches(name, prefix) {
  if (!/\.(xlsx|csv)$/i.test(name)) return false
  if (prefix === 'US_Sponsored_Products') return isUs(name) && name.replace(/^US_/i, '').indexOf('Sponsored_Products') === 0
  if (prefix === 'Sponsored_Products') return name.indexOf(prefix) === 0 && !isUs(name)
  return name.indexOf(prefix) === 0
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON)
}

function notify(params) {
  params = params || {}
  const to = Session.getEffectiveUser().getEmail()
  const subject = String(params.subject || 'KDP-Dashboard').slice(0, 200)
  const body = String(params.body || '').slice(0, 5000)
  MailApp.sendEmail({ to: to, subject: subject, body: body, name: 'KDP-Dashboard' })
  return { ok: true, scriptVersion: SCRIPT_VERSION }
}

/** Im Editor ausführen: erteilt die Mail-Berechtigung und schickt eine Test-Mail an dich. */
function testMail() {
  return notify({ subject: 'KDP-Dashboard: Test-Mail', body: 'Wenn du das liest, kann das Dashboard dir E-Mails schicken.' })
}
