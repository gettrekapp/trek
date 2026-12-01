// scripts/simClient.test.mjs — the sim client's registration and its pure UI helpers (iOS Simulator S1b-1): the
// Settings device list (devices.ts) and what the Simulator column shows for each view state (view.ts); S4: where an
// agent's touch markers go over the letterboxed picture (markers.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deviceStateLabel, devicesByRuntime, onRepoDeviceChange, parseBootLimit, pickableDevices, projectDeviceOf, sharedLabel, withProjectDevice } from '../plugins/sim/client/devices.ts'
import { markerStyle, parseAgentTouch, pictureRect, swipeStyle } from '../plugins/sim/client/markers.ts'
import { CHOOSE_DEVICE_TEXT, keepsLastFrame, OWN_OFF_TITLE, ownToggleView, simColumnView } from '../plugins/sim/client/view.ts'

// builtin.client.ts pulls in .tsx client halves, which plain Node can't load: its array literal, read as text.
function registered(file, constName) {
  const source = readFileSync(new URL(`../plugins/${file}`, import.meta.url), 'utf8')
  const list = new RegExp(`${constName}[^=]*=\\s*\\[([^\\]]*)\\]`).exec(source)
  assert.ok(list, `${constName} is an array literal`)
  return list[1].replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').split(',').map((e) => e.trim()).filter(Boolean)
}

test('the client halves are registered in the server order, sim between github and colima', () => {
  const ids = (names, suffix) => names.map((n) => n.replace(suffix, ''))
  const client = ids(registered('builtin.client.ts', 'BUILTIN_CLIENT_PLUGINS'), /ClientPlugin$/)
  const server = ids(registered('builtin.server.ts', 'BUILTIN_SERVER_PLUGINS'), /ServerPlugin$/)
  // The relative order of the plugins in both lists (either may have one the other lacks)
  const both = (list, other) => list.filter((id) => other.includes(id))
  assert.deepEqual(both(client, server), both(server, client))
  for (const id of ['github', 'sim', 'colima']) assert.ok(client.includes(id), id)
  assert.ok(client.indexOf('github') < client.indexOf('sim') && client.indexOf('sim') < client.indexOf('colima'))
  // The slots it fills (the values are the module's: .tsx is not importable here)
  const index = readFileSync(new URL('../plugins/sim/client/index.tsx', import.meta.url), 'utf8')
  for (const key of ['worktreeSide', 'worktreeChip', 'repoSettings']) assert.match(index, new RegExp(`\\b${key}\\s*:`), key)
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
const live = (hasFrame = true) => st('streaming', { format, hasFrame })

test('keepsLastFrame: set by streaming, kept while reconnecting, dropped by anything else', () => {
  assert.equal(keepsLastFrame(false, live()), true)
  assert.equal(keepsLastFrame(true, st('connecting')), true)
  assert.equal(keepsLastFrame(false, st('connecting')), false)
  for (const kind of ['shutdown', 'booting', 'noStream', 'unsupported', 'off', 'noDevice']) assert.equal(keepsLastFrame(true, st(kind)), false, kind)
  assert.equal(keepsLastFrame(true, st('error', { message: 'x' })), false)
  // Until its first frame decodes, a new stream keeps what was there
  assert.equal(keepsLastFrame(false, live(false)), false)
  assert.equal(keepsLastFrame(true, live(false)), true)
  assert.equal(keepsLastFrame(false, live(true)), true)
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

  const playing = simColumnView(live(), false)
  assert.equal(playing.canvas, 'live')
  assert.equal(playing.message, null)
  assert.equal(playing.headerAction, 'shutdown')
  assert.equal(playing.busy, false)

  const first = simColumnView(live(false), false)
  assert.equal(first.spinner, true, 'the spinner until the first frame')
  assert.equal(simColumnView(live(false), true).canvas, 'dim')
  assert.equal(simColumnView(live(true), false).spinner, false)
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

test('simColumnView: inputEnabled only while streaming with a frame', () => {
  assert.equal(simColumnView(live(true), false).inputEnabled, true)
  assert.equal(simColumnView(live(true), true).inputEnabled, true)
  assert.equal(simColumnView(live(false), true).inputEnabled, false, 'not before the first frame')
  assert.equal(simColumnView(st('connecting'), true).inputEnabled, false, 'not while reconnecting over the dim frame')
  for (const kind of ['shutdown', 'booting', 'noStream', 'unsupported', 'off', 'noDevice']) assert.equal(simColumnView(st(kind), false).inputEnabled, false, kind)
  assert.equal(simColumnView(st('error', { message: 'x' }), false).inputEnabled, false)
})

test("onRepoDeviceChange: fires when the worktree's repository's projectDevice changes, not for other changes", () => {
  let repos = [{ id: 'r1', settings: {} }, { id: 'r2', settings: { projectDevice: 'X' } }]
  const listeners = new Set()
  const host = { repos: () => repos, onReposChanged: (f) => { listeners.add(f); return () => listeners.delete(f) } }
  const changed = () => { for (const f of [...listeners]) f() }
  let n = 0
  const off = onRepoDeviceChange(host, 'r1', () => n++)
  changed()
  assert.equal(n, 0)
  repos = [{ id: 'r1', settings: { projectDevice: 'A' } }, repos[1]]
  changed()
  assert.equal(n, 1)
  repos = [repos[0], { id: 'r2', settings: { projectDevice: 'Y' } }] // another repository
  changed()
  assert.equal(n, 1)
  repos = [{ id: 'r1', settings: { projectDevice: 'B', other: 1 } }, repos[1]]
  changed()
  assert.equal(n, 2)
  repos = [{ id: 'r1', settings: {} }, repos[1]] // None
  changed()
  assert.equal(n, 3)
  off()
  repos = [{ id: 'r1', settings: { projectDevice: 'C' } }, repos[1]]
  changed()
  assert.equal(n, 3)
})

// --- Own simulator (S3)

test('sharedLabel: singular for one worktree', () => {
  assert.equal(sharedLabel(1), 'Shared with 1 worktree')
  assert.equal(sharedLabel(3), 'Shared with 3 worktrees')
})

test("pickableDevices: Trek's own devices left out, except the chosen one", () => {
  const list = [dev('a', 'iPhone 17', 'iOS 27.2'), { ...dev('b', 'Trek – app – main', 'iOS 27.2'), owned: true }, { ...dev('c', 'Trek – app – x', 'iOS 27.2'), owned: true }]
  assert.deepEqual(pickableDevices(list, null).map((d) => d.udid), ['a'])
  assert.deepEqual(pickableDevices(list, 'c').map((d) => d.udid), ['a', 'c'])
  assert.deepEqual(pickableDevices(list, 'a').map((d) => d.udid), ['a'])
})

test('parseBootLimit: a whole number 1 to 10, else null', () => {
  assert.equal(parseBootLimit('1'), 1)
  assert.equal(parseBootLimit(' 10 '), 10)
  assert.equal(parseBootLimit('3'), 3)
  for (const bad of ['', '0', '11', '2.5', '-1', 'abc', '1e1', ' ']) assert.equal(parseBootLimit(bad), null, JSON.stringify(bad))
})

const ownState = (over = {}) => ({ kind: 'shutdown', device: device('shutdown'), busy: null, own: false, sharedWith: 0, ownProblem: null, ownBusy: null, ownError: null, ...over })

test('ownToggleView: shown with a device or a problem; pressed when own; busy labels; shared count when not own', () => {
  const off = ownToggleView(ownState({ sharedWith: 2 }))
  assert.equal(off.show, true)
  assert.equal(off.pressed, false)
  assert.equal(off.disabled, false)
  assert.equal(off.label, 'Own simulator')
  assert.equal(off.progress, null)
  assert.equal(off.title, OWN_OFF_TITLE)
  assert.equal(OWN_OFF_TITLE, "Give this worktree its own simulator (a new, empty device like the repository's)")
  assert.equal(off.shared, 'Shared with 2 worktrees')

  const on = ownToggleView(ownState({ own: true, sharedWith: 2 }))
  assert.equal(on.pressed, true)
  assert.equal(on.shared, null, 'not shared when own')

  assert.equal(ownToggleView(ownState({ sharedWith: 0 })).shared, null)
  // The name stays; the progress is beside it
  assert.equal(ownToggleView(ownState({ ownBusy: 'on' })).label, 'Own simulator')
  assert.equal(ownToggleView(ownState({ ownBusy: 'on' })).progress, 'Making…')
  assert.equal(ownToggleView(ownState({ ownBusy: 'on' })).disabled, true)
  assert.equal(ownToggleView(ownState({ own: true, ownBusy: 'off' })).progress, 'Deleting…')
  assert.equal(ownToggleView(ownState({ busy: 'boot' })).disabled, true, 'not while a Boot is in flight')
  assert.equal(ownToggleView(ownState({ busy: 'shutdown', own: true })).disabled, true)

  const problem = ownToggleView(ownState({ kind: 'noDevice', device: null, ownProblem: "Choose the repository's simulator first" }))
  assert.equal(problem.show, true)
  assert.equal(problem.disabled, true)
  assert.equal(problem.title, "Choose the repository's simulator first")

  assert.equal(ownToggleView(ownState({ kind: 'noDevice', device: null })).show, false)
  assert.equal(ownToggleView(ownState({ kind: 'off', device: null })).show, false)
  assert.equal(ownToggleView(ownState({ kind: 'unavailable', problem: 'x', device: null })).show, false)
  assert.equal(ownToggleView(ownState({ ownError: 'boom' })).error, 'boom')
})

test('simColumnView: Boot / Shut down disabled and no input while Own changes', () => {
  const changing = simColumnView({ ...live(true), ...ownState({ kind: 'streaming', format, hasFrame: true, device: device('booted'), ownBusy: 'on' }) }, false)
  assert.equal(changing.inputEnabled, false)
  assert.equal(changing.busy, true)
  const down = simColumnView(ownState({ ownBusy: 'off' }), false)
  assert.equal(down.busy, true, 'the body Boot is disabled too')
  assert.equal(simColumnView(ownState(), false).busy, false)
  assert.equal(simColumnView({ ...live(true), ownBusy: null }, false).inputEnabled, true)
})

test('pictureRect: the picture inside the canvas box (object-fit: contain), letterboxed either way', () => {
  // A portrait 402×874 frame in a wide box: bars left and right.
  assert.deepEqual(pictureRect({ width: 600, height: 437 }, { width: 804, height: 1748 }), { left: 199.5, top: 0, width: 201, height: 437 })
  // The same device rotated (874×402) in a tall box: bars top and bottom.
  assert.deepEqual(pictureRect({ width: 437, height: 600 }, { width: 1748, height: 804 }), { left: 0, top: 199.5, width: 437, height: 201 })
  // Exactly the aspect: no bars.
  assert.deepEqual(pictureRect({ width: 201, height: 437 }, { width: 402, height: 874 }), { left: 0, top: 0, width: 201, height: 437 })
  for (const [box, frame] of [[{ width: 0, height: 10 }, { width: 1, height: 1 }], [{ width: 10, height: 10 }, { width: 0, height: 1 }]]) {
    assert.equal(pictureRect(box, frame), null)
  }
})

test('markerStyle: a fraction of the picture as CSS px within the canvas box', () => {
  const portrait = pictureRect({ width: 600, height: 437 }, { width: 804, height: 1748 })
  assert.deepEqual(markerStyle(portrait, 0, 0), { left: 199.5, top: 0 })
  assert.deepEqual(markerStyle(portrait, 0.5, 0.5), { left: 300, top: 218.5 })
  assert.deepEqual(markerStyle(portrait, 1, 1), { left: 400.5, top: 437 })
  const landscape = pictureRect({ width: 437, height: 600 }, { width: 1748, height: 804 })
  assert.deepEqual(markerStyle(landscape, 1, 0), { left: 437, top: 199.5 })
  // Out of range is clamped to the picture.
  assert.deepEqual(markerStyle(portrait, -1, 2), { left: 199.5, top: 437 })
})

test('swipeStyle: the line from the start, its length and angle in the picture', () => {
  const rect = { left: 10, top: 20, width: 200, height: 400 }
  assert.deepEqual(swipeStyle(rect, 0, 0, 1, 0), { left: 10, top: 20, length: 200, angle: 0 })
  assert.deepEqual(swipeStyle(rect, 0.5, 1, 0.5, 0), { left: 110, top: 420, length: 400, angle: -90 })
  const diag = swipeStyle(rect, 0, 0, 1, 1)
  assert.ok(Math.abs(diag.length - Math.hypot(200, 400)) < 1e-9)
  assert.ok(Math.abs(diag.angle - (Math.atan2(400, 200) * 180) / Math.PI) < 1e-9)
})

test('parseAgentTouch: a tap or a swipe in fractions; anything else is ignored', () => {
  assert.deepEqual(parseAgentTouch({ udid: 'U1', x: 0.5, y: 0.25, kind: 'tap' }), { udid: 'U1', x: 0.5, y: 0.25, kind: 'tap' })
  assert.deepEqual(parseAgentTouch({ udid: 'U1', x: 0, y: 0, toX: 1, toY: 1, kind: 'swipe' }), { udid: 'U1', x: 0, y: 0, toX: 1, toY: 1, kind: 'swipe' })
  assert.deepEqual(parseAgentTouch({ udid: 'U1', x: 0, y: 0, toX: 1, toY: 1, kind: 'tap' }), { udid: 'U1', x: 0, y: 0, kind: 'tap' })
  for (const bad of [null, 'x', {}, { udid: '', x: 0, y: 0, kind: 'tap' }, { udid: 'U1', x: 1.5, y: 0, kind: 'tap' }, { udid: 'U1', x: 0, y: NaN, kind: 'tap' },
    { udid: 'U1', x: 0, y: 0, kind: 'down' }, { udid: 'U1', x: 0, y: 0, kind: 'swipe' }, { udid: 'U1', x: 0, y: 0, toX: 2, toY: 0, kind: 'swipe' }]) {
    assert.equal(parseAgentTouch(bad), null, JSON.stringify(bad))
  }
})
