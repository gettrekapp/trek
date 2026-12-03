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
