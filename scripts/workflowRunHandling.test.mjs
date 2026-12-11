// scripts/workflowRunHandling.test.mjs — run handling (pause, step actions, run from here): shared helpers, values, history
import test from 'node:test'
import assert from 'node:assert/strict'
import { waitsOnOthers, shownRunStatus } from '../src/shared/workflows/runs.ts'

test('a paused run shows as waiting (it waits on a person)', () => {
  assert.equal(waitsOnOthers({ kind: 'paused' }), true)
  assert.equal(shownRunStatus({ status: 'waiting', wait: { kind: 'paused' } }), 'waiting')
  assert.equal(shownRunStatus({ status: 'waiting', wait: { kind: 'time', at: 1 } }), 'running')
})
