// scripts/serverWorkflowModel.test.mjs — workflows' input checks and list mutations (server/src/workflows/model.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkWorkflowInput, saveWorkflow, deleteWorkflow } from '../server/src/workflows/model.ts'
import { MAX_WORKFLOWS } from '../src/shared/model/workflows.ts'

const T0 = 1_000
const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const draft = (over = {}) => ({
  name: 'Ship it', enabled: true, inputs: [], settings: { concurrency: 'skip' },
  nodes: [node('t', 'trigger.manual'), node('end', 'logic.end')],
  edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }],
  ...over
})
const code = (fn) => { try { fn(); return 'ok' } catch (err) { return `${err.code}: ${err.message}` } }
let n = 0
const newId = () => `w${++n}`

test('checkWorkflowInput: takes a valid draft, trimming the name', () => {
  const d = checkWorkflowInput(draft({ name: '  Ship it ', description: '' }))
  assert.equal(d.name, 'Ship it')
  assert.equal(d.description, undefined)
})

test('checkWorkflowInput: refuses bad shapes', () => {
  assert.equal(code(() => checkWorkflowInput(draft({ name: '' }))), 'BAD_REQUEST: name must be 1–80 characters')
  assert.equal(code(() => checkWorkflowInput(draft({ nodes: [node('t', 'trigger.manual'), node('t', 'logic.end')] }))), 'BAD_REQUEST: node id "t" is used twice')
  assert.equal(code(() => checkWorkflowInput(draft({ nodes: [node('1x', 'logic.end')] }))), 'BAD_REQUEST: node id "1x" must be a letter then letters, digits or _ (at most 40)')
  assert.equal(code(() => checkWorkflowInput(draft({ nodes: [node('a', 'logic.nope')] }))), 'BAD_REQUEST: node a: unknown kind logic.nope')
  assert.equal(code(() => checkWorkflowInput(draft({ inputs: [{ key: 'x', label: 'X', type: 'enum', options: [], required: true }] }))), 'BAD_REQUEST: input x: an enum needs 1–50 distinct options')
  assert.equal(code(() => checkWorkflowInput(draft({ settings: { concurrency: 'often' } }))), 'BAD_REQUEST: settings.concurrency must be parallel, skip or queue')
  assert.equal(code(() => checkWorkflowInput(draft({ nodes: [node('a', 'logic.end', { big: 'x'.repeat(40_000) })] }))), 'BAD_REQUEST: node a: config is over 32000 characters as JSON')
})

test('saveWorkflow: create, update bumps version; graph errors force enabled off', () => {
  const { list, id, problems } = saveWorkflow([], checkWorkflowInput(draft()), T0, newId)
  assert.deepEqual(problems, [])
  assert.deepEqual([list[0].id, list[0].version, list[0].enabled, list[0].createdAt], [id, 1, true, T0])
  const broken = checkWorkflowInput(draft({ id, edges: [] }))
  const second = saveWorkflow(list, broken, T0 + 5, newId)
  assert.deepEqual([second.list[0].version, second.list[0].enabled, second.list[0].updatedAt], [2, false, T0 + 5])
  assert.equal(second.problems[0].message, "next isn't connected: connect it to the next step or to End")
  assert.equal(code(() => saveWorkflow(list, checkWorkflowInput(draft({ id: 'nope' })), T0, newId)), 'NOT_FOUND: No workflow with id "nope"')
})

test('saveWorkflow: expectedVersion; a save identical to the stored workflow keeps its version', () => {
  const { list, id } = saveWorkflow([], checkWorkflowInput(draft()), T0, newId)
  const renamed = saveWorkflow(list, checkWorkflowInput(draft({ id, name: 'Renamed' })), T0 + 1, newId, 1)
  assert.deepEqual([renamed.list[0].version, renamed.list[0].name, renamed.changed], [2, 'Renamed', true])
  assert.equal(code(() => saveWorkflow(renamed.list, checkWorkflowInput(draft({ id, name: 'Again' })), T0 + 2, newId, 1)),
    'CONFLICT: the workflow was changed elsewhere (version 2, expected 1): reload it')
  assert.match(code(() => saveWorkflow(renamed.list, checkWorkflowInput(draft({ id: 'gone' })), T0 + 2, newId, 1)), /^CONFLICT/)
  const omitted = saveWorkflow(renamed.list, checkWorkflowInput(draft({ id, name: 'Third' })), T0 + 3, newId)
  assert.equal(omitted.list[0].version, 3)
  const same = saveWorkflow(omitted.list, checkWorkflowInput(draft({ id, name: 'Third' })), T0 + 9, newId, 3)
  assert.equal(same.changed, false)
  assert.equal(same.list, omitted.list)
  assert.deepEqual([same.list[0].version, same.list[0].updatedAt, same.id], [3, T0 + 3, id])
  // Broken and asked enabled is stored disabled: saving it again is still identical
  const broken = saveWorkflow(same.list, checkWorkflowInput(draft({ id, name: 'Third', edges: [] })), T0 + 10, newId)
  const again = saveWorkflow(broken.list, checkWorkflowInput(draft({ id, name: 'Third', edges: [] })), T0 + 11, newId)
  assert.deepEqual([again.changed, again.list[0].version, again.problems.length > 0], [false, 4, true])
})

test('saveWorkflow: capacity; deleteWorkflow', () => {
  const many = Array.from({ length: MAX_WORKFLOWS }, (_, i) => ({ id: `x${i}` }))
  assert.match(code(() => saveWorkflow(many, checkWorkflowInput(draft()), T0, newId)), /^CAPACITY/)
  assert.deepEqual(deleteWorkflow([{ id: 'a' }, { id: 'b' }], 'a').map((w) => w.id), ['b'])
  assert.equal(code(() => deleteWorkflow([], 'a')), 'NOT_FOUND: No workflow with id "a"')
})

test('checkWorkflowInput: caps on edges, enum options, ids and plain-JSON config', () => {
  const edge = (from, port, to) => ({ id: 'e1', from: { node: from, port }, to: { node: to } })
  assert.match(code(() => checkWorkflowInput(draft({ edges: [edge('1bad', 'next', 'end')] }))), /^BAD_REQUEST: edge e1: node ids must be/)
  assert.match(code(() => checkWorkflowInput(draft({ edges: [edge('t', 'next', 'bad id')] }))), /^BAD_REQUEST: edge e1: node ids must be/)
  assert.match(code(() => checkWorkflowInput(draft({ edges: [edge('t', 'p'.repeat(41), 'end')] }))), /^BAD_REQUEST: edge e1: port must be 1–40 characters/)
  assert.match(code(() => checkWorkflowInput(draft({ edges: [edge('t', '', 'end')] }))), /^BAD_REQUEST: edge e1: port must be 1–40 characters/)
  assert.equal(code(() => checkWorkflowInput(draft({ inputs: [{ key: 'x', label: 'X', type: 'enum', options: ['o'.repeat(81)], required: true }] }))), 'BAD_REQUEST: input x: an enum needs 1–50 distinct options')
  assert.equal(code(() => checkWorkflowInput(draft({ id: 'i'.repeat(81) }))), 'BAD_REQUEST: id must be 1–80 characters')
  const cyc = {}
  cyc.self = cyc
  assert.equal(code(() => checkWorkflowInput(draft({ nodes: [node('a', 'logic.end', cyc)] }))), 'BAD_REQUEST: node a: config is not plain JSON')
})

test('checkWorkflowInput: settings.decideProvider is kept when given and stays absent when not', () => {
  assert.deepEqual(checkWorkflowInput(draft()).settings, { concurrency: 'skip' })
  for (const p of ['auto', 'jev', 'agent']) {
    assert.deepEqual(checkWorkflowInput(draft({ settings: { concurrency: 'queue', decideProvider: p } })).settings, { concurrency: 'queue', decideProvider: p })
  }
  assert.equal(code(() => checkWorkflowInput(draft({ settings: { concurrency: 'skip', decideProvider: 'sometimes' } }))), 'BAD_REQUEST: settings.decideProvider must be auto, jev or agent')
})

test('saveWorkflow: a workflow with a Decide step saves; an unchanged save of an old workflow changes nothing', () => {
  const decide = node('d', 'decide.ask', { mode: 'yesno', question: 'Ready?', options: [], state: [], threshold: 0.6, provider: 'auto' })
  const d = draft({
    nodes: [node('t', 'trigger.manual'), decide, node('end', 'logic.end')],
    edges: [
      { id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'd' } },
      { id: 'e2', from: { node: 'd', port: 'yes' }, to: { node: 'end' } },
      { id: 'e3', from: { node: 'd', port: 'no' }, to: { node: 'end' } }
    ]
  })
  const { list, id, problems } = saveWorkflow([], checkWorkflowInput(d), T0, newId)
  assert.deepEqual(problems, [])
  assert.equal(list[0].enabled, true)
  const again = saveWorkflow(list, checkWorkflowInput({ ...d, id }), T0 + 1, newId)
  assert.equal(again.changed, false)
  assert.equal(again.list[0].settings.decideProvider, undefined)
})

test('saveWorkflow keeps the server-set lastTriggerProblem; checkWorkflowInput never takes server-set fields', () => {
  const first = saveWorkflow([], checkWorkflowInput(draft()), T0, newId)
  const stored = first.list.map((w) => ({ ...w, lastTriggerProblem: { at: 5, text: 'its worktree x is gone' } }))
  const input = checkWorkflowInput({ ...draft({ id: first.id, name: 'Renamed' }), lastTriggerProblem: { at: 9, text: 'forged' }, nextRunAt: 1, missed: { since: 1, count: 2 }, scheduleState: { lastSlot: 1 }, lastRun: { id: 'r' }, version: 9 })
  for (const key of ['lastTriggerProblem', 'nextRunAt', 'missed', 'scheduleState', 'lastRun', 'version']) assert.equal(key in input, false, key)
  const second = saveWorkflow(stored, input, T0 + 1, newId)
  assert.deepEqual([second.list[0].lastTriggerProblem, second.list[0].version], [{ at: 5, text: 'its worktree x is gone' }, 2])
})

// W3a: the schedule's state is server-set; a save keeps it or starts it afresh, never from the client
const H = 3_600_000
const S0 = Date.UTC(2026, 0, 5, 9, 0)
const scheduled = (over = {}) => draft({ nodes: [node('t', 'trigger.schedule', { cron: '0 * * * *', timeZone: 'UTC' }), node('end', 'logic.end')], ...over })

test('saveWorkflow: a rename of an enabled schedule workflow keeps scheduleState and missed, and recomputes nextRunAt', () => {
  const { list, id } = saveWorkflow([], checkWorkflowInput(scheduled()), S0 + 10 * 60_000, newId)
  const stored = { ...list[0], scheduleState: { lastSlot: S0 }, missed: { since: S0 - H, count: 2 }, nextRunAt: S0 + H }
  const renamed = saveWorkflow([stored], checkWorkflowInput(scheduled({ id, name: 'Renamed' })), S0 + H + 5 * 60_000, newId)
  const w = renamed.list[0]
  assert.deepEqual([w.name, w.version, w.scheduleState, w.missed, w.nextRunAt], ['Renamed', 2, { lastSlot: S0 }, { since: S0 - H, count: 2 }, S0 + 2 * H])
})

test("saveWorkflow: a client draft's scheduleState, missed, nextRunAt and lastTriggerProblem are ignored", () => {
  const forged = { scheduleState: { lastSlot: 1 }, missed: { since: 1, count: 9 }, nextRunAt: 2, lastTriggerProblem: { at: 1, text: 'forged' } }
  const now = S0 + 10 * 60_000
  // Created: the schedule starts from now, nothing missed, no problem
  for (const input of [scheduled(forged), checkWorkflowInput(scheduled(forged))]) {
    const c = saveWorkflow([], input, now, newId).list[0]
    assert.deepEqual([c.scheduleState, c.nextRunAt, 'missed' in c, 'lastTriggerProblem' in c], [{ lastSlot: now }, S0 + H, false, false])
  }
  // Updated: the stored fields stay, whatever the draft says
  const { list, id } = saveWorkflow([], checkWorkflowInput(scheduled()), now, newId)
  const stored = { ...list[0], scheduleState: { lastSlot: S0 }, lastTriggerProblem: { at: S0, text: 'real' } }
  for (const input of [scheduled({ id, name: 'X', ...forged }), checkWorkflowInput(scheduled({ id, name: 'X', ...forged }))]) {
    const u = saveWorkflow([stored], input, now, newId).list[0]
    assert.deepEqual([u.scheduleState, u.nextRunAt, 'missed' in u, u.lastTriggerProblem], [{ lastSlot: S0 }, S0 + H, false, { at: S0, text: 'real' }])
  }
  // A draft identical but for forged fields changes nothing
  const same = saveWorkflow([stored], { ...checkWorkflowInput(scheduled({ id })), ...forged }, now, newId)
  assert.deepEqual([same.changed, same.list[0]], [false, stored])
})

test('checkWorkflowInput: settings.stepApproval is kept when given and stays absent when not', () => {
  assert.equal(checkWorkflowInput(draft()).settings.stepApproval, undefined)
  assert.deepEqual(checkWorkflowInput(draft({ settings: { concurrency: 'skip', stepApproval: true } })).settings, { concurrency: 'skip', stepApproval: true })
  assert.deepEqual(checkWorkflowInput(draft({ settings: { concurrency: 'skip', stepApproval: false } })).settings, { concurrency: 'skip', stepApproval: false })
  assert.deepEqual(checkWorkflowInput(draft({ settings: { concurrency: 'queue', decideProvider: 'jev', stepApproval: true } })).settings, { concurrency: 'queue', decideProvider: 'jev', stepApproval: true })
  assert.equal(code(() => checkWorkflowInput(draft({ settings: { concurrency: 'skip', stepApproval: 'yes' } }))), 'BAD_REQUEST: settings.stepApproval must be true or false')
})

const note = (id, over = {}) => ({ id, position: { x: 10, y: 20 }, size: { w: 200, h: 120 }, text: 'Hi', color: 'yellow', ...over })
const frame = (id, over = {}) => ({ id, position: { x: -50, y: -60 }, size: { w: 480, h: 300 }, label: 'Review loop', color: 'grey', ...over })

test('checkWorkflowInput: notes and frames, absent stays absent', () => {
  assert.equal(checkWorkflowInput(draft()).notes, undefined)
  assert.equal(checkWorkflowInput(draft()).frames, undefined)
  const d = checkWorkflowInput(draft({ notes: [note('n1', { extra: 1 })], frames: [frame('f1')] }))
  assert.deepEqual(d.notes, [note('n1')])
  assert.deepEqual(d.frames, [frame('f1')])
  assert.deepEqual(checkWorkflowInput(draft({ notes: [] })).notes, [])
})

test('checkWorkflowInput: refuses bad notes and frames', () => {
  assert.equal(code(() => checkWorkflowInput(draft({ notes: 'x' }))), 'BAD_REQUEST: notes must be a list of at most 50')
  assert.equal(code(() => checkWorkflowInput(draft({ notes: Array.from({ length: 51 }, (_, i) => note(`n${i}`)) }))), 'BAD_REQUEST: notes must be a list of at most 50')
  assert.equal(code(() => checkWorkflowInput(draft({ notes: [note('')] }))), 'BAD_REQUEST: notes[0]: id must be 1–40 characters')
  assert.equal(code(() => checkWorkflowInput(draft({ notes: [note('n1', { color: 'red' })] }))), 'BAD_REQUEST: note n1: color must be yellow, green, blue, pink or grey')
  assert.equal(code(() => checkWorkflowInput(draft({ notes: [note('n1', { text: 'x'.repeat(2001) })] }))), 'BAD_REQUEST: note n1: text must be at most 2000 characters')
  assert.equal(code(() => checkWorkflowInput(draft({ notes: [note('n1', { size: { w: 79, h: 100 } })] }))), 'BAD_REQUEST: note n1: size must be { w, h } of 80–4000')
  assert.equal(code(() => checkWorkflowInput(draft({ notes: [note('n1', { position: { x: 'a', y: 0 } })] }))), 'BAD_REQUEST: note n1: position must be { x, y } numbers')
  assert.equal(code(() => checkWorkflowInput(draft({ frames: [frame('f1', { label: 'x'.repeat(81) })] }))), 'BAD_REQUEST: frame f1: label must be at most 80 characters')
  assert.equal(code(() => checkWorkflowInput(draft({ notes: [note('a')], frames: [frame('a')] }))), 'BAD_REQUEST: board item id "a" is used twice')
})

test('saveWorkflow: notes and frames are kept when a save leaves them out, cleared by [], stored absent when empty', () => {
  const { list, id } = saveWorkflow([], checkWorkflowInput(draft({ notes: [note('n1')], frames: [frame('f1')] })), T0, newId)
  assert.deepEqual([list[0].notes, list[0].frames], [[note('n1')], [frame('f1')]])
  const kept = saveWorkflow(list, checkWorkflowInput(draft({ id, name: 'Renamed' })), T0 + 1, newId)
  assert.deepEqual([kept.list[0].notes, kept.list[0].frames, kept.list[0].version], [[note('n1')], [frame('f1')], 2])
  const same = saveWorkflow(kept.list, checkWorkflowInput(draft({ id, name: 'Renamed' })), T0 + 2, newId)
  assert.equal(same.changed, false)
  const moved = saveWorkflow(kept.list, checkWorkflowInput(draft({ id, name: 'Renamed', notes: [note('n1', { position: { x: 99, y: 20 } })] })), T0 + 3, newId)
  assert.deepEqual([moved.changed, moved.list[0].version, moved.list[0].notes[0].position.x, moved.list[0].frames], [true, 3, 99, [frame('f1')]])
  const cleared = saveWorkflow(moved.list, checkWorkflowInput(draft({ id, name: 'Renamed', notes: [], frames: [] })), T0 + 4, newId)
  assert.deepEqual(['notes' in cleared.list[0], 'frames' in cleared.list[0]], [false, false])
  const none = saveWorkflow([], checkWorkflowInput(draft({ notes: [], frames: [] })), T0, newId)
  assert.deepEqual(['notes' in none.list[0], 'frames' in none.list[0]], [false, false])
})

test('saveWorkflow: board ids stay unique across a kept list and a sent one', () => {
  const { list, id } = saveWorkflow([], checkWorkflowInput(draft({ frames: [frame('f1')] })), T0, newId)
  assert.equal(code(() => saveWorkflow(list, checkWorkflowInput(draft({ id, notes: [note('f1')] })), T0 + 1, newId)), 'BAD_REQUEST: board item id "f1" is used twice')
  assert.equal(code(() => saveWorkflow(list, checkWorkflowInput(draft({ id, notes: [note('f1')], frames: [] })), T0 + 1, newId)), 'ok')
  const ok = saveWorkflow(list, checkWorkflowInput(draft({ id, notes: [note('n1')] })), T0 + 1, newId)
  assert.deepEqual([ok.list[0].notes.map((n) => n.id), ok.list[0].frames.map((f) => f.id)], [['n1'], ['f1']])
})

test('validateWorkflow ignores notes and frames: no problems from them', () => {
  const { problems } = saveWorkflow([], checkWorkflowInput(draft({ notes: [note('n1')], frames: [frame('f1')] })), T0, newId)
  assert.deepEqual(problems, [])
})
