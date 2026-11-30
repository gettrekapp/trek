import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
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

function helperFor(t, env = {}, more = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-simhelper-'))
  const logs = []
  const spawns = []
  // The helper's timers are unref'd (a real server has other handles); keep the test process alive while it waits.
  const keep = setInterval(() => {}, 50)
  // POSIX won't run a non-executable .mjs directly (Task 1 finding): run the fake through Node.
  const h = createHelper({
    command: process.execPath,
    args: [FAKE],
    cwd: dir,
    spawn: async (cmd, args, opts) => {
      const p = await spawnCommand(cmd, args, { ...opts, env: { ...opts.env, ...env } })
      spawns.push(p)
      return p
    },
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    backoffMs: [10, 20, 40],
    crashLimit: { count: 3, windowMs: 2000 },
    ...more
  })
  // One hook, in this order: on Windows the dir stays busy (EBUSY) until the programs in it exit, and a hook that
  // throws stops the hooks after it.
  t.after(async () => {
    h.stop()
    clearInterval(keep)
    await Promise.all(spawns.map((p) => p.done))
    await removeDirWhenFree(dir)
  })
  return { h, logs, spawns }
}

test('hello ok → ready; list answers', async (t) => {
  const { h } = helperFor(t)
  const status = await h.ready()
  assert.equal(status.ok, true)
  assert.equal(status.xcodeVersion, '27.2')
  const { devices } = await h.request('list', {})
  assert.equal(devices[0].udid, 'U1')
})

test('hello not ok → unavailable with the reason; requests fail UNAVAILABLE; not restarted', async (t) => {
  const { h, logs } = helperFor(t, { FAKE_SIM_HELLO: 'noxcode' })
  const status = await h.ready()
  assert.equal(status.ok, false)
  assert.match(status.problem, /Xcode 27/)
  await assert.rejects(h.request('list', {}), (err) => err.code === 'UNAVAILABLE')
  assert.deepEqual(logs, [])
})

test('an error reply rejects with its code', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  await assert.rejects(h.request('boot', { udid: 'nope' }), (err) => err.code === 'NOT_FOUND')
})

test('events and video frames reach listeners; a throwing listener breaks nothing', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  const states = []
  const frames = []
  h.onEvent(() => { throw new Error('consumer bug') })
  h.onVideo(() => { throw new Error('consumer bug') })
  h.onEvent((e) => { if (e.event === 'deviceState') states.push(e.state) })
  h.onVideo((f) => frames.push({ key: f.key, size: f.au.length }))
  await h.request('boot', { udid: 'U1' })
  await h.request('streamStart', { udid: 'U1', streamId: 1, scale: 0.5, fps: 30 })
  assert.ok(await until(() => frames.length >= 2))
  assert.deepEqual(states, ['booting', 'booted'])
  assert.equal(frames[0].key, true)
  await h.request('list', {}) // still decoding fine
})

test('a request times out', async (t) => {
  const { h } = helperFor(t, {}, { timeoutMs: { default: 50 } })
  await h.ready()
  await assert.rejects(h.request('neverAnswered', {}, { timeoutMs: 50 }), (err) => err.code === 'TIMEOUT')
})

test('a crash restarts it with back-off; too many crashes gives up with the last stderr line', async (t) => {
  const { h } = helperFor(t, { FAKE_SIM_CRASH_AFTER_MS: '30' })
  const restarts = []
  h.onRestart((n) => restarts.push(n))
  void h.ready()
  assert.ok(await until(() => /stopped after 3 crashes/.test(h.status().problem ?? '')))
  assert.equal(h.status().ok, false)
  assert.ok(restarts.length >= 2)
  assert.equal((await h.ready()).ok, false)
})

test('onExit fires on every crash, gaveUp on the last; not on stop', async (t) => {
  const { h } = helperFor(t, { FAKE_SIM_CRASH_AFTER_MS: '30' })
  const exits = []
  h.onExit((e) => exits.push(e.gaveUp))
  void h.ready()
  assert.ok(await until(() => exits.includes(true)))
  assert.deepEqual(exits, [false, false, true])
  const { h: other } = helperFor(t)
  const otherExits = []
  other.onExit((e) => otherExits.push(e))
  await other.ready()
  other.stop()
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(otherExits, [])
})

test('stop resolves waiting ready() and rejects pending requests', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  const pending = h.request('neverAnswered', {}, { timeoutMs: 60_000 })
  const caught = assert.rejects(pending, (err) => err.code === 'FAILED')
  await new Promise((r) => setImmediate(r)) // the request has written (its awaits are microtasks)
  h.stop()
  await caught
  assert.equal((await h.ready()).ok, false)
})

test('concurrent first calls spawn exactly one helper', async (t) => {
  const { h, spawns } = helperFor(t)
  const [a, b, list] = await Promise.all([h.ready(), h.ready(), h.request('list', {})])
  assert.equal(a.ok && b.ok, true)
  assert.equal(list.devices[0].udid, 'U1')
  assert.equal(spawns.length, 1)
})

test('after a crash, concurrent callers share one restart; a pending request fails and the next succeeds', async (t) => {
  const { h, spawns } = helperFor(t, { FAKE_SIM_CRASH_AFTER_MS: '300' }, { crashLimit: { count: 10, windowMs: 5000 } })
  await h.ready()
  const pending = h.request('neverAnswered', {}, { timeoutMs: 10_000 })
  await assert.rejects(pending, (err) => err.code === 'FAILED')
  const [a, b, list] = await Promise.all([h.ready(), h.ready(), h.request('list', {})])
  assert.equal(a.ok && b.ok, true)
  assert.equal(list.devices[0].udid, 'U1')
  assert.equal(spawns.length, 2)
})

test('no hello in time → the helper is killed and restarted', async (t) => {
  const { h, spawns } = helperFor(t, {}, { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], helloTimeoutMs: 100 })
  const restarts = []
  h.onRestart((n) => restarts.push(n))
  void h.ready()
  assert.ok(await until(() => restarts.length >= 1))
  assert.ok(spawns.length >= 2)
})

test('a protocol error kills the helper and it restarts', async (t) => {
  const script = `
const body = Buffer.from(JSON.stringify({ event: 'hello', ok: true }))
const head = Buffer.alloc(5); head.writeUInt32BE(1 + body.length, 0); head[4] = 0x4a
process.stdout.write(Buffer.concat([head, body]))
setTimeout(() => process.stdout.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x4a, 0])), 50)
setInterval(() => {}, 1000)`
  const { h, logs, spawns } = helperFor(t, {}, { args: ['-e', script], crashLimit: { count: 20, windowMs: 5000 } })
  const restarts = []
  h.onRestart((n) => restarts.push(n))
  assert.equal((await h.ready()).ok, true)
  assert.ok(await until(() => restarts.length >= 1))
  assert.ok(logs.some((m) => /too large|restarting it/.test(m)))
  assert.ok(spawns.length >= 2)
})

test('stop during back-off: no restart afterwards', async (t) => {
  const { h, logs, spawns } = helperFor(t, { FAKE_SIM_CRASH_AFTER_MS: '30' }, { backoffMs: [200] })
  void h.ready()
  assert.ok(await until(() => logs.some((m) => /restarting in/.test(m))))
  h.stop()
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(spawns.length, 1)
})

test('stop during a pending spawn kills the program', async (t) => {
  let release
  const gate = new Promise((r) => { release = r })
  const started = []
  const { h } = helperFor(t, {}, {
    spawn: async (cmd, args, opts) => {
      const p = await spawnCommand(cmd, args, opts)
      started.push(p)
      await gate
      return p
    }
  })
  void h.ready()
  assert.ok(await until(() => started.length === 1))
  h.stop()
  release()
  await started[0].done
  assert.equal(h.status().ok, false)
})

test('a request too large to encode fails with FAILED', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  await assert.rejects(h.request('list', { pad: 'x'.repeat(17 * 1024 * 1024) }), (err) => err.code === 'FAILED')
})

test('trek-sim missing → "not installed"; ready() tries again after the retry delay', async (t) => {
  let attempts = 0
  const { h } = helperFor(t, {}, {
    command: join(tmpdir(), 'no-such-dir-trek-sim', 'trek-sim'),
    args: [],
    retryAfterMs: 50,
    spawn: async (cmd, args, opts) => { attempts++; return spawnCommand(cmd, args, opts) }
  })
  const first = await h.ready()
  assert.equal(first.ok, false)
  assert.equal(first.problem, 'trek-sim is not installed (build it with npm run sim:build, or set TREK_SIM_PATH)')
  await h.ready()
  assert.equal(attempts, 1, 'not before the delay')
  await new Promise((r) => setTimeout(r, 80))
  assert.equal((await h.ready()).ok, false)
  assert.equal(attempts, 2)
})

test('hello ok: false → ready() tries again after the retry delay (Xcode installed meanwhile)', async (t) => {
  const env = { FAKE_SIM_HELLO: 'noxcode' }
  const { h, spawns } = helperFor(t, env, { retryAfterMs: 50 })
  assert.equal((await h.ready()).ok, false)
  delete env.FAKE_SIM_HELLO
  assert.equal((await h.ready()).ok, false, 'not before the delay')
  await new Promise((r) => setTimeout(r, 80))
  assert.equal((await h.ready()).ok, true)
  assert.equal(spawns.length, 2)
  const { devices } = await h.request('list', {})
  assert.equal(devices[0].udid, 'U1')
})

test('no retry once it gave up after repeated crashes', async (t) => {
  const { h, spawns } = helperFor(t, { FAKE_SIM_CRASH_AFTER_MS: '30' }, { retryAfterMs: 0 })
  void h.ready()
  assert.ok(await until(() => /stopped after 3 crashes/.test(h.status().problem ?? '')))
  const before = spawns.length
  assert.equal((await h.ready()).ok, false)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(spawns.length, before)
})

test('the fake, as trek-sim: a running streamId is BAD_STATE; shutting a device down ends its streams', async (t) => {
  const { h } = helperFor(t)
  await h.ready()
  const ended = []
  h.onEvent((e) => { if (e.event === 'streamEnded') ended.push(e.streamId) })
  await h.request('boot', { udid: 'U1' })
  await h.request('streamStart', { udid: 'U1', streamId: 7, scale: 0.5, fps: 30 })
  await assert.rejects(h.request('streamStart', { udid: 'U1', streamId: 7, scale: 0.5, fps: 30 }), (err) => err.code === 'BAD_STATE')
  await h.request('shutdown', { udid: 'U1' })
  assert.ok(await until(() => ended.includes(7)))
})
