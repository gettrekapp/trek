// scripts/simClient.test.mjs — the sim client's registration and its pure UI helpers (iOS Simulator S1b-1): the
// Settings device list (devices.ts) and what the Simulator column shows for each view state (view.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deviceStateLabel, devicesByRuntime, projectDeviceOf, withProjectDevice } from '../plugins/sim/client/devices.ts'
import { CHOOSE_DEVICE_TEXT, keepsLastFrame, simColumnView } from '../plugins/sim/client/view.ts'

// builtin.client.ts pulls in .tsx client halves, which plain Node can't load: its array literal, read as text.
function registered(file, constName) {
  const source = readFileSync(new URL(`../plugins/${file}`, import.meta.url), 'utf8')
  const list = new RegExp(`${constName}[^=]*=\\s*\\[([^\\]]*)\\]`).exec(source)
  assert.ok(list, `${constName} is an array literal`)
  return list[1].replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').split(',').map((e) => e.trim()).filter(Boolean)
}

test('the client halves are registered in the server order, sim between github and colima', () => {
  const client = registered('builtin.client.ts', 'BUILTIN_CLIENT_PLUGINS').map((n) => n.replace(/ClientPlugin$/, ''))
  const server = registered('builtin.server.ts', 'BUILTIN_SERVER_PLUGINS').map((n) => n.replace(/ServerPlugin$/, ''))
  assert.deepEqual(client, server)
  assert.equal(client.indexOf('sim'), client.indexOf('github') + 1)
  assert.equal(client.indexOf('colima'), client.indexOf('sim') + 1)
  const index = readFileSync(new URL('../plugins/sim/client/index.tsx', import.meta.url), 'utf8')
  assert.match(index, /worktreeSide: \{ title: 'Simulator', defaultWidth: 380, minWidth: 260, maxWidth: 720, Component: SimColumn \}/)
  assert.match(index, /worktreeChip: SimChip/)
  assert.match(index, /repoSettings: \{ title: 'Simulator', Component: DeviceSettings \}/)
})

const dev = (udid, name, runtime, state = 'shutdown') => ({ udid, name, runtime, state, deviceType: name })

test('devicesByRuntime: by platform, newest version first, Other last; each group by name (numbers in order)', () => {
  const groups = devicesByRuntime([
    dev('a', 'iPhone 17 Pro', 'iOS 26.1'),
    dev('b', 'iPhone 9', 'iOS 27.2'),
    dev('c', 'iPad Air', 'iOS 27.2', 'booted'),
    dev('d', 'iPhone 17', 'iOS 27.2'),
    dev('e', 'Apple Watch', 'watchOS 12.0'),
    dev('f', 'Mystery', '')
  ])
  assert.deepEqual(groups.map((g) => g.runtime), ['iOS 27.2', 'iOS 26.1', 'watchOS 12.0', 'Other'])
  assert.deepEqual(groups.find((g) => g.runtime === 'iOS 27.2').devices.map((d) => d.udid), ['c', 'b', 'd'])
  assert.deepEqual(devicesByRuntime([]), [])
})

test('devicesByRuntime: iOS 27.10 is newer than iOS 27.9', () => {
  assert.deepEqual(devicesByRuntime([dev('a', 'x', 'iOS 27.9'), dev('b', 'x', 'iOS 27.10')]).map((g) => g.runtime), ['iOS 27.10', 'iOS 27.9'])
})

test('withProjectDevice: sets or removes projectDevice, keeps the other keys; projectDeviceOf reads it', () => {
  const settings = { projectDevice: 'OLD', other: true }
  assert.deepEqual(withProjectDevice(settings, 'NEW'), { projectDevice: 'NEW', other: true })
  assert.deepEqual(withProjectDevice(settings, null), { other: true })
  assert.deepEqual(withProjectDevice({}, null), {})
  assert.deepEqual(settings, { projectDevice: 'OLD', other: true }, 'not mutated')
  assert.equal(projectDeviceOf(settings), 'OLD')
  assert.equal(projectDeviceOf({ projectDevice: '' }), null)
  assert.equal(projectDeviceOf({ projectDevice: 3 }), null)
  assert.equal(projectDeviceOf({}), null)
})

test('deviceStateLabel', () => {
  assert.equal(deviceStateLabel('booted'), 'Booted')
  assert.equal(deviceStateLabel('shuttingDown'), 'Shutting down')
  assert.equal(deviceStateLabel('unknown'), 'Unknown')
  assert.equal(deviceStateLabel('creating'), 'creating')
})

const device = (state) => ({ udid: 'U1', name: 'iPhone 17 Pro', state, runtime: 'iOS 27.2', deviceType: 'iPhone 17 Pro' })
const st = (kind, extra = {}) => ({ kind, device: device('booted'), busy: null, ...extra })
const format = { codec: 'avc1.640028', width: 1206, height: 2622, udid: 'U1' }

test('keepsLastFrame: set by streaming, kept while reconnecting, dropped by anything else', () => {
  assert.equal(keepsLastFrame(false, st('streaming', { format })), true)
  assert.equal(keepsLastFrame(true, st('connecting')), true)
  assert.equal(keepsLastFrame(false, st('connecting')), false)
  for (const kind of ['shutdown', 'booting', 'noStream', 'unsupported', 'off', 'noDevice']) assert.equal(keepsLastFrame(true, st(kind)), false, kind)
  assert.equal(keepsLastFrame(true, st('error', { message: 'x' })), false)
  // Until its first frame decodes, a new stream keeps what was there
  assert.equal(keepsLastFrame(false, st('streaming', { format, hasFrame: false })), false)
  assert.equal(keepsLastFrame(true, st('streaming', { format, hasFrame: false })), true)
  assert.equal(keepsLastFrame(false, st('streaming', { format, hasFrame: true })), true)
})

test('simColumnView: each state has its message, spinner and buttons', () => {
  assert.equal(simColumnView({ kind: 'unavailable', problem: 'Needs Xcode 27', device: null, busy: null }, false).message, 'Needs Xcode 27')
  assert.equal(simColumnView({ kind: 'off', device: null, busy: null }, false).message, 'The iOS Simulator plugin is off for this project')
  const none = simColumnView({ kind: 'noDevice', device: null, busy: null }, false)
  assert.equal(none.message, CHOOSE_DEVICE_TEXT)
  assert.equal(none.message, 'Choose a device in Settings → Simulator')
  assert.equal(none.headerAction, null)

  const down = simColumnView(st('shutdown', { device: device('shutdown') }), false)
  assert.equal(down.bootButton, true)
  assert.equal(down.headerAction, null, 'the body has the Boot button')
  const goingDown = simColumnView(st('shutdown', { busy: 'shutdown' }), false)
  assert.equal(goingDown.spinner, true)
  assert.equal(goingDown.bootButton, false)

  const booting = simColumnView(st('booting', { device: device('shutdown'), busy: 'boot' }), false)
  assert.equal(booting.spinner, true)
  assert.equal(booting.headerAction, 'shutdown')
  assert.equal(booting.busy, true, 'disabled while the boot is in flight')

  const live = simColumnView(st('streaming', { format }), false)
  assert.equal(live.canvas, 'live')
  assert.equal(live.message, null)
  assert.equal(live.headerAction, 'shutdown')
  assert.equal(live.busy, false)

  const first = simColumnView(st('streaming', { format, hasFrame: false }), false)
  assert.equal(first.spinner, true, 'the spinner until the first frame')
  assert.equal(simColumnView(st('streaming', { format, hasFrame: false }), true).canvas, 'dim')
  assert.equal(simColumnView(st('streaming', { format, hasFrame: true }), false).spinner, false)
  const leaving = simColumnView(st('shutdown', { device: device('shuttingDown') }), false)
  assert.equal(leaving.bootButton, false, 'no Boot while the device shuts down')
  assert.equal(leaving.spinner, true)
  assert.equal(simColumnView(st('error', { message: 'x', device: device('shuttingDown') }), false).headerAction, null)

  assert.equal(simColumnView(st('connecting'), false).canvas, 'hidden')
  const again = simColumnView(st('connecting'), true)
  assert.equal(again.canvas, 'dim', 'the last frame stays, grayed')
  assert.equal(again.spinner, true)

  assert.match(simColumnView(st('noStream'), false).message, /update trek-server/)
  assert.match(simColumnView(st('unsupported'), false).message, /WebCodecs/)
  const failed = simColumnView(st('error', { message: 'Not connected', device: device('shutdown') }), false)
  assert.equal(failed.message, 'Not connected')
  assert.equal(failed.retry, true)
  assert.equal(failed.headerAction, 'boot', 'a shut-down device can still be booted from an error')
  assert.equal(simColumnView({ kind: 'error', message: 'x', device: null, busy: null }, false).headerAction, null)
})
