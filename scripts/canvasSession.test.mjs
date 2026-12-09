// scripts/canvasSession.test.mjs — the Editor tab's graph: edits, undo/redo, saves, clashes (src/renderer/src/canvasSession.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { CLASH_TEXT, COALESCE_MS, HISTORY_LIMIT, createCanvasSession, editorShortcut, saveStateText } from '../src/renderer/src/canvasSession.ts'
import { SAVE_DELAY_MS } from '../src/renderer/src/draftSaver.ts'
import { replaceTrigger, setConfig } from '../src/renderer/src/workflowGraph.ts'

const tick = () => new Promise((r) => setImmediate(r))
const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const g0 = () => ({ nodes: [node('trigger', 'trigger.manual'), node('end', 'logic.end')], edges: [{ id: 'trigger-next', from: { node: 'trigger', port: 'next' }, to: { node: 'end' } }] })
const withOutcome = (g, outcome) => setConfig(g, 'end', { outcome })

/** A session on a fake store and queue: `server` is the stored graph; a save lands in it and tells the session (the mirror) */
function harness({ failWith = null, normalize = null, pickFirst = false } = {}) {
  const pending = []
  const timers = {
    set: (fn, ms) => {
      const h = { fn, ms }
      pending.push(h)
      return h
    },
    clear: (h) => {
      const i = pending.indexOf(h)
      if (i >= 0) pending.splice(i, 1)
    }
  }
  let clock = 0
  const h = {
    server: g0(),
    saves: [],
    lost: [],
    fail: failWith,
    gate: null, // a promise a save waits on (set before fire) to hold it in flight
    fire() {
      const due = pending.splice(0)
      for (const t of due) t.fn()
    },
    pendingDelays: () => pending.map((t) => t.ms),
    advance(ms) {
      clock += ms
    }
  }
  h.session = createCanvasSession({
    stored: () => (h.server ? structuredClone(h.server) : undefined),
    save: async (pick) => {
      if (pickFirst) {
        // The save reaches the server at once but its answer (and the mirror) comes later
        const g = pick(structuredClone(h.server))
        if (!g) return { sent: false }
        h.saves.push(g)
        h.server = structuredClone(g)
        await h.gate
        return { sent: true }
      }
      if (h.gate) await h.gate
      await tick()
      if (h.fail) throw h.fail
      const g = pick(structuredClone(h.server))
      if (!g || JSON.stringify(g) === JSON.stringify(h.server)) return { sent: false }
      h.saves.push(g)
      h.server = normalize ? normalize(structuredClone(g)) : structuredClone(g)
      h.session.storedChanged()
      return { sent: true }
    },
    errorText: (err) => `failed: ${err.message}`,
    lost: (text, err) => h.lost.push({ text, err }),
    timers,
    now: () => clock
  })
  return h
}

test('an edit shows at once and is saved SAVE_DELAY_MS later; then nothing is dirty', async () => {
  const h = harness()
  const s = h.session
  assert.equal(s.state().dirty, false)
  s.change(withOutcome(s.state().graph, 'failed'))
  assert.equal(s.state().graph.nodes[1].config.outcome, 'failed')
  assert.equal(s.state().dirty, true)
  assert.deepEqual(h.pendingDelays(), [SAVE_DELAY_MS])
  h.fire()
  await tick()
  await tick()
  assert.equal(h.saves.length, 1)
  assert.equal(h.server.nodes[1].config.outcome, 'failed')
  assert.deepEqual([s.state().dirty, s.state().saving, s.state().error], [false, false, null])
})

test('an edit equal to the graph shown changes nothing', () => {
  const h = harness()
  h.session.change(g0())
  assert.equal(h.session.state().canUndo, false)
  assert.deepEqual(h.pendingDelays(), [])
})

test('undo and redo step through the edits and save the result', async () => {
  const h = harness()
  const s = h.session
  s.change(withOutcome(s.state().graph, 'failed'))
  s.change(withOutcome(s.state().graph, 'succeeded'))
  assert.equal(s.state().canUndo, true)
  s.undo()
  assert.equal(s.state().graph.nodes[1].config.outcome, 'failed')
  assert.equal(s.state().canRedo, true)
  s.undo()
  assert.deepEqual(s.state().graph, g0())
  assert.equal(s.state().dirty, false)
  s.redo()
  assert.equal(s.state().graph.nodes[1].config.outcome, 'failed')
  h.fire()
  await tick()
  await tick()
  assert.equal(h.server.nodes[1].config.outcome, 'failed')
  // A new edit forgets the redo
  s.change(withOutcome(s.state().graph, 'x'))
  assert.equal(s.state().canRedo, false)
})

test('edits with one coalesce key within COALESCE_MS are one undo step', () => {
  const h = harness()
  const s = h.session
  s.change(setConfig(s.state().graph, 'end', { note: 'a' }), 'end.note')
  h.advance(COALESCE_MS - 1)
  s.change(setConfig(s.state().graph, 'end', { note: 'ab' }), 'end.note')
  h.advance(COALESCE_MS + 1)
  s.change(setConfig(s.state().graph, 'end', { note: 'abc' }), 'end.note')
  s.change(setConfig(s.state().graph, 'end', { other: 1 }), 'end.other')
  s.undo()
  assert.equal(s.state().graph.nodes[1].config.note, 'abc')
  s.undo()
  assert.equal(s.state().graph.nodes[1].config.note, 'ab')
  s.undo()
  assert.deepEqual(s.state().graph, g0())
  assert.equal(s.state().canUndo, false)
})

test('held edits with one key are one undo step however far apart; a new key or an undo starts another', () => {
  const h = harness()
  const s = h.session
  s.change(setConfig(s.state().graph, 'end', { note: 'a' }), 'note:n1:1', true)
  h.advance(COALESCE_MS * 5)
  s.change(setConfig(s.state().graph, 'end', { note: 'ab' }), 'note:n1:1', true)
  h.advance(COALESCE_MS * 5)
  s.change(setConfig(s.state().graph, 'end', { note: 'abc' }), 'note:n1:1', true)
  // The next edit session of the same note: a new key
  s.change(setConfig(s.state().graph, 'end', { note: 'abcd' }), 'note:n1:2', true)
  s.undo()
  assert.equal(s.state().graph.nodes[1].config.note, 'abc')
  s.undo()
  assert.deepEqual(s.state().graph, g0())
  assert.equal(s.state().canUndo, false)
  // After an undo the same key starts a new step
  s.change(setConfig(s.state().graph, 'end', { note: 'x' }), 'note:n1:3', true)
  s.undo()
  s.redo()
  s.change(setConfig(s.state().graph, 'end', { note: 'xy' }), 'note:n1:3', true)
  s.undo()
  assert.equal(s.state().graph.nodes[1].config.note, 'x')
})

test('Replace trigger is one edit: one undo brings the old trigger back, with its settings and its connection', () => {
  const h = harness()
  const s = h.session
  s.change(setConfig(s.state().graph, 'trigger', { allowNoWorktree: true }))
  const before = s.state().graph
  const swapped = replaceTrigger(before, 'trigger.schedule', { repositoryIds: [], tagIds: [], timeZone: 'UTC' })
  s.change(swapped.graph)
  assert.equal(s.state().graph.nodes[0].kind, 'trigger.schedule')
  assert.deepEqual(s.state().graph.edges, before.edges)
  s.undo()
  assert.deepEqual(s.state().graph, before)
  s.undo()
  assert.deepEqual(s.state().graph, g0())
  assert.equal(s.state().canUndo, false)
})

test(`undo keeps at most ${HISTORY_LIMIT} steps`, () => {
  const h = harness()
  const s = h.session
  for (let i = 0; i <= HISTORY_LIMIT + 5; i++) s.change(setConfig(s.state().graph, 'end', { n: i }))
  let undos = 0
  while (s.state().canUndo) {
    s.undo()
    undos++
  }
  assert.equal(undos, HISTORY_LIMIT)
})

test('the stored graph changing elsewhere with no unsaved edit is taken, and undo forgets the earlier edits', async () => {
  const h = harness()
  const s = h.session
  s.change(withOutcome(s.state().graph, 'failed'))
  h.fire()
  await tick()
  await tick()
  h.server = withOutcome(h.server, 'succeeded')
  s.storedChanged()
  assert.equal(s.state().graph.nodes[1].config.outcome, 'succeeded')
  assert.deepEqual([s.state().dirty, s.state().clash, s.state().canUndo], [false, false, false])
})

test('a change elsewhere while an edit is unsaved is a clash: nothing saves until Keep mine or Use theirs', async () => {
  const h = harness()
  const s = h.session
  s.change(withOutcome(s.state().graph, 'mine'))
  h.server = withOutcome(h.server, 'theirs')
  s.storedChanged()
  assert.equal(s.state().clash, true)
  assert.deepEqual(h.pendingDelays(), [])
  s.change(setConfig(s.state().graph, 'end', { more: true }))
  h.fire()
  await tick()
  await tick()
  assert.equal(h.saves.length, 0)
  s.keepMine()
  await tick()
  await tick()
  assert.equal(s.state().clash, false)
  assert.deepEqual(h.server.nodes[1].config, { outcome: 'mine', more: true })

  s.change(withOutcome(s.state().graph, 'mine again'))
  h.server = withOutcome(h.server, 'theirs again')
  s.storedChanged()
  assert.equal(s.state().clash, true)
  s.takeTheirs()
  assert.equal(s.state().graph.nodes[1].config.outcome, 'theirs again')
  assert.deepEqual([s.state().clash, s.state().dirty, s.state().canUndo], [false, false, false])
})

test('a change elsewhere the window had not seen when the save was built is a clash, not an overwrite', async () => {
  const h = harness()
  const s = h.session
  s.change(withOutcome(s.state().graph, 'mine'))
  h.server = withOutcome(h.server, 'theirs') // not told yet
  h.fire()
  await tick()
  await tick()
  assert.equal(h.saves.length, 0)
  assert.equal(s.state().clash, true)
  assert.equal(h.server.nodes[1].config.outcome, 'theirs')
})

test('a save that lands while more was edited keeps the newer edit and saves it next', async () => {
  const h = harness()
  const s = h.session
  s.change(withOutcome(s.state().graph, 'one'))
  h.fire()
  s.change(withOutcome(s.state().graph, 'two'))
  await tick()
  await tick()
  assert.equal(h.server.nodes[1].config.outcome, 'one')
  assert.equal(s.state().clash, false)
  assert.equal(s.state().graph.nodes[1].config.outcome, 'two')
  assert.equal(s.state().dirty, true)
  h.fire()
  await tick()
  await tick()
  assert.equal(h.server.nodes[1].config.outcome, 'two')
  assert.equal(s.state().dirty, false)
})

test('a failed save keeps the edit with its error; the next edit tries again', async () => {
  const h = harness({ failWith: new Error('offline') })
  const s = h.session
  s.change(withOutcome(s.state().graph, 'failed'))
  h.fire()
  await tick()
  await tick()
  assert.equal(s.state().error, 'failed: offline')
  assert.equal(s.state().dirty, true)
  h.fail = null
  s.change(withOutcome(s.state().graph, 'again'))
  assert.equal(s.state().error, null)
  h.fire()
  await tick()
  await tick()
  assert.equal(h.server.nodes[1].config.outcome, 'again')
})

test('dispose saves an unsaved edit; a failure or a clash then goes to lost', async () => {
  const ok = harness()
  ok.session.change(withOutcome(ok.session.state().graph, 'kept'))
  ok.session.dispose()
  await tick()
  await tick()
  assert.equal(ok.server.nodes[1].config.outcome, 'kept')
  // Later edits are ignored
  ok.session.change(withOutcome(ok.session.state().graph, 'ignored'))
  assert.equal(ok.session.state().graph.nodes[1].config.outcome, 'kept')

  const bad = harness({ failWith: new Error('offline') })
  bad.session.change(withOutcome(bad.session.state().graph, 'x'))
  bad.session.dispose()
  await tick()
  await tick()
  assert.deepEqual(bad.lost.map((l) => l.text), ['failed: offline'])

  const clash = harness()
  clash.session.change(withOutcome(clash.session.state().graph, 'mine'))
  clash.server = withOutcome(clash.server, 'theirs')
  clash.session.storedChanged()
  clash.session.dispose()
  await tick()
  assert.deepEqual(clash.lost.map((l) => l.text), [CLASH_TEXT])
})

test('attach after dispose (StrictMode) takes edits again; a commit saves at once', async () => {
  const h = harness()
  h.session.dispose()
  h.session.attach()
  h.session.change(withOutcome(h.session.state().graph, 'now'))
  h.session.commit()
  await tick()
  await tick()
  assert.equal(h.server.nodes[1].config.outcome, 'now')
  assert.deepEqual(h.pendingDelays(), [])
})

test('subscribers hear every change', () => {
  const h = harness()
  let heard = 0
  const off = h.session.subscribe(() => heard++)
  h.session.change(withOutcome(h.session.state().graph, 'a'))
  off()
  h.session.change(withOutcome(h.session.state().graph, 'b'))
  assert.equal(heard, 1)
})

test('the server storing a normalized copy of a save (keys reordered, onError fail dropped) is not a clash', async () => {
  const normalize = (g) => ({
    nodes: g.nodes.map((n) => ({ config: Object.fromEntries(Object.entries(n.config).reverse()), position: n.position, kind: n.kind, id: n.id })),
    edges: g.edges
  })
  const h = harness({ normalize })
  const s = h.session
  const g = setConfig(setConfig(s.state().graph, 'end', { a: 1 }), 'end', { b: 2 })
  s.change({ ...g, nodes: g.nodes.map((n) => (n.id === 'end' ? { ...n, onError: 'fail' } : n)) })
  h.fire()
  await tick()
  await tick()
  assert.equal(h.saves.length, 1)
  assert.equal(s.state().clash, false)
  assert.equal(s.state().dirty, false)
})

const settle = async () => {
  for (let i = 0; i < 8; i++) await tick()
}
const gated = (h) => {
  let open
  h.gate = new Promise((r) => (open = r))
  return open
}

test('undoing back to the old graph while its save is in flight still saves it', async () => {
  const h = harness()
  const s = h.session
  const open = gated(h)
  s.change(withOutcome(s.state().graph, 'failed'))
  h.fire() // the save of the edit goes out
  s.undo() // the canvas is back at the stored graph the edit was made on: not dirty, nothing scheduled
  assert.equal(s.state().dirty, false)
  open()
  await settle()
  assert.equal(h.server.nodes[1].config.outcome, 'failed')
  assert.equal(s.state().dirty, true)
  assert.deepEqual(h.pendingDelays(), [SAVE_DELAY_MS])
  h.fire()
  await settle()
  assert.equal(h.server.nodes[1].config.outcome, undefined)
  assert.equal(s.state().dirty, false)
})

test('Keep mine while a save is in flight: the retry saves over theirs, with no second banner', async () => {
  const h = harness()
  const s = h.session
  const open = gated(h)
  s.change(withOutcome(s.state().graph, 'mine'))
  h.fire()
  h.server = withOutcome(h.server, 'theirs')
  s.storedChanged()
  assert.equal(s.state().clash, true)
  s.keepMine()
  open()
  await settle()
  h.fire()
  await settle()
  assert.equal(h.server.nodes[1].config.outcome, 'mine')
  assert.deepEqual([s.state().clash, s.state().dirty, s.state().error], [false, false, null])
})

test('Keep mine while a save is in flight whose answer comes after theirs: ours is saved over theirs', async () => {
  const h = harness({ pickFirst: true })
  const s = h.session
  const open = gated(h)
  s.change(withOutcome(s.state().graph, 'mine'))
  h.fire()
  await tick()
  assert.equal(h.server.nodes[1].config.outcome, 'mine')
  h.server = withOutcome(h.server, 'theirs') // made on top of ours
  s.storedChanged()
  assert.equal(s.state().clash, true)
  s.keepMine()
  open()
  await settle()
  h.fire()
  await settle()
  assert.equal(h.server.nodes[1].config.outcome, 'mine')
  assert.deepEqual([s.state().clash, s.state().dirty], [false, false])
})

test('a clash ends when the stored graph goes back to what the edit was made on', async () => {
  const h = harness()
  const s = h.session
  s.change(withOutcome(s.state().graph, 'mine'))
  h.server = withOutcome(h.server, 'theirs')
  s.storedChanged()
  assert.equal(s.state().clash, true)
  h.server = g0()
  s.storedChanged()
  assert.equal(s.state().clash, false)
  assert.deepEqual(h.pendingDelays(), [SAVE_DELAY_MS])
  h.fire()
  await settle()
  assert.equal(h.server.nodes[1].config.outcome, 'mine')
})

test('a clash ends when an edit makes the canvas the stored graph', () => {
  const h = harness()
  const s = h.session
  s.change(withOutcome(s.state().graph, 'mine'))
  h.server = withOutcome(h.server, 'theirs')
  s.storedChanged()
  assert.equal(s.state().clash, true)
  s.change(withOutcome(s.state().graph, 'theirs'))
  assert.deepEqual([s.state().clash, s.state().dirty], [false, false])
  assert.deepEqual(h.pendingDelays(), [])
})

test('Keep mine forgets undo and redo: undo cannot restore graphs from before the clash', async () => {
  const h = harness()
  const s = h.session
  s.change(withOutcome(s.state().graph, 'one'))
  s.change(withOutcome(s.state().graph, 'two'))
  s.undo()
  assert.deepEqual([s.state().canUndo, s.state().canRedo], [true, true])
  h.server = withOutcome(h.server, 'theirs')
  s.storedChanged()
  s.keepMine()
  assert.deepEqual([s.state().canUndo, s.state().canRedo], [false, false])
  await settle()
  assert.equal(h.server.nodes[1].config.outcome, 'one')
})

test('dispose while a save is in flight: the save finishes, an edit made meanwhile is saved too', async () => {
  const h = harness()
  const s = h.session
  const open = gated(h)
  s.change(withOutcome(s.state().graph, 'one'))
  h.fire()
  s.dispose()
  open()
  await settle()
  assert.equal(h.server.nodes[1].config.outcome, 'one')
  assert.deepEqual(h.lost, [])
  assert.equal(h.saves.length, 1)
})

test('a clash that ends without Keep mine also forgets the history before it', () => {
  // The canvas comes to equal the stored graph
  const a = harness()
  a.session.change(withOutcome(a.session.state().graph, 'one'))
  a.session.change(withOutcome(a.session.state().graph, 'mine'))
  a.server = withOutcome(a.server, 'theirs')
  a.session.storedChanged()
  assert.equal(a.session.state().clash, true)
  a.session.change(withOutcome(a.session.state().graph, 'theirs'))
  assert.deepEqual([a.session.state().clash, a.session.state().canUndo, a.session.state().canRedo], [false, false, false])
  // The stored graph goes back to what the edit was made on
  const b = harness()
  b.session.change(withOutcome(b.session.state().graph, 'one'))
  b.session.change(withOutcome(b.session.state().graph, 'mine'))
  b.server = withOutcome(b.server, 'theirs')
  b.session.storedChanged()
  b.server = g0()
  b.session.storedChanged()
  assert.deepEqual([b.session.state().clash, b.session.state().canUndo], [false, false])
})

test('saveStateText: what the Editor bar says', () => {
  const s = { dirty: false, saving: false, clash: false }
  assert.equal(saveStateText(s, true), 'Not connected: changes can’t be saved')
  assert.equal(saveStateText({ ...s, saving: true }, false), 'Saving…')
  assert.equal(saveStateText({ ...s, dirty: true, clash: true }, false), 'Not saved: changed elsewhere')
  assert.equal(saveStateText({ ...s, dirty: true }, false), 'Unsaved changes')
  assert.equal(saveStateText(s, false), 'All changes saved')
})

test('editorShortcut: Cmd/Ctrl+Z undoes, with Shift (or Ctrl+Y) redoes; nothing else', () => {
  const k = (key, mods = {}) => ({ key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...mods })
  assert.equal(editorShortcut(k('z', { metaKey: true })), 'undo')
  assert.equal(editorShortcut(k('z', { ctrlKey: true })), 'undo')
  assert.equal(editorShortcut(k('Z', { metaKey: true, shiftKey: true })), 'redo')
  assert.equal(editorShortcut(k('y', { ctrlKey: true })), 'redo')
  assert.equal(editorShortcut(k('y', { metaKey: true })), null)
  assert.equal(editorShortcut(k('z')), null)
  assert.equal(editorShortcut(k('z', { metaKey: true, altKey: true })), null)
})
