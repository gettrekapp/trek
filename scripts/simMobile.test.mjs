// scripts/simMobile.test.mjs — iOS Simulator S5 (phone and tablet viewing): the WebView page ⇄ app messages, the
// page's bridged SimApi and header view, and the app's Simulator row and request mapping.
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAppMessage, parsePageMessage, SIM_METHODS, startPolicy } from '../apps/mobile/src/sim/bridge.ts'
import { createBridgeApi, REQUEST_GRACE_MS } from '../apps/mobile/src/sim/bridgeApi.ts'
import { pageView } from '../apps/mobile/src/sim/pageView.ts'
import { BOOT_TIMEOUT_MS } from '../plugins/sim/client/api.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS } from '../src/shared/client/connection.ts'
import { appStillThere, headerButton, simEventMessage, simRequest, simRowVisible, worktreeProjectDevice } from '../apps/mobile/src/logic/sim.ts'
import * as routes from '../apps/mobile/src/logic/routes.ts'

test('app → page messages are checked; anything else is null', () => {
  const start = { type: 'start', session: 's1', url: 'ws://100.64.0.2:4000', token: 't', projectId: 'p', worktreeId: 'w', clientVersion: '0.1.0' }
  assert.deepEqual(parseAppMessage(start), start)
  assert.equal(parseAppMessage({ ...start, url: 5 }), null)
  assert.equal(parseAppMessage({ ...start, session: undefined }), null, 'a start carries its session')
  assert.deepEqual(parseAppMessage({ type: 'reply', session: 's1', id: 3, ok: true, result: { a: 1 } }), { type: 'reply', session: 's1', id: 3, ok: true, result: { a: 1 } })
  assert.deepEqual(parseAppMessage({ type: 'reply', session: 's1', id: 3, ok: false, error: { message: 'no', code: 'TOOL_ERROR', reason: 'off' } }),
    { type: 'reply', session: 's1', id: 3, ok: false, error: { message: 'no', code: 'TOOL_ERROR', reason: 'off' } })
  assert.equal(parseAppMessage({ type: 'reply', session: 's1', id: 'x', ok: true }), null)
  assert.equal(parseAppMessage({ type: 'reply', id: 3, ok: true, result: 1 }), null, 'a reply carries its session')
  assert.deepEqual(parseAppMessage({ type: 'device', event: { udid: 'U', state: 'booted' } }), { type: 'device', event: { udid: 'U', state: 'booted' } })
  assert.equal(parseAppMessage({ type: 'device', event: { udid: 'U' } }), null)
  assert.deepEqual(parseAppMessage({ type: 'agentTouch', event: { any: 1 } }), { type: 'agentTouch', event: { any: 1 } })
  for (const action of ['boot', 'shutdown', 'retry', 'refresh', 'recheck']) assert.deepEqual(parseAppMessage({ type: 'action', action }), { type: 'action', action })
  assert.equal(parseAppMessage({ type: 'action', action: 'tap' }), null)
  assert.equal(parseAppMessage(null), null)
  assert.equal(parseAppMessage('start'), null)
})

test('page → app messages are checked; only the four sim methods can be requested', () => {
  assert.deepEqual(parsePageMessage('{"type":"ready"}'), { type: 'ready' })
  for (const method of SIM_METHODS) {
    assert.deepEqual(parsePageMessage(JSON.stringify({ type: 'request', session: 's1', id: 1, method })), { type: 'request', session: 's1', id: 1, method })
  }
  assert.deepEqual(SIM_METHODS, ['status', 'worktreeDevice', 'boot', 'shutdown'])
  assert.equal(parsePageMessage(JSON.stringify({ type: 'request', session: 's1', id: 1, method: 'setOwn' })), null)
  assert.equal(parsePageMessage(JSON.stringify({ type: 'request', id: 1, method: 'status' })), null, 'a request carries its session')
  const view = { kind: 'streaming', status: 'Live', headerAction: 'shutdown', busy: false, deviceName: 'iPhone 17 Pro', own: false, agent: true }
  assert.deepEqual(parsePageMessage(JSON.stringify({ type: 'state', view })), { type: 'state', view })
  assert.equal(parsePageMessage(JSON.stringify({ type: 'state', view: { ...view, headerAction: 'tap' } })), null)
  assert.equal(parsePageMessage(JSON.stringify({ type: 'state', view: { ...view, agent: undefined } })), null)
  assert.equal(parsePageMessage('{"type":"log","message":"x"}'), null, 'the page posts no log')
  assert.equal(parsePageMessage('not json'), null)
  assert.equal(parsePageMessage('{"type":"nope"}'), null)
})

function fakeClock() {
  let t = 0, next = 0
  const timers = new Map()
  return {
    setTimeout: (fn, ms) => { const id = ++next; timers.set(id, { at: t + ms, fn }); return id },
    clearTimeout: (id) => void timers.delete(id),
    advance(ms) { t += ms; for (const [id, x] of [...timers]) if (x.at <= t) { timers.delete(id); x.fn() } },
    pending: () => timers.size
  }
}

test('bridged api: each call posts a request and settles on its reply; errors keep code and reason', async () => {
  const posted = [], clock = fakeClock()
  const api = createBridgeApi({ post: (m) => posted.push(m), ...clock })
  const status = api.status()
  const dev = api.worktreeDevice('w1')
  assert.deepEqual(posted, [{ type: 'request', id: 1, method: 'status' }, { type: 'request', id: 2, method: 'worktreeDevice' }])
  api.reply({ type: 'reply', session: 's', id: 2, ok: false, error: { message: 'off', code: 'TOOL_ERROR', reason: 'off' } })
  api.reply({ type: 'reply', session: 's', id: 1, ok: true, result: { available: true } })
  assert.deepEqual(await status, { available: true })
  await assert.rejects(dev, (e) => e.message === 'off' && e.code === 'TOOL_ERROR' && e.details.reason === 'off')
  api.reply({ type: 'reply', session: 's', id: 99, ok: true, result: 1 }) // unknown id: ignored
  await assert.rejects(api.setOwn('w1', true), /phone/)
  assert.equal(clock.pending(), 0)
})

test('bridged api: a request with no reply times out after its method timeout plus grace', async () => {
  const clock = fakeClock()
  const api = createBridgeApi({ post: () => {}, ...clock })
  const boot = api.boot('w1')
  clock.advance(BOOT_TIMEOUT_MS + REQUEST_GRACE_MS - 1)
  let settled = false
  boot.catch(() => {}).finally(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false)
  clock.advance(1)
  await assert.rejects(boot, (e) => e.code === 'TIMEOUT')
})

test("bridged api: status waits past the app connection's own default timeout", async () => {
  const clock = fakeClock()
  const api = createBridgeApi({ post: () => {}, ...clock })
  const status = api.status()
  let settled = false
  status.catch(() => {}).finally(() => { settled = true })
  clock.advance(DEFAULT_REQUEST_TIMEOUT_MS)
  await Promise.resolve()
  assert.equal(settled, false, 'the app fails it first (its own timeout) and replies')
  clock.advance(REQUEST_GRACE_MS)
  await assert.rejects(status, (e) => e.code === 'TIMEOUT')
})

test('bridged api: close() rejects what is in flight', async () => {
  const api = createBridgeApi({ post: () => {}, ...fakeClock() })
  const s = api.status()
  api.close()
  await assert.rejects(s, (e) => e.code === 'NOT_CONNECTED')
})

test("page view: the header's part of the column's view, with the device's name and Own", () => {
  const device = { udid: 'U', name: 'iPhone 17 Pro', state: 'booted', runtime: 'r', deviceType: 'd' }
  const base = { device, busy: null, own: true, sharedWith: 0, ownProblem: null, ownBusy: null, ownError: null }
  assert.deepEqual(pageView({ kind: 'streaming', format: { codec: 'avc1.42e01f', width: 1, height: 1, udid: 'U' }, hasFrame: true, ...base }, true),
    { kind: 'streaming', status: 'Live', headerAction: 'shutdown', busy: false, deviceName: 'iPhone 17 Pro', own: true, agent: false })
  assert.deepEqual(pageView({ kind: 'shutdown', ...base, device: { ...device, state: 'shutdown' }, own: false }, false),
    { kind: 'shutdown', status: 'Shut down', headerAction: null, busy: false, deviceName: 'iPhone 17 Pro', own: false, agent: false })
  assert.deepEqual(pageView({ kind: 'noDevice', ...base, device: null }, false),
    { kind: 'noDevice', status: 'No device', headerAction: null, busy: false, deviceName: null, own: true, agent: false })
  assert.equal(pageView({ kind: 'noDevice', ...base, device: null }, false, true).agent, true)
})

test('the Simulator row: only when the sim plugin is listed, available and on for the project', () => {
  const listed = { id: 'sim', version: '1.0.0', defaultEnabled: true }
  assert.equal(simRowVisible({ plugins: [listed] }, {}), true)
  assert.equal(simRowVisible({ plugins: [listed] }, { plugins: { sim: { enabled: false } } }), false)
  assert.equal(simRowVisible({ plugins: [{ ...listed, available: false }] }, {}), false)
  assert.equal(simRowVisible({ plugins: [] }, {}), false)
  assert.equal(simRowVisible({}, {}), false, 'a server older than plugins has no sim')
  assert.equal(simRowVisible(undefined, {}), false)
  assert.equal(simRowVisible({ plugins: [{ ...listed, type: 'theme' }] }, {}), false, "an installed plugin's entry is never the built-in")
})

test('page requests map to the wire: the method, the params and the desktop timeouts', () => {
  assert.deepEqual(simRequest('status', 'p', 'w'), { method: 'sim.status', params: {}, timeoutMs: undefined })
  assert.deepEqual(simRequest('worktreeDevice', 'p', 'w'), { method: 'sim.worktreeDevice', params: { projectId: 'p', worktreeId: 'w' }, timeoutMs: undefined })
  assert.deepEqual(simRequest('boot', 'p', 'w'), { method: 'sim.boot', params: { projectId: 'p', worktreeId: 'w' }, timeoutMs: 190_000 })
  assert.deepEqual(simRequest('shutdown', 'p', 'w'), { method: 'sim.shutdown', params: { projectId: 'p', worktreeId: 'w' }, timeoutMs: 70_000 })
})

test('the header button: Boot for a shut-down device, Shut down for a booted one, none otherwise', () => {
  const v = { kind: 'shutdown', status: 'Shut down', headerAction: null, busy: false, deviceName: 'X', own: false, agent: false }
  assert.deepEqual(headerButton(v), { action: 'boot', label: 'Boot', disabled: false })
  assert.deepEqual(headerButton({ ...v, kind: 'streaming', headerAction: 'shutdown', busy: true }), { action: 'shutdown', label: 'Shut down', disabled: true })
  assert.equal(headerButton({ ...v, kind: 'noDevice' }), null)
  assert.equal(headerButton(null), null)
})

test('simulatorRoute', () => {
  assert.deepEqual(routes.simulatorRoute('s', 'p', 'w'), { pathname: '/project/[serverId]/[projectId]/simulator/[worktreeId]', params: { serverId: 's', projectId: 'p', worktreeId: 'w' } })
})


test("the connection's events the page hears: sim.device and sim.agentTouch as they are, this project's sim.owned as recheck", () => {
  assert.deepEqual(simEventMessage('sim.device', { udid: 'U', state: 'booted' }, 'p'), { type: 'device', event: { udid: 'U', state: 'booted' } })
  assert.equal(simEventMessage('sim.device', { udid: 'U' }, 'p'), null)
  assert.equal(simEventMessage('sim.device', null, 'p'), null)
  assert.deepEqual(simEventMessage('sim.agentTouch', { udid: 'U', kind: 'tap', x: 1, y: 2 }, 'p'), { type: 'agentTouch', event: { udid: 'U', kind: 'tap', x: 1, y: 2 } })
  assert.deepEqual(simEventMessage('sim.owned', { projectId: 'p', worktreeId: 'w' }, 'p'), { type: 'action', action: 'recheck' })
  assert.equal(simEventMessage('sim.owned', { projectId: 'other', worktreeId: 'w' }, 'p'), null)
  assert.equal(simEventMessage('sim.owned', {}, 'p'), null)
  assert.equal(simEventMessage('worktree.changed', { projectId: 'p' }, 'p'), null)
})

test("the worktree's project device: its repository's sim projectDevice, as the desktop column reads it", () => {
  const repos = [
    { worktrees: [{ id: 'a' }], pluginSettings: { sim: { projectDevice: 'UDID-A' } } },
    { worktrees: [{ id: 'b' }, { id: 'c' }], pluginSettings: { sim: { projectDevice: '' } } },
    { worktrees: [{ id: 'd' }] }
  ]
  assert.equal(worktreeProjectDevice(repos, 'a'), 'UDID-A')
  assert.equal(worktreeProjectDevice(repos, 'c'), null, 'None is no device')
  assert.equal(worktreeProjectDevice(repos, 'd'), null)
  assert.equal(worktreeProjectDevice(repos, 'nope'), null)
})

test("only 'background' is leaving: 'inactive' (Control Center) keeps the stream", () => {
  assert.equal(appStillThere('active'), true)
  assert.equal(appStillThere('inactive'), true)
  assert.equal(appStillThere('background'), false)
})

test("the page's policy at start: connections only to the server's origin", () => {
  assert.equal(startPolicy('ws://100.64.0.2:4000'), 'connect-src ws://100.64.0.2:4000')
  assert.equal(startPolicy('wss://dev.example.com'), 'connect-src wss://dev.example.com')
  assert.equal(startPolicy('https://dev.example.com:8443/x'), 'connect-src wss://dev.example.com:8443')
  assert.equal(startPolicy('http://[fd7a::1]:7345'), 'connect-src ws://[fd7a::1]:7345')
  assert.equal(startPolicy('ftp://x'), "connect-src 'none'")
  assert.equal(startPolicy('not a url'), "connect-src 'none'")
})
