// scripts/workflowWorkerSteps.test.mjs — 2c-1: what a step on a worker shows, and which steps refuse worker worktrees
import test from 'node:test'
import assert from 'node:assert/strict'
import { stepServerText, workerRefusal } from '../src/shared/workflows/workerSteps.ts'

test('stepServerText: nothing on home, the worker name, or the offline note', () => {
  assert.equal(stepServerText({}), '')
  assert.equal(stepServerText({ server: { id: 'w1', name: 'mac-mini' } }), 'on mac-mini')
  assert.equal(stepServerText({ server: { id: 'w1', name: 'mac-mini' }, offline: true }), 'mac-mini offline')
})

test('a 2c-2 step\'s refusal names it by its registry label', () => {
  assert.equal(workerRefusal('action.startStack', 'mac-mini'), "Start stack isn't available on worker servers yet (mac-mini)")
  assert.equal(workerRefusal('action.promote', 'mac-mini'), "Promote isn't available on worker servers yet (mac-mini)")
})
