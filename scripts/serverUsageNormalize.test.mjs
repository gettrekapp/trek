// scripts/serverUsageNormalize.test.mjs — agents.usage keeps only the clean shape of a plugin's answer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeUsage } from '../server/src/sessions/normalizeUsage.ts'

const counts = { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 }

test('normalizeUsage: a clean answer comes back as a fresh object without extra fields', () => {
  const input = {
    limits: [{ label: 'Weekly', usedPercent: 120, resetsAt: '2026-12-08T16:59:59.985414+00:00', windowMs: 1000, extra: 1 }],
    models: [{ model: 'm', fiveHour: { ...counts, x: 1 }, week: counts, extra: 1 }],
    series: [{ at: '2026-12-08T10:00:00Z', tokens: 5, extra: 1 }],
    note: 'x'.repeat(400),
    other: true
  }
  const out = normalizeUsage(input)
  assert.deepEqual(out, {
    limits: [{ label: 'Weekly', usedPercent: 120, resetsAt: '2026-12-08T16:59:59.985Z', windowMs: 1000 }],
    models: [{ model: 'm', fiveHour: counts, week: counts }],
    series: [{ at: '2026-12-08T10:00:00.000Z', tokens: 5 }],
    note: 'x'.repeat(300)
  })
  assert.notEqual(out.limits[0], input.limits[0])
})

test('normalizeUsage: wrong-typed entries are dropped or defaulted', () => {
  const out = normalizeUsage({
    limits: [null, 'x', { label: 1, usedPercent: 1 }, { label: 'a', usedPercent: NaN }, { label: 'b', usedPercent: 1n }, { label: 'c', usedPercent: 5, resetsAt: 'soon', windowMs: 0 }, { label: 'd', usedPercent: 5, resetsAt: 7, windowMs: -1 }],
    models: [{ fiveHour: counts, week: counts }, { model: 'm', fiveHour: { input: -1, output: Infinity, cacheWrite: '3' }, week: null }, 7],
    series: [{ at: 'nope', tokens: 1 }, { at: '2026-12-08T10:00:00Z', tokens: -1 }, { at: '2026-12-08T10:00:00Z', tokens: 2 }, { tokens: 3 }],
    note: ''
  })
  assert.deepEqual(out, {
    limits: [{ label: 'c', usedPercent: 5 }, { label: 'd', usedPercent: 5 }],
    models: [{ model: 'm', fiveHour: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, week: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 } }],
    series: [{ at: '2026-12-08T10:00:00.000Z', tokens: 2 }]
  })
})

test('normalizeUsage: not an object, or lists that are not arrays, is null; circular and BigInt values are survived', () => {
  for (const v of [null, undefined, 5, 'x', 10n, [], { limits: [], models: [] }, { limits: {}, models: [], series: [] }, { limits: [], models: 'x', series: [] }, { limits: [], models: [], series: null }]) assert.equal(normalizeUsage(v), null)
  const circular = { label: 'a', usedPercent: 1 }
  circular.self = circular
  const out = normalizeUsage({ limits: [circular], models: [], series: [], note: 5 })
  assert.deepEqual(out, { limits: [{ label: 'a', usedPercent: 1 }], models: [], series: [] })
  assert.doesNotThrow(() => JSON.stringify(out))
})
