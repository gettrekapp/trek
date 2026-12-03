// scripts/draftSaver.test.mjs — a Workflows page field's save rules (src/renderer/src/draftSaver.ts), with the save queue behind it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDraftSaver, createLostEdits, SAVE_DELAY_MS } from '../src/renderer/src/draftSaver.ts'
import { createSaveQueue } from '../src/renderer/src/workflowSaveQueue.ts'
import { withSettings } from '../src/renderer/src/workflows.ts'

const trigger = () => ({ id: 'trigger', kind: 'trigger.manual', position: { x: 0, y: 0 }, config: {} })
const end = () => ({ id: 'end', kind: 'logic.end', position: { x: 280, y: 0 }, config: {} })
const toEnd = () => ({ id: 'e1', from: { node: 'trigger', port: 'next' }, to: { node: 'end' } })
const wf = (id, over = {}) => ({ id, name: id.toUpperCase(), enabled: true, version: 1, inputs: [], nodes: [trigger(), end()], edges: [toEnd()], settings: { concurrency: 'skip' }, createdAt: 1, updatedAt: 1, ...over })
const coded = (code) => Object.assign(new Error(code), { code })
const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

function fakeTimers() {
  const pending = new Map()
  let next = 1
  return {
    set: (fn, ms) => {
      const h = next++
      pending.set(h, { fn, ms })
      return h
    },
    clear: (h) => pending.delete(h),
    /** Fires the one pending timer */
    fire() {
      assert.equal(pending.size, 1, 'one timer pending')
      const [[h, t]] = pending
      pending.delete(h)
      assert.equal(t.ms, SAVE_DELAY_MS)
      t.fn()
    },
    get size() {
      return pending.size
    }
  }
}

/** A field of workflow `a` through a real save queue; `send` held until released (auto: resolves at once) */
function setup({ auto = false, fail = null } = {}) {
  const store = new Map([['a', wf('a', { description: 'old' })]])
  const sent = []
  const held = []
  const send = (draft, expectedVersion) => {
    sent.push({ draft, expectedVersion })
    return new Promise((resolve, reject) => {
      const go = () => {
        const w = store.get(draft.id)
        if (fail) return reject(fail)
        if (w.version !== expectedVersion) return reject(coded('CONFLICT'))
        const next = { ...w, ...draft, version: w.version + 1 }
        if (!draft.description) delete next.description
        store.set(draft.id, next)
        resolve({ id: draft.id, version: next.version, problems: [] })
      }
      if (auto) go()
      else held.push(go)
    })
  }
  const queue = createSaveQueue({ latest: (id) => store.get(id), send })
  const lost = []
  const field = (key) => {
    const timers = fakeTimers()
    const saver = createDraftSaver({
      stored: () => store.get('a')[key],
      same: (a, b) => a === b,
      save: async (value) => {
        await queue.enqueue('a', (w) => withSettings(w, { [key]: value }))
      },
      errorText: (err) => (err.code === 'CONFLICT' ? 'conflict' : 'failed'),
      lost: (text, value, err) => lost.push({ text, value, code: err.code }),
      timers
    })
    return { saver, timers }
  }
  const release = async () => {
    await tick()
    held.shift()()
    await tick()
  }
  return { store, sent, held, field, release, lost }
}

test('a change shows at once and is saved after the pause; the edit stays until a commit', async () => {
  const t = setup({ auto: true })
  const { saver, timers } = t.field('name')
  saver.change('Typed')
  assert.deepEqual(saver.state().draft, { value: 'Typed' })
  assert.equal(t.sent.length, 0)
  timers.fire()
  await tick()
  assert.equal(t.sent.length, 1)
  assert.equal(t.store.get('a').name, 'Typed')
  assert.deepEqual(saver.state().draft, { value: 'Typed' }, 'a pause keeps the edit')
  saver.commit()
  await tick()
  assert.equal(saver.state().draft, null, 'the commit lets it follow the stored value')
  assert.equal(t.sent.length, 1, 'nothing new to send')
})

test('a change during a save on the wire is sent after it, against the new version', async () => {
  const t = setup()
  const { saver, timers } = t.field('name')
  saver.change('One')
  timers.fire()
  await tick()
  assert.equal(saver.state().saving, true)
  saver.change('Two')
  timers.fire()
  await tick()
  assert.equal(t.sent.length, 1, 'waits for the first')
  await t.release()
  assert.equal(t.sent.length, 2)
  assert.equal(t.sent[1].expectedVersion, 2)
  assert.equal(t.sent[1].draft.name, 'Two')
  await t.release()
  assert.equal(t.store.get('a').name, 'Two')
  assert.equal(saver.state().error, null)
})

test('a blur during the pause saves at once and drops the timer', async () => {
  const t = setup({ auto: true })
  const { saver, timers } = t.field('name')
  saver.change('Blurred')
  saver.commit()
  assert.equal(timers.size, 0)
  await tick()
  assert.equal(t.store.get('a').name, 'Blurred')
  assert.equal(saver.state().draft, null)
})

test('an edit the store already holds is not sent; one not ready waits, unsent', async () => {
  const t = setup({ auto: true })
  const { saver } = t.field('name')
  saver.change('A')
  saver.commit()
  await tick()
  assert.equal(t.sent.length, 0)
  assert.equal(saver.state().draft, null)
  const timers = { set: () => 0, clear: () => {} }
  const picky = createDraftSaver({
    stored: () => 'x',
    same: (a, b) => a === b,
    ready: (v) => v.length > 2,
    save: async () => t.sent.push('picky'),
    errorText: () => 'failed',
    lost: () => {},
    timers
  })
  picky.change('ab')
  picky.commit()
  await tick()
  assert.equal(t.sent.length, 0)
  assert.deepEqual(picky.state().draft, { value: 'ab' }, 'kept')
  picky.change('abc')
  picky.commit()
  await tick()
  assert.deepEqual(t.sent, ['picky'])
})

test('going away with an edit unsaved still saves it', async () => {
  const t = setup({ auto: true })
  const { saver, timers } = t.field('description')
  saver.change('new text')
  saver.dispose()
  assert.equal(timers.size, 0)
  await tick()
  assert.equal(t.store.get('a').description, 'new text')
  saver.change('ignored')
  await tick()
  assert.equal(t.sent.length, 1, 'a gone field takes no more edits')
})

test('two fields saving back to back both succeed', async () => {
  const t = setup()
  const name = t.field('name')
  const description = t.field('description')
  name.saver.change('Named')
  description.saver.change('described')
  // Both unsaved when the Settings tab goes away
  name.saver.dispose()
  description.saver.dispose()
  await t.release()
  await t.release()
  assert.deepEqual(t.sent.map((s) => s.expectedVersion), [1, 2])
  assert.equal(t.store.get('a').name, 'Named')
  assert.equal(t.store.get('a').description, 'described')
  assert.equal(t.store.get('a').version, 3)
  assert.deepEqual(t.lost, [])
})

test("a CONFLICT keeps the user's text with the error; the next edit sends again", async () => {
  // Another window saved first and this window's mirror had not seen it yet: the server refuses
  const t = setup({ auto: true, fail: coded('CONFLICT') })
  const { saver } = t.field('name')
  saver.change('Mine')
  saver.commit()
  await tick()
  assert.deepEqual(saver.state().draft, { value: 'Mine' })
  assert.equal(saver.state().error, 'conflict')
  assert.equal(saver.state().saving, false)
  assert.deepEqual(t.lost, [], 'shown on the field, not reported')
  saver.change('Mine!')
  assert.equal(saver.state().error, null, 'typing clears it')
  saver.commit()
  await tick()
  assert.equal(t.sent.length, 2)
})

test('a save that fails after the field went away is reported, with the lost value', async () => {
  const t = setup({ fail: coded('NOT_CONNECTED') })
  const { saver } = t.field('name')
  saver.change('Lost words')
  saver.dispose()
  await t.release()
  assert.deepEqual(t.lost, [{ text: 'failed', value: 'Lost words', code: 'NOT_CONNECTED' }])
})

test('subscribers hear each state change; a re-attached saver (StrictMode) works again', async () => {
  const t = setup({ auto: true })
  const { saver, timers } = t.field('name')
  let heard = 0
  const off = saver.subscribe(() => heard++)
  saver.dispose()
  saver.attach()
  saver.change('Back')
  assert.ok(heard >= 1)
  timers.fire()
  await tick()
  assert.equal(t.store.get('a').name, 'Back')
  off()
})

/** The window's lost-edit dialogs, with the tick held until `flush` */
function lostDialogs() {
  const shown = []
  const deferred = []
  const edits = createLostEdits({ show: (title, message) => shown.push({ title, message }), defer: (fn) => deferred.push(fn) })
  const flush = () => {
    while (deferred.length > 0) deferred.shift()()
  }
  return { shown, edits, flush }
}

test("several fields' saves lost together make one dialog per workflow, listing each edit", async () => {
  const t = setup({ fail: coded('NOT_CONNECTED') })
  const d = lostDialogs()
  const names = { name: 'Name', description: 'Description' }
  const fieldTo = (key) => {
    const saver = createDraftSaver({
      stored: () => t.store.get('a')[key],
      same: (a, b) => a === b,
      save: async (value) => {
        await createSaveQueue({ latest: (id) => t.store.get(id), send: () => Promise.reject(coded('NOT_CONNECTED')) }).enqueue('a', (w) => withSettings(w, { [key]: value }))
      },
      errorText: () => 'Not saved: the connection dropped',
      lost: (text, value, err) => d.edits.add('a', { workflow: 'A', field: names[key], text, value, err })
    })
    return saver
  }
  const name = fieldTo('name')
  const description = fieldTo('description')
  name.change('Renamed')
  description.change('Described')
  name.dispose()
  description.dispose()
  await tick()
  d.edits.add('b', { workflow: 'B', field: 'Name', text: 'Not saved: the connection dropped', value: 'Other', err: coded('NOT_CONNECTED') })
  assert.equal(d.shown.length, 0, 'not before the tick ends')
  d.flush()
  assert.equal(d.shown.length, 2, 'one per workflow')
  assert.equal(d.shown[0].title, 'Workflow edits were not saved')
  assert.equal(d.shown[0].message, 'Not saved: the connection dropped\n\nIn A:\nName: Renamed\nDescription: Described')
  assert.equal(d.shown[1].title, 'A workflow edit was not saved')
  assert.equal(d.shown[1].message, 'Not saved: the connection dropped\n\nIn B:\nName: Other')
  d.edits.add('a', { workflow: 'A', field: 'Inputs', text: 'failed', value: [{ key: 'x' }], err: coded('INTERNAL') })
  d.flush()
  assert.equal(d.shown.length, 3, 'a later tick has its own dialog')
  assert.equal(d.shown[2].message, 'failed\n\nIn A:\nInputs', 'a value that is not text is named, not shown')
})

test('a save refused because the workflow was deleted elsewhere shows no dialog', async () => {
  const t = setup({ auto: true })
  const d = lostDialogs()
  const queue = createSaveQueue({ latest: (id) => t.store.get(id), send: () => Promise.reject(new Error('unused')) })
  const saver = createDraftSaver({
    stored: () => 'A',
    same: (a, b) => a === b,
    save: async (value) => {
      await queue.enqueue('a', (w) => withSettings(w, { name: value }))
    },
    errorText: () => 'The workflow was deleted',
    lost: (text, value, err) => d.edits.add('a', { workflow: 'A', field: 'Name', text, value, err })
  })
  saver.change('Renamed')
  t.store.delete('a')
  saver.dispose()
  await tick()
  d.flush()
  assert.deepEqual(d.shown, [], 'the queue says NOT_FOUND: the workflow is gone')
  // The server's NOT_FOUND (deleted between the read and the save) the same
  d.edits.add('a', { workflow: 'A', field: 'Name', text: 'gone', value: 'X', err: coded('NOT_FOUND') })
  d.flush()
  assert.deepEqual(d.shown, [])
})
