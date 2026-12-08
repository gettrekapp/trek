// scripts/usageView.test.mjs — the Usage tab's numbers, levels, sentences and which agents get a card.
process.env.TZ = 'UTC'
import test from 'node:test'
import assert from 'node:assert/strict'
import { barLevel, formatDuration, formatTokens, formatWhen, modelRows, oldestChecked, projectionText, usageCards } from '../src/renderer/src/usageView.ts'

const NOW = Date.parse('2026-12-08T12:00:00.000Z')

test('formatTokens: compact', () => {
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(12_345), '12.3k')
  assert.equal(formatTokens(4_500_000), '4.5M')
  assert.equal(formatTokens(1_200_000_000), '1.2B')
  assert.equal(formatTokens(100_000), '100k')
})

test('formatDuration: minutes, hours and minutes, days and hours', () => {
  assert.equal(formatDuration(45 * 60_000), '45 min')
  assert.equal(formatDuration(30_000), '1 min')
  assert.equal(formatDuration(130 * 60_000), '2 h 10 min')
  assert.equal(formatDuration(120 * 60_000), '2 h')
  assert.equal(formatDuration((3 * 24 + 4) * 3_600_000), '3 d 4 h')
})

test('barLevel: amber from 75%, red from 90%', () => {
  assert.equal(barLevel(74.9), 'ok')
  assert.equal(barLevel(75), 'warn')
  assert.equal(barLevel(90), 'high')
})

test('formatWhen: the time today, the weekday within 6 days, else the date', () => {
  assert.equal(formatWhen(NOW + 2 * 3_600_000, NOW, 'en-US'), '2:00 PM')
  assert.equal(formatWhen(NOW + 26 * 3_600_000, NOW, 'en-US'), 'Wed 2:00 PM')
  assert.equal(formatWhen(NOW + 5 * 86_400_000 + 2 * 3_600_000, NOW, 'en-US'), 'Sun 2:00 PM')
  assert.equal(formatWhen(NOW + 6 * 86_400_000 + 2 * 3_600_000, NOW, 'en-US'), 'Dec 14, 2:00 PM')
  assert.equal(formatWhen(NOW + 7 * 86_400_000 + 2 * 3_600_000, NOW, 'en-US'), 'Dec 15, 2:00 PM')
  assert.equal(formatWhen(NOW - 26 * 3_600_000, NOW, 'en-US'), 'Dec 7, 10:00 AM')
})

test('projectionText: each projection as a sentence', () => {
  const when = (ms) => `@${ms - NOW}`
  assert.equal(projectionText({ kind: 'runsOut', at: NOW + 1000, beforeResetMs: 2 * 3_600_000 }, when), 'Runs out ≈ @1000 (2 h before reset)')
  assert.equal(projectionText({ kind: 'onPace', percentAtReset: 61.4 }, when), 'On pace: ≈ 61% at reset')
  assert.equal(projectionText({ kind: 'reached', resetsAt: NOW + 5 }, when), 'Limit reached · resets @5')
  assert.equal(projectionText({ kind: 'early' }, when), 'Not enough use yet to estimate')
  assert.equal(projectionText({ kind: 'reset' }, when), 'This window has reset')
  assert.equal(projectionText({ kind: 'unknown' }, when), '')
})

test('usageCards: an agent without usage data shows only while it is installed', () => {
  const entries = [
    { provider: 'claude', label: 'Claude', usage: { limits: [{ label: 'Weekly', usedPercent: 5 }], models: [], series: [] } },
    { provider: 'codex', label: 'Codex', error: 'x' },
    { provider: 'gemini', label: 'Gemini' },
    { provider: 'grok', label: 'Grok' },
    // a hook that found nothing (no limits, no models), on an agent that is not installed
    { provider: 'local', label: 'Local', usage: { limits: [], models: [], series: [], note: 'n' } },
    { provider: 'kimi', label: 'Kimi', usage: { limits: [], models: [], series: [] } }
  ]
  const agents = [
    { provider: 'claude', label: 'Claude', installed: false },
    { provider: 'codex', label: 'Codex', installed: false },
    { provider: 'gemini', label: 'Gemini', installed: true },
    { provider: 'grok', label: 'Grok', installed: false },
    { provider: 'local', label: 'Local', installed: false },
    { provider: 'kimi', label: 'Kimi', installed: true }
  ]
  assert.deepEqual(usageCards(entries, agents).map((e) => e.provider), ['claude', 'codex', 'gemini', 'local', 'kimi'])
  assert.deepEqual(usageCards(entries, undefined).map((e) => e.provider), ['claude', 'codex', 'gemini', 'grok', 'local', 'kimi'])
})

test('oldestChecked: the oldest checkedAt, null when none', () => {
  assert.equal(oldestChecked([]), null)
  assert.equal(oldestChecked([{}, { checkedAt: 'junk' }]), null)
  assert.equal(oldestChecked([{ checkedAt: '2026-12-08T12:00:00.000Z' }, {}, { checkedAt: '2026-12-08T11:00:00.000Z' }]), Date.parse('2026-12-08T11:00:00.000Z'))
})

test('modelRows: the window\'s rows sorted by its total (all four counts), empty ones hidden', () => {
  const z = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
  const models = [
    { model: 'small', fiveHour: { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }, week: { input: 100, output: 0, cacheWrite: 0, cacheRead: 0 } },
    { model: 'idle', fiveHour: z, week: { input: 5, output: 5, cacheWrite: 0, cacheRead: 0 } },
    { model: 'cached', fiveHour: { input: 0, output: 0, cacheWrite: 0, cacheRead: 50 }, week: z }
  ]
  assert.deepEqual(modelRows(models, 'fiveHour').map((m) => m.model), ['cached', 'small'])
  assert.deepEqual(modelRows(models, 'week').map((m) => m.model), ['small', 'idle'])
  assert.deepEqual(modelRows([models[1]], 'fiveHour'), [])
})
