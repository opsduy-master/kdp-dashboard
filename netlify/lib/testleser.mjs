// Testleser-Programm von familydoku.com (MailerLite): Anmeldungen und Rückmeldungen fürs Dashboard
// und E-Mail-Benachrichtigung bei neuen Einträgen (verschickt über das Apps Script, MailApp → Google-Konto des Script-Besitzers).
// Braucht in Netlify: MAILERLITE_TOKEN (derselbe wie bei familydoku.com). Für E-Mails zusätzlich DRIVE_SCRIPT_URL/-TOKEN und Apps Script ab Version 8.
import { getJSON, setJSON } from './store.mjs'

const ML = 'https://connect.mailerlite.com/api'
export const GROUPS = { zusage: '207473991353369944', rueckmeldung: '207473994906994334' }
export const BUECHER = { mini: 'MiniDoku', junior: 'JuniorDoku', teen: 'TeenDoku' }
export const PLAETZE = 25
const STATE_KEY = 'testleser-state'

export const testleserConfigured = () => Boolean((process.env.MAILERLITE_TOKEN || '').trim())

async function groupMembers(groupId, { fetchImpl = fetch, deadline = Date.now() + 8000 } = {}) {
  const token = process.env.MAILERLITE_TOKEN.trim()
  const out = []
  let cursor = ''
  for (let i = 0; i < 20; i++) {
    const url = `${ML}/groups/${groupId}/subscribers?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
    })
    if (!res.ok) throw new Error(`MailerLite antwortet mit ${res.status}`)
    const body = await res.json()
    out.push(...(body.data || []))
    cursor = body.meta?.next_cursor || ''
    if (!cursor) break
  }
  return out.filter((s) => !['unsubscribed', 'junk', 'bounced'].includes(s.status))
}

// MailerLite liefert Zeiten als "2026-12-21 18:00:00" (UTC) → ISO mit Z
const iso = (t) => (t && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(t) ? t.replace(' ', 'T') + 'Z' : t || null)

const person = (s) => {
  const f = s.fields || {}
  return {
    id: String(s.id), name: f.name || '', email: s.email, buch: f.tl_buch || '',
    datum: iso(s.subscribed_at || s.created_at),
    wer: f.tl_wer || '', wo: f.tl_wo || '', amazon50: f.tl_amazon50 || '', nachricht: f.tl_nachricht || '',
    sterne: f.tl_sterne || '', gefallen: f.tl_gefallen || '', verbessern: f.tl_verbessern || '', rezension: f.tl_rezension || '',
  }
}

// Liefert Zahlen je Buch und die Liste der Testleser (neueste zuerst)
export async function getTestleser(opts = {}) {
  if (!testleserConfigured()) return { configured: false }
  const [zusage, rueck] = await Promise.all([groupMembers(GROUPS.zusage, opts), groupMembers(GROUPS.rueckmeldung, opts)])
  const rueckMap = new Map(rueck.map((s) => [String(s.id), person(s)]))
  const leser = zusage.map((s) => {
    const p = person(s)
    const r = rueckMap.get(p.id)
    return { ...p, rueckmeldung: Boolean(r), ...(r ? { sterne: r.sterne, gefallen: r.gefallen, verbessern: r.verbessern, rezension: r.rezension } : {}) }
  }).sort((a, b) => String(b.datum).localeCompare(String(a.datum)))
  const books = Object.fromEntries(Object.keys(BUECHER).map((k) => [k, {
    name: BUECHER[k], plaetze: PLAETZE,
    vergeben: leser.filter((l) => l.buch === k).length,
    rueckmeldungen: leser.filter((l) => l.buch === k && l.rueckmeldung).length,
  }]))
  const state = await getJSON(STATE_KEY, {})
  return { configured: true, books, leser, notify: { lastSent: state.lastSent || null, lastError: state.lastError || null, checkedAt: state.checkedAt || null } }
}

const zeit = (iso) => (iso ? new Date(iso).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }) : '')

// Mailtext für neue Anmeldungen/Rückmeldungen (reiner Text)
export function notifyText(neu, neuRueck, books) {
  const zeilen = []
  for (const l of neu) {
    zeilen.push(`Neue Anmeldung: ${l.name || '(ohne Namen)'} <${l.email}> für ${BUECHER[l.buch] || l.buch} (${zeit(l.datum)})`)
    if (l.wer || l.wo) zeilen.push(`  Liest mit: ${l.wer || '–'} · Wo: ${l.wo || '–'}${l.amazon50 ? ` · 50+ Amazon-Rezensionen: ${l.amazon50}` : ''}`)
    if (l.nachricht) zeilen.push(`  Nachricht: ${l.nachricht}`)
  }
  for (const l of neuRueck) {
    zeilen.push(`Neue Rückmeldung: ${l.name || l.email} zu ${BUECHER[l.buch] || l.buch}${l.sterne ? ` · ${l.sterne} Sterne` : ''}`)
    if (l.gefallen) zeilen.push(`  Gefallen: ${l.gefallen}`)
    if (l.verbessern) zeilen.push(`  Verbessern: ${l.verbessern}`)
  }
  zeilen.push('', 'Plätze: ' + Object.values(books).map((b) => `${b.name} ${b.vergeben}/${b.plaetze}`).join(' · '))
  const teile = []
  if (neu.length) teile.push(neu.length === 1 ? `neuer Testleser (${BUECHER[neu[0].buch] || neu[0].buch})` : `${neu.length} neue Testleser`)
  if (neuRueck.length) teile.push(neuRueck.length === 1 ? 'neue Rückmeldung' : `${neuRueck.length} neue Rückmeldungen`)
  return { subject: `Family Doku: ${teile.join(' und ')}`, body: zeilen.join('\n') }
}

async function sendMail({ subject, body }, fetchImpl = fetch) {
  const url = new URL(process.env.DRIVE_SCRIPT_URL.trim())
  url.searchParams.set('token', (process.env.DRIVE_SCRIPT_TOKEN || '').trim())
  url.searchParams.set('notify', '1')
  url.searchParams.set('subject', subject.slice(0, 200))
  url.searchParams.set('body', body.slice(0, 1500))
  const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(9000) })
  const text = await res.text()
  let r
  try { r = JSON.parse(text) } catch {
    // Keine JSON-Antwort = Google-Fehlerseite, meist fehlt die Berechtigung zum E-Mail-Senden
    throw new Error(`Apps Script antwortet mit einer Fehlerseite (HTTP ${res.status}). Meist fehlt die Berechtigung zum E-Mail-Senden: im Script-Editor die Funktion „notify“ einmal ausführen und erlauben.`)
  }
  if (r.ok) return
  if (r.error) throw new Error(r.error)
  if ((r.scriptVersion || 0) < 8) throw new Error(`Die Web-App läuft noch mit Script-Version ${r.scriptVersion || '?'}: Bereitstellen → Bereitstellungen verwalten → Stift → Version „Neue Version“ → Bereitstellen.`)
  throw new Error('Apps Script hat die E-Mail nicht bestätigt.')
}

// Vom Scheduled-Job aufgerufen: neue Anmeldungen/Rückmeldungen seit dem letzten Lauf melden.
// Erster Lauf merkt sich nur den Stand (keine Mail für Altbestand).
export async function checkTestleser({ fetchImpl = fetch, deadline } = {}) {
  if (!testleserConfigured()) return { skipped: 'kein MAILERLITE_TOKEN' }
  const data = await getTestleser({ fetchImpl, deadline })
  const state = await getJSON(STATE_KEY, {})
  const now = new Date().toISOString()
  const ids = data.leser.map((l) => l.id)
  const rIds = data.leser.filter((l) => l.rueckmeldung).map((l) => l.id)
  if (!state.seen) {
    await setJSON(STATE_KEY, { seen: ids, seenRueck: rIds, checkedAt: now })
    return { initialized: true, count: ids.length }
  }
  const seen = new Set(state.seen), seenR = new Set(state.seenRueck || [])
  const neu = data.leser.filter((l) => !seen.has(l.id))
  const neuRueck = data.leser.filter((l) => l.rueckmeldung && !seenR.has(l.id))
  const next = { ...state, checkedAt: now }
  if (neu.length || neuRueck.length) {
    if (!process.env.DRIVE_SCRIPT_URL) {
      next.lastError = 'DRIVE_SCRIPT_URL fehlt, keine E-Mail möglich'
    } else {
      try {
        await sendMail(notifyText(neu, neuRueck, data.books), fetchImpl)
        next.lastSent = now
        next.lastError = null
      } catch (err) {
        // Stand nicht weiterschieben, damit es beim nächsten Lauf erneut versucht wird
        next.lastError = String(err?.message || err)
        await setJSON(STATE_KEY, next)
        return { error: next.lastError, neu: neu.length, neuRueck: neuRueck.length }
      }
    }
  }
  next.seen = ids
  next.seenRueck = rIds
  await setJSON(STATE_KEY, next)
  return { neu: neu.length, neuRueck: neuRueck.length }
}
