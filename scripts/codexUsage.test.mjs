// scripts/codexUsage.test.mjs — Codex's rollouts as usage: tokens per turn with the turn's model, and the newest rate limits.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexLimit, codexUsageHook, createCodexScanner, parseCodexRollout, windowLabel } from '../plugins/codex/server/usage.ts'
import { codexServerPlugin } from '../plugins/codex/server/index.ts'
import { removeDir } from './testPlatform.mjs'

const NOW = Date.parse('2026-12-08T12:00:00.000Z')
const at = (min) => new Date(NOW - min * 60_000).toISOString()
const ctx = (min, model) => JSON.stringify({ timestamp: at(min), type: 'turn_context', payload: { model } })
const tokens = (min, last, total, rate_limits) =>
  JSON.stringify({ timestamp: at(min), type: 'event_msg', payload: { type: 'token_count', info: last ? { last_token_usage: last, total_token_usage: { total_tokens: total } } : null, ...(rate_limits ? { rate_limits } : {}) } })

test('windowLabel: 5-hour, Weekly, else hours or days', () => {
  assert.equal(windowLabel(300), '5-hour')
  assert.equal(windowLabel(10080), 'Weekly')
  assert.equal(windowLabel(120), '2-hour')
  assert.equal(windowLabel(2880), '2-day')
  assert.equal(windowLabel(45), '45-minute')
  assert.equal(windowLabel(undefined), 'Limit')
})

test('codexLimit: resets_at in seconds or ISO, or resets_in_seconds from the event', () => {
  const t = Date.parse(at(0))
  assert.deepEqual(codexLimit({ used_percent: 12.5, window_minutes: 300, resets_in_seconds: 600 }, t), { label: '5-hour', usedPercent: 12.5, resetsAt: new Date(t + 600_000).toISOString(), windowMs: 300 * 60_000 })
  assert.equal(codexLimit({ used_percent: 1, window_minutes: 10080, resets_at: t / 1000 + 60 }, t).resetsAt, new Date(t + 60_000).toISOString())
  assert.equal(codexLimit({ used_percent: 1, resets_at: '2026-12-09T00:00:00Z' }, t).resetsAt, '2026-12-09T00:00:00.000Z')
  assert.equal(codexLimit({ window_minutes: 300 }, t), null)
  assert.equal(codexLimit(null, t), null)
})

test('parseCodexRollout: each turn with its model; cached input as cache reads; a repeated total is not counted twice', () => {
  const text = [
    ctx(30, 'gpt-5-codex'),
    tokens(29, { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 }, 110),
    tokens(29, { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 }, 110), // the same event again
    tokens(28, null, 110, { primary: { used_percent: 20, window_minutes: 300, resets_in_seconds: 60 } }),
    ctx(20, 'gpt-5'),
    tokens(19, { input_tokens: 5, output_tokens: 5 }, 120, { primary: { used_percent: 25, window_minutes: 300, resets_in_seconds: 30 }, secondary: { used_percent: 3, window_minutes: 10080, resets_in_seconds: 9000 } }),
    'garbage'
  ].join('\n')
  const parsed = parseCodexRollout(text)
  assert.deepEqual(parsed.records.map((r) => [r.model, r.input, r.cacheRead, r.output]), [['gpt-5-codex', 60, 40, 10], ['gpt-5', 5, 0, 5]])
  assert.equal(parsed.limits.at, Date.parse(at(19)))
  assert.deepEqual(parsed.limits.limits.map((l) => [l.label, l.usedPercent]), [['5-hour', 25], ['Weekly', 3]])
})

test('scan: rollouts in the last week, the newest limits across files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-usage-'))
  try {
    mkdirSync(join(root, '2026', '12', '08'), { recursive: true })
    writeFileSync(join(root, '2026', '12', '08', 'rollout-a.jsonl'), [ctx(60, 'gpt-5'), tokens(59, { input_tokens: 1, output_tokens: 1 }, 2, { primary: { used_percent: 50, window_minutes: 300, resets_in_seconds: 36000 } })].join('\n'))
    writeFileSync(join(root, '2026', '12', '08', 'rollout-b.jsonl'), [ctx(10, 'gpt-5'), tokens(9, { input_tokens: 2, output_tokens: 2 }, 4, { primary: { used_percent: 55, window_minutes: 300, resets_in_seconds: 36000 } })].join('\n'))
    const scan = await createCodexScanner(() => root).scan(NOW)
    assert.equal(scan.records.length, 2)
    assert.equal(scan.limits[0].usedPercent, 55)
    assert.equal(scan.skippedFiles, 0)
  } finally {
    removeDir(root)
  }
})

test('the plugin offers usage on Codex', () => {
  const [codex] = codexServerPlugin.setup({ id: 'codex', log: { info() {}, warn() {} } }).agentProviders
  assert.equal(typeof codex.usage, 'function')
})

const withRoot = async (fn) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-usage-'))
  try {
    return await fn(root)
  } finally {
    removeDir(root)
  }
}
const rollout = (min, input = 1) => [ctx(min + 1, 'gpt-5'), tokens(min, { input_tokens: input, output_tokens: 1 }, input + 1)].join('\n')

test('scan: a missing root is empty and silent; a root that is not a folder keeps the cache and counts one skipped file', async () => {
  await withRoot(async (root) => {
    const missing = await createCodexScanner(() => join(root, 'nope')).scan(NOW)
    assert.deepEqual(missing, { records: [], limits: [], skippedFiles: 0 })
    writeFileSync(join(root, 'a.jsonl'), rollout(10))
    let dir = root
    const scanner = createCodexScanner(() => dir)
    assert.equal((await scanner.scan(NOW)).records.length, 1)
    writeFileSync(join(root, 'plain'), 'x')
    dir = join(root, 'plain')
    const bad = await scanner.scan(NOW)
    assert.equal(bad.records.length, 1)
    assert.equal(bad.skippedFiles, 1)
  })
})

test('scan: a file over the size cap is skipped, not read', async () => {
  await withRoot(async (root) => {
    writeFileSync(join(root, 'big.jsonl'), rollout(10, 5) + '\n' + 'x'.repeat(2000))
    writeFileSync(join(root, 'small.jsonl'), rollout(10))
    const scan = await createCodexScanner(() => root, { maxFileBytes: 1000 }).scan(NOW)
    assert.equal(scan.skippedFiles, 1)
    assert.deepEqual(scan.records.map((r) => r.input), [1])
  })
})

test('scan: an unreadable subfolder is one skipped file and the walk carries on', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await withRoot(async (root) => {
    mkdirSync(join(root, 'locked'))
    mkdirSync(join(root, 'open'))
    writeFileSync(join(root, 'open', 'a.jsonl'), rollout(10))
    chmodSync(join(root, 'locked'), 0)
    try {
      const scan = await createCodexScanner(() => root).scan(NOW)
      assert.equal(scan.records.length, 1)
      assert.equal(scan.skippedFiles, 1)
    } finally {
      chmodSync(join(root, 'locked'), 0o700)
    }
  })
})

test('scan: records older than a week are dropped from a live file; a changed file is re-parsed', async () => {
  await withRoot(async (root) => {
    const path = join(root, 'a.jsonl')
    writeFileSync(path, [rollout(8 * 24 * 60, 1), rollout(10, 2)].join('\n'))
    const scanner = createCodexScanner(() => root)
    assert.deepEqual((await scanner.scan(NOW)).records.map((r) => r.input), [2])
    writeFileSync(path, [rollout(8 * 24 * 60, 1), rollout(10, 2), rollout(5, 3)].join('\n'))
    utimesSync(path, new Date(NOW), new Date(NOW + 1000))
    assert.deepEqual((await scanner.scan(NOW)).records.map((r) => r.input), [2, 3])
    // a week later the first of those has aged out without the file changing
    assert.deepEqual((await scanner.scan(NOW + 7 * 24 * 3_600_000 - 7 * 60_000)).records.map((r) => r.input), [3])
  })
})

test('scan: concurrent calls share one run', async () => {
  await withRoot(async (root) => {
    writeFileSync(join(root, 'a.jsonl'), rollout(10))
    let reads = 0
    const scanner = createCodexScanner(() => { reads++; return root })
    const [a, b] = await Promise.all([scanner.scan(NOW), scanner.scan(NOW)])
    assert.equal(a, b)
    assert.equal(reads, 1)
  })
})

test('codexLimit: an unusable reset is left out, never thrown; a number above 1e11 is milliseconds', () => {
  const t = Date.parse(at(0))
  assert.equal('resetsAt' in codexLimit({ used_percent: 1, resets_at: 1e300 }, t), false)
  assert.equal('resetsAt' in codexLimit({ used_percent: 1, resets_in_seconds: 1e300 }, t), false)
  assert.equal(codexLimit({ used_percent: 1, resets_at: t + 60_000 }, t).resetsAt, new Date(t + 60_000).toISOString())
})

test('scan: stale limits are dropped (reset passed; no reset and window over; neither and older than 5 hours)', async () => {
  const run = async (rl, min) =>
    withRoot(async (root) => {
      writeFileSync(join(root, 'a.jsonl'), [ctx(min + 1, 'gpt-5'), tokens(min, { input_tokens: 1, output_tokens: 1 }, 2, { primary: rl })].join('\n'))
      return (await createCodexScanner(() => root).scan(NOW)).limits.length
    })
  assert.equal(await run({ used_percent: 5, window_minutes: 300, resets_in_seconds: 60 }, 10), 0) // reset was 9 minutes ago
  assert.equal(await run({ used_percent: 5, window_minutes: 300, resets_in_seconds: 3600 }, 10), 1)
  assert.equal(await run({ used_percent: 5, window_minutes: 60 }, 90), 0) // window ended
  assert.equal(await run({ used_percent: 5, window_minutes: 60 }, 30), 1)
  assert.equal(await run({ used_percent: 5 }, 6 * 60), 0)
  assert.equal(await run({ used_percent: 5 }, 60), 1)
})

test('scan: a file or folder that vanishes between listing and reading is silent', async () => {
  await withRoot(async (root) => {
    writeFileSync(join(root, 'a.jsonl'), rollout(10))
    const scan = await createCodexScanner(() => root).scan(NOW)
    assert.equal(scan.skippedFiles, 0)
  })
})

test('the hook words its note like Claude\'s', async () => {
  const hook = codexUsageHook({ scan: async () => ({ records: [], limits: [], skippedFiles: 2 }) }, () => NOW)
  assert.equal((await hook({})).note, '2 log locations could not be read')
})

test('scan: date folders older than a week are not walked; other names are', async () => {
  await withRoot(async (root) => {
    mkdirSync(join(root, '2020', '01', '01'), { recursive: true })
    writeFileSync(join(root, '2020', '01', '01', 'rollout-old.jsonl'), rollout(10, 9))
    mkdirSync(join(root, 'misc'), { recursive: true })
    writeFileSync(join(root, 'misc', 'rollout-x.jsonl'), rollout(10, 3))
    mkdirSync(join(root, '2026', '12', '07'), { recursive: true })
    writeFileSync(join(root, '2026', '12', '07', 'rollout-new.jsonl'), rollout(10, 4))
    mkdirSync(join(root, '2026', '11', '01'), { recursive: true })
    writeFileSync(join(root, '2026', '11', '01', 'rollout-mid.jsonl'), rollout(10, 5))
    const scan = await createCodexScanner(() => root).scan(NOW)
    assert.deepEqual(scan.records.map((r) => r.input).sort(), [3, 4])
  })
})

test('parseCodexRollout: all-zero usage is skipped; no total is kept; no turn_context is model unknown; a limits event with a bad timestamp is ignored', () => {
  const text = [
    tokens(5, { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 }, 1),
    tokens(4, { input_tokens: 3, output_tokens: 1 }, undefined),
    JSON.stringify({ timestamp: 'nope', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 9, window_minutes: 300 } } } })
  ].join('\n')
  const parsed = parseCodexRollout(text)
  assert.deepEqual(parsed.records.map((r) => [r.model, r.input, r.output]), [['unknown', 3, 1]])
  assert.equal(parsed.limits, undefined)
})
