// scripts/workflowSaveQueue.test.mjs — one save at a time per workflow, each built from the newest stored workflow (src/renderer/src/workflowSaveQueue.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSaveQueue } from '../src/renderer/src/workflowSaveQueue.ts'
import { withSettings } from '../src/renderer/src/workflows.ts'

const trigger = () => ({ id: 'trigger', kind: 'trigger.manual', position: { x: 0, y: 0 }, config: {} })
const end = () => ({ id: 'end', kind: 'logic.end', position: { x: 280, y: 0 }, config: {} })
const toEnd = () => ({ id: 'e1', from: { node: 'trigger', port: 'next' }, to: { node: 'end' } })
const wf = (id, over = {}) => ({ id, name: id.toUpperCase(), enabled: true, version: 1, inputs: [], nodes: [trigger(), end()], edges: [toEnd()], settings: { concurrency: 'skip' }, createdAt: 1, updatedAt: 1, ...over })
const coded = (code) => Object.assign(new Error(code), { code })
const tick = () => new Promise((r) => setImmediate(r))

/**
 * A fake store and server: `send` checks the version like workflow.save, holds the call until
 * `release()`, then stores the draft with the version bumped (the mirror holds it on resolve).
 */
function fakeServer(initial) {
  const store = new Map(initial.map((w) => [w.id, w]))
  const sent = []
  const held = []
  const send = (draft, expectedVersion) => {
    sent.push({ draft, expectedVersion })
    return new Promise((resolve, reject) =>
      held.push(() => {
        const w = store.get(draft.id)
        if (w.version !== expectedVersion) return reject(coded('CONFLICT'))
        const next = { ...w, ...draft, version: w.version + 1 }
        store.set(draft.id, next)
        resolve({ id: draft.id, version: next.version, problems: [] })
      })
    )
  }
  const release = async () => {
    await tick()
    held.shift()()
    await tick()
  }
  return { store, sent, held, send, release, latest: (id) => store.get(id) }
}

test('jobs of one workflow go one after another, each built from and sent against the newest stored workflow', async () => {
  const s = fakeServer([wf('a')])
  const q = createSaveQueue({ latest: s.latest, send: s.send })
  const one = q.enqueue('a', (w) => withSettings(w, { name: 'One' }))
  const two = q.enqueue('a', (w) => withSettings(w, { enabled: false }))
  await tick()
  assert.equal(s.sent.length, 1, 'the second waits for the first')
  await s.release()
  assert.equal(s.sent.length, 2)
  assert.equal(s.sent[1].expectedVersion, 2, "the first save's version")
  assert.equal(s.sent[1].draft.name, 'One', "built from the content the first save left")
  await s.release()
  const [r1, r2] = await Promise.all([one, two])
  assert.equal(r1.sent, true)
  assert.equal(r1.result.version, 2)
  assert.equal(r1.from.version, 1, 'the workflow it was built from')
  assert.equal(r2.result.version, 3)
  assert.equal(s.store.get('a').name, 'One')
  assert.equal(s.store.get('a').enabled, false)
})

test('a job that changes nothing, or whose build says null, is not sent', async () => {
  const s = fakeServer([wf('a')])
  const q = createSaveQueue({ latest: s.latest, send: s.send })
  assert.deepEqual(await q.enqueue('a', (w) => withSettings(w, { name: 'A' })), { sent: false })
  assert.deepEqual(await q.enqueue('a', () => null), { sent: false })
  assert.equal(s.sent.length, 0)
})

test('a failed job rejects and the next one still goes; another workflow does not wait', async () => {
  const s = fakeServer([wf('a'), wf('b')])
  const q = createSaveQueue({ latest: s.latest, send: s.send })
  const bad = q.enqueue('a', (w) => withSettings(w, { name: 'X' }))
  const next = q.enqueue('a', (w) => withSettings(w, { name: 'Y' }))
  const other = q.enqueue('b', (w) => withSettings(w, { name: 'Z' }))
  await tick()
  assert.equal(s.sent.length, 2, "a and b each have one on the wire")
  // Another window saves a first: the stored version moves under the first job
  s.store.set('a', { ...s.store.get('a'), version: 5 })
  await s.release()
  await assert.rejects(bad, { code: 'CONFLICT' })
  await s.release()
  await s.release()
  assert.equal((await other).result.version, 2)
  assert.equal((await next).result.version, 6, 'sent against the newest version')
})

test('a workflow that is gone rejects NOT_FOUND, unsent', async () => {
  const s = fakeServer([])
  const q = createSaveQueue({ latest: s.latest, send: s.send })
  await assert.rejects(q.enqueue('a', (w) => withSettings(w, { name: 'X' })), { code: 'NOT_FOUND' })
  assert.equal(s.sent.length, 0)
})
