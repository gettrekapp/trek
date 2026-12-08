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
