// The fake trek-sim's create/delete ops and FAKE_SIM_LOG (S3) and its agent ops (S4), checked against what the real helper does.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnCommand } from '../server/src/plugins/run.ts'
import { createHelper } from '../plugins/sim/server/helper.ts'
import { removeDirWhenFree } from './testPlatform.mjs'

const FAKE = join(import.meta.dirname, 'fixtures', 'fakeTrekSim.mjs')

async function until(fn, ms = 4000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return fn()
}

function helperFor(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-simfake-'))
  const spawns = []
  const keep = setInterval(() => {}, 50)
  const h = createHelper({
    command: process.execPath,
    args: [FAKE],
    cwd: dir,
    spawn: async (cmd, args, opts) => {
      const p = await spawnCommand(cmd, args, { ...opts, env: { ...opts.env, ...(typeof env === 'function' ? env(dir) : env) } })
      spawns.push(p)
      return p
    },
    log: { info: () => {}, warn: () => {} },
  })
  const events = []
  h.onEvent((e) => events.push(e))
  t.after(async () => {
    h.stop()
    clearInterval(keep)
    await Promise.all(spawns.map((p) => p.done))
    await removeDirWhenFree(dir)
  })
  return { h, events, dir }
}

const code = (c) => (err) => err.code === c

test('create: a shut-down device like the source, no event, listed', async (t) => {
  const { h, events } = helperFor(t)
  await h.ready()
  const { device } = await h.request('create', { fromUdid: 'U1', name: 'Trek – a – feature-x' })
  assert.deepEqual(device, { udid: 'CREATED-1', name: 'Trek – a – feature-x', state: 'shutdown', runtime: 'iOS 27.2', deviceType: 'iPhone 17 Pro' })
  await h.request('list', {}) // anything sent before this reply has arrived
  assert.deepEqual(events.filter((e) => e.udid === 'CREATED-1'), [])
  const { devices } = await h.request('list', {})
  assert.deepEqual(devices.find((d) => d.udid === 'CREATED-1'), device)
  assert.equal((await h.request('create', { fromUdid: 'U1', name: 'second' })).device.udid, 'CREATED-2')
})

test('create: unknown source NOT_FOUND; missing fields FAILED', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  await assert.rejects(h.request('create', { fromUdid: 'nope', name: 'x' }), code('NOT_FOUND'))
  await assert.rejects(h.request('create', { name: 'x' }), (e) => e.code === 'FAILED' && /fromUdid is required/.test(e.message))
  await assert.rejects(h.request('create', { fromUdid: 'U1' }), (e) => e.code === 'FAILED' && /name is required/.test(e.message))
  await assert.rejects(h.request('delete', {}), (e) => e.code === 'FAILED' && /udid is required/.test(e.message))
})

test('delete a booted device: shuts down (its stream ends), gone from list, a second delete NOT_FOUND', async (t) => {
  const { h, events } = helperFor(t)
  await h.ready()
  const { device } = await h.request('create', { fromUdid: 'U1', name: 'own' })
  await h.request('boot', { udid: device.udid })
  await h.request('streamStart', { udid: device.udid, streamId: 7, scale: 0.5, fps: 30 })
  events.length = 0
  assert.deepEqual(await h.request('delete', { udid: device.udid }), {})
  assert.ok(await until(() => events.some((e) => e.event === 'streamEnded' && e.streamId === 7)))
  assert.ok(events.some((e) => e.event === 'deviceState' && e.udid === device.udid && e.state === 'shutdown'))
  const { devices } = await h.request('list', {})
  assert.equal(devices.some((d) => d.udid === device.udid), false)
  await assert.rejects(h.request('delete', { udid: device.udid }), code('NOT_FOUND'))
})

test('FAKE_SIM_CREATE_FAIL and FAKE_SIM_DELETE_FAIL give FAILED', async (t) => {
  const { h } = helperFor(t, { FAKE_SIM_CREATE_FAIL: '1', FAKE_SIM_DELETE_FAIL: '1' })
  await h.ready()
  await assert.rejects(h.request('create', { fromUdid: 'U1', name: 'x' }), code('FAILED'))
  await assert.rejects(h.request('delete', { udid: 'U1' }), code('FAILED'))
  assert.equal((await h.request('list', {})).devices.length, 1)
})

test('FAKE_SIM_LOG gets one JSON line per request', async (t) => {
  let log
  const { h } = helperFor(t, (dir) => ({ FAKE_SIM_LOG: (log = join(dir, 'requests.jsonl')) }))
  await h.ready()
  await h.request('list', {})
  await h.request('create', { fromUdid: 'U1', name: 'x' })
  await assert.rejects(h.request('delete', { udid: 'nope' }), code('NOT_FOUND'))
  const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(lines.map((l) => l.op), ['list', 'create', 'delete'])
  assert.equal(lines[1].name, 'x')
})

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

test('screenInfo, screenshot, describeUi: NOT_FOUND for a missing device, BAD_STATE until booted', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  for (const op of ['screenInfo', 'screenshot', 'describeUi']) {
    await assert.rejects(h.request(op, { udid: 'nope' }), code('NOT_FOUND'))
    await assert.rejects(h.request(op, { udid: 'U1' }), (e) => e.code === 'BAD_STATE' && /not booted/.test(e.message))
    await assert.rejects(h.request(op, {}), (e) => e.code === 'FAILED' && /udid is required/.test(e.message))
  }
})

test('screenInfo: points, swapped while landscape', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  await h.request('boot', { udid: 'U1' })
  assert.deepEqual(await h.request('screenInfo', { udid: 'U1' }), { width: 402, height: 874 })
  await h.request('input', { udid: 'U1', event: { t: 'rotate', to: 'landscapeLeft' } })
  assert.deepEqual(await h.request('screenInfo', { udid: 'U1' }), { width: 874, height: 402 })
  await h.request('input', { udid: 'U1', event: { t: 'rotate', to: 'portrait' } })
  assert.deepEqual(await h.request('screenInfo', { udid: 'U1' }), { width: 402, height: 874 })
})

test('screenshot: a real PNG at the point size; maxWidth narrows it (aspect kept), never widens; bad maxWidth FAILED', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  await h.request('boot', { udid: 'U1' })
  const full = await h.request('screenshot', { udid: 'U1' })
  assert.deepEqual([full.width, full.height], [402, 874])
  const bytes = Buffer.from(full.png, 'base64')
  assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE)
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [2, 2]) // IHDR width, height
  const small = await h.request('screenshot', { udid: 'U1', maxWidth: 200 })
  assert.deepEqual([small.width, small.height], [200, 435])
  const wide = await h.request('screenshot', { udid: 'U1', maxWidth: 4096 })
  assert.deepEqual([wide.width, wide.height], [402, 874])
  for (const maxWidth of [63, 4097, 100.5, '200']) {
    await assert.rejects(h.request('screenshot', { udid: 'U1', maxWidth }), (e) => e.code === 'FAILED' && /maxWidth/.test(e.message))
  }
})

test('describeUi: the default home-screen list (one Settings, two OK), or FAKE_SIM_UI', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  await h.request('boot', { udid: 'U1' })
  const ui = await h.request('describeUi', { udid: 'U1' })
  assert.deepEqual([ui.width, ui.height], [402, 874])
  assert.equal(ui.elements.filter((e) => e.label === 'Settings').length, 1)
  assert.equal(ui.elements.filter((e) => e.label === 'OK').length, 2)
  for (const e of ui.elements) {
    assert.deepEqual(Object.keys(e).sort(), ['frame', 'label', 'role', 'value'])
    assert.ok(e.frame.width > 0 && e.frame.height > 0)
  }
  const custom = [{ role: 'Button', label: 'Go', value: '', frame: { x: 1, y: 2, width: 3, height: 4 } }]
  const { h: h2 } = helperFor(t, { FAKE_SIM_UI: JSON.stringify(custom) })
  await h2.ready()
  await h2.request('boot', { udid: 'U1' })
  assert.deepEqual((await h2.request('describeUi', { udid: 'U1' })).elements, custom)
})

test('openUrl, install, launch, logs: NOT_FOUND for a missing device, BAD_STATE until booted', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  const params = { openUrl: { url: 'https://example.com' }, install: { path: '/w/App.app' }, launch: { bundleId: 'com.example.app' }, logs: {} }
  for (const [op, p] of Object.entries(params)) {
    await assert.rejects(h.request(op, { udid: 'nope', ...p }), code('NOT_FOUND'))
    await assert.rejects(h.request(op, { udid: 'U1', ...p }), (e) => e.code === 'BAD_STATE' && /not booted/.test(e.message))
  }
})

test('openUrl: an absolute URL, recorded in FAKE_SIM_LOG; anything else FAILED', async (t) => {
  let log
  const { h } = helperFor(t, (dir) => ({ FAKE_SIM_LOG: (log = join(dir, 'requests.jsonl')) }))
  await h.ready()
  await h.request('boot', { udid: 'U1' })
  assert.deepEqual(await h.request('openUrl', { udid: 'U1', url: 'https://example.com/a?b=1' }), {})
  await assert.rejects(h.request('openUrl', { udid: 'U1', url: 'not a url' }), (e) => e.code === 'FAILED' && /absolute URL/.test(e.message))
  await assert.rejects(h.request('openUrl', { udid: 'U1' }), (e) => e.code === 'FAILED' && /url is required/.test(e.message))
  const opened = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.op === 'openUrl')
  assert.equal(opened[0].url, 'https://example.com/a?b=1')
})

test('install a .app path → its bundle id, else FAILED; launch → a pid; bad fields FAILED', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  await h.request('boot', { udid: 'U1' })
  assert.deepEqual(await h.request('install', { udid: 'U1', path: '/w/build/App.app' }), { bundleId: 'com.example.app' })
  await assert.rejects(h.request('install', { udid: 'U1', path: '/w/build/App.ipa' }), (e) => e.code === 'FAILED' && /\.app directory/.test(e.message))
  await assert.rejects(h.request('install', { udid: 'U1' }), (e) => e.code === 'FAILED' && /path is required/.test(e.message))
  assert.deepEqual(await h.request('launch', { udid: 'U1', bundleId: 'com.example.app' }), { pid: 4242 })
  assert.deepEqual(await h.request('launch', { udid: 'U1', bundleId: 'com.example.app', relaunch: true }), { pid: 4242 })
  await assert.rejects(h.request('launch', { udid: 'U1', bundleId: 'com.example.app', relaunch: 'yes' }), (e) => e.code === 'FAILED' && /relaunch/.test(e.message))
  await assert.rejects(h.request('launch', { udid: 'U1', bundleId: 'a" OR 1' }), (e) => e.code === 'FAILED' && /bundleId must be/.test(e.message))
  await assert.rejects(h.request('launch', { udid: 'U1' }), (e) => e.code === 'FAILED' && /bundleId is required/.test(e.message))
})

test('logs: the last `lines` canned lines of the process, truncated when cut; bad fields FAILED', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  await h.request('boot', { udid: 'U1' })
  const dflt = await h.request('logs', { udid: 'U1' })
  assert.equal(dflt.text.split('\n').length, 100)
  assert.equal(dflt.truncated, true)
  assert.match(dflt.text.split('\n').at(-1), /fake log line 150$/)
  const sb = await h.request('logs', { udid: 'U1', process: 'SpringBoard', lines: 20, seconds: 30 })
  assert.equal(sb.text.split('\n').length, 20)
  assert.ok(sb.text.split('\n').every((l) => / SpringBoard\[/.test(l)))
  const app = await h.request('logs', { udid: 'U1', bundleId: 'com.example.App', lines: 1000 })
  assert.equal(app.text.split('\n').length, 150)
  assert.equal(app.truncated, false)
  assert.match(app.text, / App\[/)
  for (const [fields, re] of [
    [{ seconds: 0 }, /seconds/], [{ seconds: 601 }, /seconds/], [{ lines: 0 }, /lines/], [{ lines: 1001 }, /lines/], [{ lines: 2.5 }, /lines/],
    [{ process: 'x" OR 1' }, /process must be/], [{ bundleId: 'a b' }, /bundleId must be/], [{ process: 'A', bundleId: 'b.c' }, /not both/],
  ]) {
    await assert.rejects(h.request('logs', { udid: 'U1', ...fields }), (e) => e.code === 'FAILED' && re.test(e.message))
  }
})

test('agent ops check their fields before the device, as trek-sim does', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  // U1 is shut down and "nope" is missing: a bad field still wins
  for (const udid of ['U1', 'nope', undefined]) {
    await assert.rejects(h.request('screenshot', { udid, maxWidth: 10 }), (e) => e.code === 'FAILED' && /maxWidth/.test(e.message))
    await assert.rejects(h.request('openUrl', { udid }), (e) => e.code === 'FAILED' && /url is required/.test(e.message))
    await assert.rejects(h.request('install', { udid }), (e) => e.code === 'FAILED' && /path is required/.test(e.message))
    await assert.rejects(h.request('launch', { udid, bundleId: 'a b', relaunch: 1 }), (e) => e.code === 'FAILED' && /bundleId must be/.test(e.message))
    await assert.rejects(h.request('logs', { udid, lines: 0 }), (e) => e.code === 'FAILED' && /lines/.test(e.message))
  }
  // A check that needs the device comes after it
  await assert.rejects(h.request('openUrl', { udid: 'U1', url: 'not a url' }), code('BAD_STATE'))
  await assert.rejects(h.request('install', { udid: 'nope', path: '/w/App.ipa' }), code('NOT_FOUND'))
})

test('input tap: answered for a booted device and recorded in FAKE_SIM_INPUT_LOG', async (t) => {
  let log
  const { h } = helperFor(t, (dir) => ({ FAKE_SIM_INPUT_LOG: (log = join(dir, 'input.jsonl')) }))
  await h.ready()
  await assert.rejects(h.request('input', { udid: 'U1', event: { t: 'tap', x: 0.5, y: 0.5 } }), code('NOT_FOUND'))
  await h.request('boot', { udid: 'U1' })
  assert.deepEqual(await h.request('input', { udid: 'U1', event: { t: 'tap', x: 0.845, y: 0.497 } }), {})
  const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(lines.at(-1).event, { t: 'tap', x: 0.845, y: 0.497 })
})
