// scripts/agentUsage.test.mjs — the usage page's shared aggregation: window starts, per-model counts, hourly series.
import test from 'node:test'
import assert from 'node:assert/strict'
import { FIVE_HOURS_MS, HOUR_MS, WEEK_MS, summarizeUsage, windowStart } from '../src/shared/plugins/usage.ts'

const NOW = Date.parse('2026-12-08T12:30:00.000Z')
const rec = (msAgo, model, input, output = 0, cacheWrite = 0, cacheRead = 0) => ({ at: NOW - msAgo, model, input, output, cacheWrite, cacheRead })

test('windowStart: the provider window when a limit of that length resets later, else now − length', () => {
  const resetsAt = new Date(NOW + 2 * HOUR_MS).toISOString()
  assert.equal(windowStart([{ label: '5-hour', usedPercent: 10, resetsAt, windowMs: FIVE_HOURS_MS }], FIVE_HOURS_MS, NOW), NOW - 3 * HOUR_MS)
  assert.equal(windowStart([], FIVE_HOURS_MS, NOW), NOW - FIVE_HOURS_MS)
  // a reset already past is ignored
  const past = new Date(NOW - 1000).toISOString()
  assert.equal(windowStart([{ label: 'Weekly', usedPercent: 1, resetsAt: past, windowMs: WEEK_MS }], WEEK_MS, NOW), NOW - WEEK_MS)
})

test('summarizeUsage: per model per window, most tokens this week first, models with none this week left out', () => {
  const records = [
    rec(1 * HOUR_MS, 'claude-opus-5-5', 100, 50, 10, 1000),
    rec(6 * HOUR_MS, 'claude-opus-5-5', 1, 1, 1, 1), // in the week, not in the 5 hours
    rec(2 * HOUR_MS, 'claude-haiku-5-5', 10, 5),
    rec(8 * 24 * HOUR_MS, 'claude-old', 999), // older than the week
    rec(-HOUR_MS, 'claude-future', 999) // after now
  ]
  const { models } = summarizeUsage(records, [], NOW)
  assert.deepEqual(models, [
    { model: 'claude-opus-5-5', fiveHour: { input: 100, output: 50, cacheWrite: 10, cacheRead: 1000 }, week: { input: 101, output: 51, cacheWrite: 11, cacheRead: 1001 } },
    { model: 'claude-haiku-5-5', fiveHour: { input: 10, output: 5, cacheWrite: 0, cacheRead: 0 }, week: { input: 10, output: 5, cacheWrite: 0, cacheRead: 0 } }
  ])
})

test('summarizeUsage: hourly series over the week, oldest first, cache reads not counted', () => {
  const { series } = summarizeUsage([rec(0, 'm', 10, 5, 2, 100), rec(30 * 60_000, 'm', 1)], [], NOW)
  assert.equal(series.length, 169)
  assert.equal(series[0].at, '2026-12-01T12:00:00.000Z')
  assert.deepEqual(series.at(-1), { at: '2026-12-08T12:00:00.000Z', tokens: 18 })
  assert.deepEqual(series.at(-2), { at: '2026-12-08T11:00:00.000Z', tokens: 0 })
  // 12:00 holds 12:30 (17) and 12:00 (1)
  assert.equal(series.reduce((n, b) => n + b.tokens, 0), 18)
})

test('summarizeUsage: a provider 5-hour window that started 3 h ago leaves a record 4 h ago in the week only', () => {
  const limits = [{ label: '5-hour', usedPercent: 10, resetsAt: new Date(NOW + 2 * HOUR_MS).toISOString(), windowMs: FIVE_HOURS_MS }]
  const { models } = summarizeUsage([rec(4 * HOUR_MS, 'm', 7), rec(1 * HOUR_MS, 'm', 3)], limits, NOW)
  assert.equal(models[0].fiveHour.input, 3)
  assert.equal(models[0].week.input, 10)
})

test('summarizeUsage: records with NaN counts or time are skipped, the model keeps its valid ones', () => {
  const { models, series } = summarizeUsage([rec(HOUR_MS, 'm', NaN), { ...rec(HOUR_MS, 'm', 5), at: NaN }, rec(HOUR_MS, 'm', -1), rec(HOUR_MS, 'm', 4)], [], NOW)
  assert.equal(models.length, 1)
  assert.equal(models[0].week.input, 4)
  assert.equal(series.reduce((n, b) => n + b.tokens, 0), 4)
})

test('windowStart: an unparseable resetsAt falls back to the rolling window', () => {
  assert.equal(windowStart([{ label: 'x', usedPercent: 1, resetsAt: 'soon', windowMs: FIVE_HOURS_MS }], FIVE_HOURS_MS, NOW), NOW - FIVE_HOURS_MS)
})
