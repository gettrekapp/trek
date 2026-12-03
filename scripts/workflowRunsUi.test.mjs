// scripts/workflowRunsUi.test.mjs — the Workflows page's Runs tab helpers (src/renderer/src/workflowRuns.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { byLabel, runDuration, runFollowKey, runsListKey, stepRows, subjectLabel, subjectWorktree, valueText } from '../src/renderer/src/workflowRuns.ts'

const summary = (over = {}) => ({ id: 'r1', workflowId: 'w', status: 'running', subject: null, by: 'user', startedAt: 1, updatedAt: 5, ...over })

test('runDuration: seconds, minutes, hours; a run still going counts to now', () => {
  assert.equal(runDuration({ startedAt: 0, endedAt: 4_900 }, 99), '4 s')
  assert.equal(runDuration({ startedAt: 0, endedAt: 125_000 }, 0), '2 min 5 s')
  assert.equal(runDuration({ startedAt: 0, endedAt: 120_000 }, 0), '2 min')
  assert.equal(runDuration({ startedAt: 0, endedAt: 3_780_000 }, 0), '1 h 3 min')
  assert.equal(runDuration({ startedAt: 0, endedAt: 7_200_000 }, 0), '2 h')
  assert.equal(runDuration({ startedAt: 1_000 }, 61_000), '1 min')
  assert.equal(runDuration({ startedAt: 5_000 }, 1_000), '0 s', 'a clock behind the server')
})

test('byLabel: who started the run, in the History page words', () => {
  assert.equal(byLabel(summary()), 'You')
  assert.equal(byLabel(summary({ by: 'mcp' })), 'MCP')
  assert.equal(byLabel(summary({ by: 'trek' })), 'Trek')
  assert.equal(byLabel({ trigger: { kind: 'manual', by: 'mcp' } }), 'MCP', 'a full run reads trigger.by')
})

test('runFollowKey: moves with the summary while the run is active, then once to ended', () => {
  const a = runFollowKey('r1', [summary()])
  assert.notEqual(runFollowKey('r1', [summary({ updatedAt: 6 })]), a, 'a step moved')
  assert.notEqual(runFollowKey('r1', [summary({ status: 'waiting' })]), a)
  assert.equal(runFollowKey('r1', [summary()]), a)
  assert.equal(runFollowKey('r1', []), 'ended')
  assert.equal(runFollowKey('r1', undefined), 'ended')
  assert.equal(runFollowKey('r1', [summary({ id: 'r2' })]), 'ended', "another run's summary")
})

test('runsListKey: a run starting, changing state or ending; not every step', () => {
  const s = (id, status, updatedAt = 1, workflowId = 'w') => summary({ id, workflowId, status, updatedAt })
  const base = runsListKey('w', s('r0', 'succeeded'), [s('r1', 'running')])
  assert.equal(runsListKey('w', s('r0', 'succeeded'), [s('r1', 'running', 9)]), base, 'a step')
  assert.notEqual(runsListKey('w', s('r0', 'succeeded'), [s('r1', 'waiting')]), base)
  assert.notEqual(runsListKey('w', s('r1', 'failed'), []), base, 'it ended')
  assert.equal(runsListKey('w', s('r0', 'succeeded'), [s('r1', 'running'), s('x', 'running', 1, 'other')]), base, "another workflow's run")
})

test('subjectWorktree and subjectLabel: the row whose server id is the subject', () => {
  const rows = [{ path: '/r', branch: 'main', isMain: true }, { path: '/r-feat', branch: 'feat', isMain: false }]
  const idOf = (p) => ({ '/r': 'wm', '/r-feat': 'w2' })[p]
  const subject = { repositoryId: 'r1', worktreeId: 'w2' }
  const found = subjectWorktree(subject, rows, idOf)
  assert.equal(found?.path, '/r-feat')
  assert.equal(subjectLabel(subject, found), 'feat')
  assert.equal(subjectWorktree(null, rows, idOf), undefined)
  assert.equal(subjectLabel(null, undefined), 'No worktree')
  assert.equal(subjectLabel({ repositoryId: 'r1', worktreeId: 'gone' }, undefined), 'A worktree no longer here')
})

test('stepRows: in the order they ran, labelled from the registry; values as text; output folded', () => {
  const run = {
    steps: [
      { nodeId: 'trigger', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1, endedAt: 1 },
      { nodeId: 'build', kind: 'action.shell', status: 'failed', inputs: { command: 'npm test' }, outputs: { exitCode: 1, stdout: 'a\nb', stderr: '' }, error: 'exit code 1', startedAt: 2, endedAt: 3 },
      { nodeId: 'agent', kind: 'action.startAgent', status: 'waiting', inputs: { prompt: 'Fix it', wait: true }, sessionId: 's9', startedAt: 4 }
    ]
  }
  const rows = stepRows(run)
  assert.deepEqual(rows.map((r) => [r.nodeId, r.label, r.status]), [['trigger', 'Run by hand', 'succeeded'], ['build', 'Run command', 'failed'], ['agent', 'Start agent', 'waiting']])
  assert.deepEqual(rows[0], { nodeId: 'trigger', label: 'Run by hand', status: 'succeeded', startedAt: 1, endedAt: 1, port: 'next', inputs: [], outputs: [] })
  assert.deepEqual(rows[1].outputs, [{ name: 'exitCode', text: '1', long: false }, { name: 'stdout', text: 'a\nb', long: true }, { name: 'stderr', text: '', long: true }])
  assert.equal(rows[1].error, 'exit code 1')
  assert.deepEqual(rows[2].inputs, [{ name: 'prompt', text: 'Fix it', long: false }, { name: 'wait', text: 'true', long: false }])
  assert.equal(rows[2].sessionId, 's9')
  assert.equal('endedAt' in rows[2], false)
})

test('valueText: empty, plain values, JSON for the rest', () => {
  assert.equal(valueText(null), 'empty')
  assert.equal(valueText(false), 'false')
  assert.equal(valueText(['a', 1]), '[\n  "a",\n  1\n]')
})
