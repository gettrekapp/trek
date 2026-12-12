// scripts/featureLoads.test.mjs — the window's loaded feature plugins (installable feature
// plugins 0b): loads follow the list and the allowed hashes; snapshots are stable.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createFeatureLoads } from '../src/renderer/src/plugins/featureLoads.ts'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const f = (id, clientSha256 = A) => ({ id, version: '1.0.0', name: id, description: '', contract: 1, clientSha256 })
const settle = () => new Promise((r) => setImmediate(r))

function harness() {
  const calls = []
  const loads = createFeatureLoads({
    load: async (feature, allowed) => {
      calls.push(`${feature.id}@${allowed}`)
      return feature.id === 'bad' ? { kind: 'failed', reason: 'nope' } : { kind: 'loaded', plugin: { manifest: { id: feature.id, version: feature.version } } }
    }
  })
  let heard = 0
  loads.subscribe(() => heard++)
  return { loads, calls, heard: () => heard }
}

test('loads only allowed features, publishes them in list order, and reports failures', async () => {
  const { loads, calls, heard } = harness()
  const backend = {}
  loads.sync(backend, [f('one'), f('two'), f('bad'), f('srv', undefined)], { one: A, bad: A, two: B })
  assert.deepEqual(loads.states(), { one: { kind: 'loading' }, bad: { kind: 'loading' } })
  await settle()
  assert.deepEqual(calls, ['one@' + A, 'bad@' + A])
  assert.deepEqual(loads.plugins().map((p) => p.manifest.id), ['one'])
  assert.deepEqual(loads.states().bad, { kind: 'failed', reason: 'nope' })
  assert.ok(heard() >= 1)
})

test('the same inputs do not load again, and the snapshot stays the same array', async () => {
  const { loads, calls } = harness()
  const backend = {}
  loads.sync(backend, [f('one')], { one: A })
  await settle()
  const first = loads.plugins()
  loads.sync(backend, [f('one')], { one: A })
  await settle()
  assert.equal(calls.length, 1)
  assert.equal(loads.plugins(), first)
})

test('another hash, a disallowed or removed feature, or another backend drops what was loaded', async () => {
  const { loads, calls } = harness()
  const backend = {}
  loads.sync(backend, [f('one')], { one: A })
  await settle()
  loads.sync(backend, [f('one', B)], { one: B })
  await settle()
  assert.deepEqual(calls, ['one@' + A, 'one@' + B])
  loads.sync(backend, [f('one', B)], {})
  assert.deepEqual(loads.plugins(), [])
  loads.sync(backend, [f('one', B)], { one: B })
  await settle()
  loads.sync({}, [], {})
  assert.deepEqual(loads.plugins(), [])
  assert.deepEqual(loads.states(), {})
})

test('a manifest-only change (same bundle hash and version) loads again', async () => {
  const { loads, calls } = harness()
  const backend = {}
  const M1 = '1'.repeat(64)
  const M2 = '2'.repeat(64)
  loads.sync(backend, [{ ...f('one'), manifestSha256: M1 }], { one: A })
  await settle()
  const first = loads.plugins()[0]
  loads.sync(backend, [{ ...f('one'), manifestSha256: M1 }], { one: A })
  await settle()
  assert.equal(calls.length, 1, 'the same manifest hash: no reload')
  loads.sync(backend, [{ ...f('one'), manifestSha256: M2 }], { one: A })
  await settle()
  assert.equal(calls.length, 2)
  assert.notEqual(loads.plugins()[0], first)
})

test('a load that settles after its inputs changed is dropped', async () => {
  let release
  const loads = createFeatureLoads({ load: () => new Promise((r) => (release = r)) })
  const backend = {}
  loads.sync(backend, [f('one')], { one: A })
  loads.sync(backend, [], {})
  release({ kind: 'loaded', plugin: { manifest: { id: 'one', version: '1.0.0' } } })
  await settle()
  assert.deepEqual(loads.plugins(), [])
})

test('retry loads a failed feature again', async () => {
  const { loads, calls } = harness()
  const backend = {}
  loads.sync(backend, [f('bad')], { bad: A })
  await settle()
  loads.retry('bad')
  await settle()
  assert.equal(calls.length, 2)
})

test('a stale result is loaded again by the next sync with the same inputs', async () => {
  let n = 0
  const loads = createFeatureLoads({
    load: async (feature) => (++n === 1 ? { kind: 'stale' } : { kind: 'loaded', plugin: { manifest: { id: feature.id, version: feature.version } } })
  })
  const backend = {}
  loads.sync(backend, [f('one')], { one: A })
  await settle()
  assert.deepEqual(loads.states().one, { kind: 'stale' })
  loads.sync(backend, [f('one')], { one: A })
  await settle()
  assert.equal(n, 2)
  assert.deepEqual(loads.plugins().map((p) => p.manifest.id), ['one'])
})

test('a listener that throws does not stop the others hearing', async () => {
  const { loads } = harness()
  const origError = console.error
  console.error = () => {}
  try {
    let heard = 0
    loads.subscribe(() => {
      throw new Error('boom')
    })
    loads.subscribe(() => heard++)
    loads.sync({}, [f('one')], { one: A })
    await settle()
    assert.ok(heard >= 1)
    assert.deepEqual(loads.plugins().map((p) => p.manifest.id), ['one'])
  } finally {
    console.error = origError
  }
})

test('a backend switch mid-load drops the late settle of the old backend', async () => {
  const releases = []
  const loads = createFeatureLoads({ load: () => new Promise((r) => releases.push(r)) })
  const plugin = (name) => ({ kind: 'loaded', plugin: { manifest: { id: 'one', version: '1.0.0', name } } })
  loads.sync({}, [f('one')], { one: A })
  loads.sync({}, [f('one')], { one: A })
  assert.equal(releases.length, 2)
  releases[0](plugin('from A'))
  await settle()
  assert.deepEqual(loads.plugins(), [])
  releases[1](plugin('from B'))
  await settle()
  assert.deepEqual(loads.plugins().map((p) => p.manifest.name), ['from B'])
})
