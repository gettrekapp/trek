// The worker capability is listed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { welcomeCapabilities, STATIC_CAPABILITIES } from '../server/src/capabilities.ts'
import { CAPABILITY } from '../src/shared/protocolV2.ts'

test('workerTools is a static capability', () => {
  assert.equal(CAPABILITY.workerTools, 'workerTools')
  assert.ok(STATIC_CAPABILITIES.includes('workerTools'))
})

test('serverLabels is a static capability', () => {
  assert.equal(CAPABILITY.serverLabels, 'serverLabels')
  assert.ok(STATIC_CAPABILITIES.includes('serverLabels'))
})

test('worker is a static capability on every platform', () => {
  assert.equal(CAPABILITY.worker, 'worker')
  assert.ok(STATIC_CAPABILITIES.includes('worker'))
  assert.ok(welcomeCapabilities(false, false, false, [], 'win32').includes('worker'))
})
