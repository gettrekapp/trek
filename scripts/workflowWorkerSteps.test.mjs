// scripts/workflowWorkerSteps.test.mjs — 2c-1: what a step on a worker shows; 2c-2b: every step runs on a worker
import test from 'node:test'
import assert from 'node:assert/strict'
import { stepServerText } from '../src/shared/workflows/workerSteps.ts'
import { STEP_RULES } from '../src/shared/workflows/stepDocs.ts'

test('stepServerText: nothing on home, the worker name, or the offline note', () => {
  assert.equal(stepServerText({}), '')
  assert.equal(stepServerText({ server: { id: 'w1', name: 'mac-mini' } }), 'on mac-mini')
  assert.equal(stepServerText({ server: { id: 'w1', name: 'mac-mini' }, offline: true }), 'mac-mini offline')
})

test("2c-2b: every step runs on a worker; the step docs say stacks and promote use the worker's machine and main checkout", () => {
  assert.doesNotMatch(STEP_RULES.workers, /fail on a worker worktree for now/)
  assert.match(STEP_RULES.workers, /Start stack and Stop stack run the stack on the worker/)
  assert.match(STEP_RULES.workers, /Promote and Return from primary use the worker's own main checkout/)
})
