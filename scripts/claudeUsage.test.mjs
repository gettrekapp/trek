// scripts/claudeUsage.test.mjs — the claude plugin's usage hooks: Claude's models with plan limits, Local's without.
import test from 'node:test'
import assert from 'node:assert/strict'
import { claudeUsageHooks } from '../plugins/claude/server/usage.ts'
import { claudeServerPlugin } from '../plugins/claude/server/index.ts'

const NOW = Date.parse('2026-12-08T12:00:00.000Z')
const r = (model, input) => ({ key: model + input, at: NOW - 60_000, model, input, output: 0, cacheWrite: 0, cacheRead: 0 })
const scanner = (records, skippedFiles = 0) => ({ scan: async () => ({ records, skippedFiles }) })
const weekly = { label: 'Weekly', usedPercent: 40, resetsAt: new Date(NOW + 3_600_000).toISOString(), windowMs: 7 * 24 * 3_600_000 }

test('claude: claude-* models and the plan limits; local: the other models, no limits', async () => {
  const hooks = claudeUsageHooks({ scanner: scanner([r('claude-opus-5-5', 5), r('qwen3', 7)]), limits: async () => ({ limits: [weekly] }), now: () => NOW })
  const claude = await hooks.claude({ server: {}, project: {} })
  assert.deepEqual(claude.limits, [weekly])
  assert.deepEqual(claude.models.map((m) => m.model), ['claude-opus-5-5'])
  assert.equal(claude.note, undefined)
  assert.equal(claude.series.length, 169)
  const local = await hooks.local({ server: {}, project: {} })
  assert.deepEqual(local.limits, [])
  assert.deepEqual(local.models.map((m) => m.model), ['qwen3'])
})

test('notes: the limits note and unreadable files, joined', async () => {
  const hooks = claudeUsageHooks({ scanner: scanner([], 2), limits: async () => ({ limits: [], note: 'Open Claude Code to refresh its sign-in' }), now: () => NOW })
  assert.equal((await hooks.claude({ server: {}, project: {} })).note, 'Open Claude Code to refresh its sign-in · 2 log locations could not be read')
  assert.equal((await hooks.local({ server: {}, project: {} })).note, '2 log locations could not be read')
})

test('the plugin offers usage on Claude and Local', () => {
  const agents = claudeServerPlugin.setup({ id: 'claude', log: { info() {}, warn() {} } }).agentProviders
  assert.deepEqual(agents.map((a) => [a.id, typeof a.usage]), [['claude', 'function'], ['local', 'function']])
})

test('claude models behind a provider prefix are Claude\'s', async () => {
  const hooks = claudeUsageHooks({ scanner: scanner([r('us.anthropic.claude-opus-5-5', 1), r('anthropic/claude-haiku-5-5', 2), r('my-claude-fork', 3)]), limits: async () => ({ limits: [] }), now: () => NOW })
  assert.deepEqual((await hooks.claude({ server: {}, project: {} })).models.map((m) => m.model).sort(), ['anthropic/claude-haiku-5-5', 'us.anthropic.claude-opus-5-5'])
  assert.deepEqual((await hooks.local({ server: {}, project: {} })).models.map((m) => m.model), ['my-claude-fork'])
})
