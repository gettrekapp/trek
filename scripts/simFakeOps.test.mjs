// The fake trek-sim's create/delete ops and FAKE_SIM_LOG (S3), checked against what the real helper does.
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
