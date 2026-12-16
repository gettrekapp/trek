// The stack and docker panels' port forwarding view: merging forwarder events into the per-port state
import test from 'node:test'
import assert from 'node:assert/strict'
import { disconnectedStates, isForwarding, mergePortStates, portRange } from '../src/renderer/src/portForwardStates.ts'
import { stackUrls } from '../src/shared/stacks.ts'

test('events replace the state of the ports they name; forwarding means any port forwards', () => {
  let s = mergePortStates({}, [{ port: 1, state: 'forwarding' }, { port: 2, state: 'busy', message: 'm' }])
  assert.equal(isForwarding(s), true)
  s = mergePortStates(s, [{ port: 1, state: 'refused', message: 'not running on the server' }])
  assert.equal(s[1].state, 'refused')
  assert.equal(s[2].state, 'busy')
  assert.equal(isForwarding(s), false)
  assert.equal(isForwarding({}), false)
})

test('a lost connection marks the forwarding ports disconnected and keeps the other messages', () => {
  const s = disconnectedStates({ 1: { port: 1, state: 'forwarding' }, 2: { port: 2, state: 'busy', message: 'port 2 is in use on this computer' } })
  assert.deepEqual(s[1], { port: 1, state: 'error', message: 'disconnected' })
  assert.equal(s[2].message, 'port 2 is in use on this computer')
  assert.equal(isForwarding(s), false)
})

test('the range reads lowest–highest, or one port', () => {
  assert.equal(portRange([41005, 41000, 41001]), '41000–41005')
  assert.equal(portRange([3000]), '3000')
  assert.equal(portRange([]), '')
})

test('stackUrls gives each link the port it needs', () => {
  const base = { available: true, slug: 'feat', port: 41000, containers: 3, upRunning: true, stopping: false, hasAdmin: false, created: true }
  assert.deepEqual(
    stackUrls({ ...base, hasAdmin: true }).map((u) => [u.label, u.port]),
    [['App', 41000], ['API', 41001], ['Admin', 41005]]
  )
  assert.deepEqual(stackUrls({ ...base, port: undefined }), [])
})
