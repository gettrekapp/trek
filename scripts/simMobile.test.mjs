// scripts/simMobile.test.mjs — iOS Simulator S5 (phone and tablet viewing): the WebView page ⇄ app messages, the
// page's bridged SimApi and header view, and the app's Simulator row and request mapping.
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAppMessage, parsePageMessage, SIM_METHODS } from '../apps/mobile/src/sim/bridge.ts'

test('app → page messages are checked; anything else is null', () => {
  const start = { type: 'start', url: 'ws://100.64.0.2:4000', token: 't', projectId: 'p', worktreeId: 'w', clientVersion: '0.1.0' }
  assert.deepEqual(parseAppMessage(start), start)
  assert.equal(parseAppMessage({ ...start, url: 5 }), null)
  assert.deepEqual(parseAppMessage({ type: 'reply', id: 3, ok: true, result: { a: 1 } }), { type: 'reply', id: 3, ok: true, result: { a: 1 } })
  assert.deepEqual(parseAppMessage({ type: 'reply', id: 3, ok: false, error: { message: 'no', code: 'TOOL_ERROR', reason: 'off' } }),
    { type: 'reply', id: 3, ok: false, error: { message: 'no', code: 'TOOL_ERROR', reason: 'off' } })
  assert.equal(parseAppMessage({ type: 'reply', id: 'x', ok: true }), null)
  assert.deepEqual(parseAppMessage({ type: 'device', event: { udid: 'U', state: 'booted' } }), { type: 'device', event: { udid: 'U', state: 'booted' } })
  assert.equal(parseAppMessage({ type: 'device', event: { udid: 'U' } }), null)
  assert.deepEqual(parseAppMessage({ type: 'agentTouch', event: { any: 1 } }), { type: 'agentTouch', event: { any: 1 } })
  for (const action of ['boot', 'shutdown', 'retry', 'refresh']) assert.deepEqual(parseAppMessage({ type: 'action', action }), { type: 'action', action })
  assert.equal(parseAppMessage({ type: 'action', action: 'tap' }), null)
  assert.equal(parseAppMessage(null), null)
  assert.equal(parseAppMessage('start'), null)
})

test('page → app messages are checked; only the four sim methods can be requested', () => {
  assert.deepEqual(parsePageMessage('{"type":"ready"}'), { type: 'ready' })
  for (const method of SIM_METHODS) assert.deepEqual(parsePageMessage(JSON.stringify({ type: 'request', id: 1, method })), { type: 'request', id: 1, method })
  assert.deepEqual(SIM_METHODS, ['status', 'worktreeDevice', 'boot', 'shutdown'])
  assert.equal(parsePageMessage(JSON.stringify({ type: 'request', id: 1, method: 'setOwn' })), null)
  const view = { kind: 'streaming', status: 'Live', headerAction: 'shutdown', busy: false, deviceName: 'iPhone 17 Pro', own: false }
  assert.deepEqual(parsePageMessage(JSON.stringify({ type: 'state', view })), { type: 'state', view })
  assert.equal(parsePageMessage(JSON.stringify({ type: 'state', view: { ...view, headerAction: 'tap' } })), null)
  assert.deepEqual(parsePageMessage('{"type":"log","message":"x"}'), { type: 'log', message: 'x' })
  assert.equal(parsePageMessage('not json'), null)
  assert.equal(parsePageMessage('{"type":"nope"}'), null)
})
