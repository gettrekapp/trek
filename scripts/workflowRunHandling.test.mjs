// scripts/workflowRunHandling.test.mjs — run handling (pause, step actions, run from here): shared helpers, values, history
import test from 'node:test'
import assert from 'node:assert/strict'
import { waitsOnOthers, shownRunStatus } from '../src/shared/workflows/runs.ts'

test('a paused run shows as waiting (it waits on a person)', () => {
  assert.equal(waitsOnOthers({ kind: 'paused' }), true)
  assert.equal(shownRunStatus({ status: 'waiting', wait: { kind: 'paused' } }), 'waiting')
  assert.equal(shownRunStatus({ status: 'waiting', wait: { kind: 'time', at: 1 } }), 'running')
})

import { runValues } from '../server/src/workflows/values.ts'

test('runValues: set-aside records are left out of steps and passes', () => {
  const project = { id: 'p1', repositories: [], settings: {}, globalSessions: [] }
  const rec = (nodeId, outputs, extra = {}) => ({ nodeId, kind: 'action.shell', status: 'succeeded', port: 'next', outputs, startedAt: 1, endedAt: 2, ...extra })
  const run = {
    subject: null, inputs: {}, trigger: { kind: 'manual', by: 'user' },
    steps: [rec('a', { n: 1 }), rec('b', { n: 2 }, { setAside: true }), rec('a', { n: 3 }, { setAside: true, status: 'cancelled' })]
  }
  const v = runValues(project, run)
  assert.deepEqual(v.steps.a, { error: null, n: 1, passes: 1 })
  assert.equal(v.steps.b, undefined)
})
