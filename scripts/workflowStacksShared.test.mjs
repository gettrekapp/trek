// scripts/workflowStacksShared.test.mjs — stack slots: the shared words and checks (src/shared/stacks.ts)
import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_STACK_LIMIT, stackSlotFree, stackUsageText } from '../src/shared/stacks.ts'
import { CAPABILITY } from '../src/shared/protocolV2.ts'
import { welcomeCapabilities } from '../server/src/capabilities.ts'

test('a slot is free under the limit, always without one', () => {
  assert.equal(stackSlotFree({ running: 2, max: 3 }), true)
  assert.equal(stackSlotFree({ running: 3, max: 3 }), false)
  assert.equal(stackSlotFree({ running: 9, max: null }), true)
  assert.equal(MAX_STACK_LIMIT, 50)
})

test('usage in words', () => {
  assert.equal(stackUsageText({ running: 3, max: 3 }), '3 of 3 running')
  assert.equal(stackUsageText({ running: 1, max: null }), '1 running')
})

test('stackLimit is listed, but not on Windows', () => {
  assert.ok(welcomeCapabilities(false, false, false, [], 'darwin').includes(CAPABILITY.stackLimit))
  assert.ok(!welcomeCapabilities(false, false, false, [], 'win32').includes(CAPABILITY.stackLimit))
})

import { applySettingsPatch } from '../server/src/projects/settings.ts'

test('maxRunningStacks is a whole number from 1 to 50; null clears it', () => {
  assert.equal(applySettingsPatch({}, { maxRunningStacks: 3 }).maxRunningStacks, 3)
  assert.equal(applySettingsPatch({ maxRunningStacks: 3 }, { maxRunningStacks: null }).maxRunningStacks, undefined)
  for (const bad of [0, 51, 2.5, '3', true]) {
    assert.throws(() => applySettingsPatch({}, { maxRunningStacks: bad }), /maxRunningStacks must be a whole number from 1 to 50/)
  }
})

import { NODE_DEFS } from '../src/shared/workflows/registry.ts'
import { STEP_DOCS } from '../src/shared/workflows/stepDocs.ts'

test('Start stack and Stop stack: worktree steps with side effects; Start stack waits', () => {
  const start = NODE_DEFS['action.startStack']
  assert.equal(start.label, 'Start stack')
  assert.equal(start.needsWorktree, true)
  assert.equal(start.sideEffects, true)
  assert.equal(start.waits({}), true)
  assert.deepEqual(Object.keys(start.outputs({})), ['slug', 'port', 'appUrl', 'apiUrl', 'state', 'started'])
  assert.deepEqual(start.check({ timeoutMinutes: 0 }).map((p) => p.field), ['timeoutMinutes'])
  assert.deepEqual(start.check({ runningTimeoutMinutes: 999 }).map((p) => p.field), ['runningTimeoutMinutes'])
  assert.deepEqual(start.check({ starter: 'yes' }).map((p) => p.field), ['starter'])
  assert.deepEqual(start.check({}), [])
  const stop = NODE_DEFS['action.stopStack']
  assert.equal(stop.label, 'Stop stack')
  assert.equal(stop.needsWorktree, true)
  assert.deepEqual(Object.keys(stop.outputs({})), ['wasRunning'])
  assert.ok(STEP_DOCS['action.startStack'].summary.includes('slot'))
})
