// scripts/usageProjection.test.mjs — when a plan limit runs out at the current pace, and the approximate chart line.
import test from 'node:test'
import assert from 'node:assert/strict'
import { HOUR_MS, WEEK_MS, FIVE_HOURS_MS } from '../src/shared/plugins/usage.ts'
import { chartLine, projectLimit } from '../src/shared/usageProjection.ts'

const NOW = Date.parse('2026-12-08T12:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()
// A 5-hour window that started 2 h ago (resets in 3 h)
const five = (usedPercent) => ({ label: '5-hour', usedPercent, resetsAt: iso(NOW + 3 * HOUR_MS), windowMs: FIVE_HOURS_MS })

test('projectLimit: runs out before the reset at the window-average pace', () => {
  // 50% in 2 h → 25%/h → 100% in 2 more hours, 1 h before the reset
  assert.deepEqual(projectLimit(five(50), NOW), { kind: 'runsOut', at: NOW + 2 * HOUR_MS, beforeResetMs: HOUR_MS })
})

test('projectLimit: on pace when it would not run out before the reset', () => {
  // 20% in 2 h → 10%/h → 50% at the 5 h reset
  assert.deepEqual(projectLimit(five(20), NOW), { kind: 'onPace', percentAtReset: 50 })
})

test('projectLimit: reached, reset passed, too early, no window', () => {
  assert.deepEqual(projectLimit(five(100), NOW), { kind: 'reached', resetsAt: NOW + 3 * HOUR_MS })
  assert.deepEqual(projectLimit({ ...five(40), resetsAt: iso(NOW - 1) }, NOW), { kind: 'reset' })
  // window began 2 min ago
  assert.deepEqual(projectLimit({ label: '5-hour', usedPercent: 3, resetsAt: iso(NOW + FIVE_HOURS_MS - 2 * 60_000), windowMs: FIVE_HOURS_MS }, NOW), { kind: 'early' })
  assert.deepEqual(projectLimit(five(0), NOW), { kind: 'early' })
  assert.deepEqual(projectLimit({ label: 'x', usedPercent: 40 }, NOW), { kind: 'unknown' })
})

test('chartLine: the window curve shaped by the hourly tokens, ending at the used percent, then the projection', () => {
  const start = NOW - 2 * HOUR_MS
  const series = [
    { at: iso(start - HOUR_MS), tokens: 999 }, // before the window
    { at: iso(start), tokens: 300 },
    { at: iso(start + HOUR_MS), tokens: 100 }
  ]
  const line = chartLine(five(40), series, NOW)
  assert.equal(line.start, start)
  assert.equal(line.end, NOW + 3 * HOUR_MS)
  assert.deepEqual(line.actual, [
    { at: start, percent: 0 },
    { at: start + HOUR_MS, percent: 30 },
    { at: NOW, percent: 40 }
  ])
  // reaching 100% exactly at the reset is onPace, not runsOut (the check is at < end)
  assert.deepEqual(line.projection, [{ at: NOW, percent: 40 }, { at: NOW + 3 * HOUR_MS, percent: 100 }])
})

test('chartLine: no tokens in the window draws a straight line; a runs-out projection stops at 100%', () => {
  const line = chartLine(five(50), [], NOW)
  assert.deepEqual(line.actual, [{ at: NOW - 2 * HOUR_MS, percent: 0 }, { at: NOW, percent: 50 }])
  assert.deepEqual(line.projection, [{ at: NOW, percent: 50 }, { at: NOW + 2 * HOUR_MS, percent: 100 }])
  assert.equal(chartLine({ label: 'x', usedPercent: 5 }, [], NOW), null)
})

test('chartLine: a weekly window', () => {
  const weekly = { label: 'Weekly', usedPercent: 10, resetsAt: iso(NOW + 6 * 24 * HOUR_MS), windowMs: WEEK_MS }
  const line = chartLine(weekly, [], NOW)
  assert.equal(line.start, NOW - 24 * HOUR_MS)
  assert.deepEqual(line.actual, [{ at: NOW - 24 * HOUR_MS, percent: 0 }, { at: NOW, percent: 10 }])
  // 10% in 1 day → 70% at the 7-day reset
  assert.deepEqual(line.projection, [{ at: NOW, percent: 10 }, { at: NOW + 6 * 24 * HOUR_MS, percent: 70 }])
})

test('projectLimit: over 100 is reached; bad provider data is unknown', () => {
  assert.deepEqual(projectLimit(five(120), NOW), { kind: 'reached', resetsAt: NOW + 3 * HOUR_MS })
  assert.deepEqual(projectLimit(five(NaN), NOW), { kind: 'unknown' })
  assert.deepEqual(projectLimit({ ...five(40), windowMs: 0 }, NOW), { kind: 'unknown' })
  assert.deepEqual(projectLimit({ ...five(40), resetsAt: 'soon' }, NOW), { kind: 'unknown' })
  assert.equal(chartLine(five(NaN), [], NOW), null)
  assert.equal(chartLine({ ...five(40), windowMs: 0 }, [], NOW), null)
})

test('projectLimit: onPace never rounds up to 100', () => {
  // 19.99% in 2 h → 49.975% at the reset
  assert.deepEqual(projectLimit(five(19.99), NOW), { kind: 'onPace', percentAtReset: 49 })
})

test('chartLine: null when the window has not begun (clock skew)', () => {
  assert.equal(chartLine({ ...five(10), resetsAt: iso(NOW + 6 * HOUR_MS) }, [], NOW), null)
})
