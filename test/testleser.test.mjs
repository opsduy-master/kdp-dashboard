import test from 'node:test'
import assert from 'node:assert/strict'
import { notifyText } from '../netlify/lib/testleser.mjs'

test('Mail für neue Anmeldung und Rückmeldung', () => {
  const books = { mini: { name: 'MiniDoku', vergeben: 1, plaetze: 25 }, junior: { name: 'JuniorDoku', vergeben: 2, plaetze: 25 } }
  const neu = [{ name: 'Anna', email: 'a@example.com', buch: 'junior', datum: '2026-12-21T18:00:00Z', wer: 'Sohn, 9', wo: 'Instagram', nachricht: 'Freue mich' }]
  const rueck = [{ name: 'Ben', email: 'b@example.com', buch: 'mini', sterne: '5', gefallen: 'Bilder' }]
  const { subject, body } = notifyText(neu, rueck, books)
  assert.equal(subject, 'Family Doku: neuer Testleser (JuniorDoku) und neue Rückmeldung')
  assert.match(body, /Neue Anmeldung: Anna <a@example.com> für JuniorDoku \(21\.12\.2026, 19:00:00\)/)
  assert.match(body, /Liest mit: Sohn, 9 · Wo: Instagram/)
  assert.match(body, /Neue Rückmeldung: Ben zu MiniDoku · 5 Sterne/)
  assert.match(body, /Plätze: MiniDoku 1\/25 · JuniorDoku 2\/25/)
})

test('Betreff bei mehreren Anmeldungen', () => {
  const { subject } = notifyText([{ email: 'x@y', buch: 'teen' }, { email: 'z@y', buch: 'mini' }], [], {})
  assert.equal(subject, 'Family Doku: 2 neue Testleser')
})
