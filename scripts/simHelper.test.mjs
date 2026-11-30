import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnCommand } from '../server/src/plugins/run.ts'
import { createHelper } from '../plugins/sim/server/helper.ts'
import { removeDir } from './testPlatform.mjs'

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
  t.after(() => removeDir(dir))
  const logs = []
  // POSIX won't run a non-executable .mjs directly (Task 1 finding): run the fake through Node.
  const h = createHelper({
    command: process.execPath,
    args: [FAKE],
    cwd: dir,
    spawn: (cmd, args, opts) => spawnCommand(cmd, args, { ...opts, env: { ...opts.env, ...env } }),
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    backoffMs: [10, 20, 40],
    crashLimit: { count: 3, windowMs: 2000 },
    ...more
  })
  t.after(() => h.stop())
  return { h, logs }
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
