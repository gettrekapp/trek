// The sim plugin's ios-simulator label.
import test from 'node:test'
import assert from 'node:assert/strict'
import { simLabels } from '../plugins/sim/server/labels.ts'

const runtimes = (list) => JSON.stringify({ runtimes: list })

test('ios-simulator when trek-sim exists and an available iOS runtime is listed', async () => {
  const run = async () => runtimes([{ platform: 'iOS', isAvailable: true, version: '27.2' }])
  assert.deepEqual(await simLabels({ problem: undefined, helperExists: () => true, run }), ['ios-simulator'])
})

test('nothing on an Intel Mac, without trek-sim, without an available iOS runtime, or when simctl fails', async () => {
  const ok = async () => runtimes([{ platform: 'iOS', isAvailable: true }])
  assert.deepEqual(await simLabels({ problem: 'Intel', helperExists: () => true, run: ok }), [])
  assert.deepEqual(await simLabels({ problem: undefined, helperExists: () => false, run: ok }), [])
  assert.deepEqual(await simLabels({ problem: undefined, helperExists: () => true, run: async () => runtimes([{ platform: 'iOS', isAvailable: false }, { platform: 'watchOS', isAvailable: true }]) }), [])
  assert.deepEqual(await simLabels({ problem: undefined, helperExists: () => true, run: async () => { throw new Error('no xcrun') } }), [])
  assert.deepEqual(await simLabels({ problem: undefined, helperExists: () => true, run: async () => 'not json' }), [])
})
