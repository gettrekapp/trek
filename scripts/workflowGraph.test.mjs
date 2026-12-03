// scripts/workflowGraph.test.mjs — the canvas's edits to a workflow's graph (src/renderer/src/workflowGraph.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PALETTE,
  KIND_LINES,
  addBlocked,
  addNode,
  connect,
  connectBlocked,
  defaultConfig,
  disconnect,
  freeSpot,
  graphOf,
  moveNodes,
  newNodeId,
  numberConfig,
  numberText,
  portTargets,
  problemTarget,
  quickAddItems,
  removeElements,
  sameGraph,
  setConfig,
  setOnError,
  targetChoices
} from '../src/renderer/src/workflowGraph.ts'
import { MAX_WORKFLOW_NODES } from '../src/shared/model/workflows.ts'
import { NODE_DEFS } from '../src/shared/workflows/registry.ts'
import { validateWorkflow } from '../src/shared/workflows/validate.ts'

const ctx = { repositoryIds: ['app', 'lib'], tagIds: ['In Progress', 'In Review'] }
const node = (id, kind, config = {}, x = 0, y = 0) => ({ id, kind, position: { x, y }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const base = () => ({
  nodes: [node('trigger', 'trigger.manual'), node('end', 'logic.end', {}, 280, 0)],
  edges: [edge('trigger', 'next', 'end')]
})

test('graphOf copies the graph; sameGraph compares it', () => {
  const w = { ...base(), name: 'x' }
  const g = graphOf(w)
  assert.deepEqual(Object.keys(g), ['nodes', 'edges'])
  g.nodes[0].position.x = 5
  assert.equal(w.nodes[0].position.x, 0)
  assert.equal(sameGraph(base(), base()), true)
  assert.equal(sameGraph(base(), g), false)
})

test('defaultConfig: every kind has one, and each passes its own check except for the fields left to fill', () => {
  for (const kind of Object.keys(NODE_DEFS)) assert.equal(typeof defaultConfig(kind, ctx), 'object', kind)
  assert.deepEqual(defaultConfig('logic.wait', ctx), { minutes: 5 })
  assert.deepEqual(defaultConfig('action.createWorktree', ctx), { repositoryId: 'app', branch: '' })
  assert.deepEqual(defaultConfig('action.setTag', ctx), { tag: 'In Progress' })
  assert.deepEqual(defaultConfig('action.setTag', { repositoryIds: [], tagIds: [] }), { tag: null })
  assert.deepEqual(defaultConfig('action.setNote', ctx), { mode: 'replace', note: '' })
  // The no-text kinds are complete as they come
  for (const kind of ['trigger.manual', 'logic.end', 'logic.wait', 'action.setTag', 'action.setNote']) {
    assert.deepEqual(NODE_DEFS[kind].check(defaultConfig(kind, ctx)), [], kind)
  }
  assert.deepEqual(defaultConfig('decide.ask', ctx), {
    mode: 'choice', question: '', options: [{ key: 'option_a', description: '' }, { key: 'option_b', description: '' }], state: [], threshold: 0.6, provider: 'auto'
  })
  assert.deepEqual(NODE_DEFS['decide.ask'].check(defaultConfig('decide.ask', ctx)).map((p) => p.field), ['question'])
  assert.equal(newNodeId('decide.ask', ['decide1']), 'decide2')
})

test('newNodeId: the kind\'s base and the smallest free number', () => {
  assert.equal(newNodeId('action.shell', []), 'shell1')
  assert.equal(newNodeId('action.shell', ['shell1', 'shell3']), 'shell2')
  assert.equal(newNodeId('logic.if', ['if1']), 'if2')
  assert.equal(newNodeId('action.startAgent', []), 'agent1')
  for (const kind of Object.keys(NODE_DEFS)) assert.match(newNodeId(kind, []), /^[A-Za-z][A-Za-z0-9_]{0,39}$/, kind)
})

test('PALETTE: Triggers, Actions, Logic, Decide; every kind once, each with a line', () => {
  assert.deepEqual(PALETTE.map((g) => g.title), ['Triggers', 'Actions', 'Logic', 'Decide'])
  const kinds = PALETTE.flatMap((g) => g.kinds)
  assert.deepEqual([...kinds].sort(), Object.keys(NODE_DEFS).sort())
  for (const g of PALETTE) for (const k of g.kinds) assert.equal(NODE_DEFS[k].group, g.group, k)
  for (const k of kinds) assert.ok(KIND_LINES[k].length > 0, k)
})

test('addBlocked / addNode: one trigger, at most 200 steps; a new step gets its defaults at a rounded spot', () => {
  assert.equal(addBlocked(base(), 'trigger.manual'), 'A workflow has one trigger')
  assert.equal(addNode(base(), 'trigger.manual', { x: 0, y: 0 }, ctx), null)
  const full = { nodes: Array.from({ length: 200 }, (_, i) => node(`n${i}`, 'logic.end')), edges: [] }
  assert.equal(addBlocked(full, 'logic.end'), 'A workflow has at most 200 steps')
  const added = addNode(base(), 'action.shell', { x: 10.6, y: -3.2 }, ctx)
  assert.equal(added.id, 'shell1')
  assert.deepEqual(added.graph.nodes.at(-1), { id: 'shell1', kind: 'action.shell', position: { x: 11, y: -3 }, config: { command: '' } })
  assert.deepEqual(added.graph.edges, base().edges)
})

test('freeSpot: moves down past steps already near the spot', () => {
  const g = { nodes: [node('a', 'logic.end', {}, 0, 0), node('b', 'logic.end', {}, 10, 120)], edges: [] }
  assert.deepEqual(freeSpot(g, { x: 5, y: 10 }), { x: 5, y: 250 })
  assert.deepEqual(freeSpot(g, { x: 600, y: 0 }), { x: 600, y: 0 })
})

test('moveNodes rounds the new positions and leaves the rest', () => {
  const g = moveNodes(base(), new Map([['end', { x: 300.4, y: 40.5 }]]))
  assert.deepEqual(g.nodes[1].position, { x: 300, y: 41 })
  assert.deepEqual(g.nodes[0].position, { x: 0, y: 0 })
})

test('connect: one edge per port (a new target replaces the old); never into the trigger or the step itself', () => {
  const g0 = addNode(base(), 'action.shell', { x: 0, y: 0 }, ctx).graph
  const g1 = connect(g0, 'trigger', 'next', 'shell1')
  assert.deepEqual(g1.edges, [edge('trigger', 'next', 'shell1')])
  const g2 = connect(g1, 'shell1', 'next', 'end')
  assert.deepEqual(g2.edges.map((e) => e.id), ['trigger-next', 'shell1-next'])
  assert.equal(connectBlocked(g2, 'shell1', 'next', 'trigger'), 'Nothing can lead into the trigger')
  assert.equal(connect(g2, 'shell1', 'next', 'trigger'), null)
  assert.equal(connectBlocked(g2, 'shell1', 'next', 'shell1'), 'A step cannot lead to itself')
  assert.equal(connectBlocked(g2, 'shell1', 'true', 'end'), 'Run command has no port true')
  assert.equal(connectBlocked(g2, 'gone', 'next', 'end'), 'That step is gone')
  assert.deepEqual(validateWorkflow({ inputs: [], ...g2 }).filter((p) => p.severity === 'error').map((p) => p.message), ['Command is empty'])
})

test('connect: the error port exists only with on error = route', () => {
  const g0 = addNode(base(), 'action.shell', { x: 0, y: 0 }, ctx).graph
  assert.equal(connect(g0, 'shell1', 'error', 'end'), null)
  const routed = setOnError(g0, 'shell1', 'route')
  assert.equal(routed.nodes.find((n) => n.id === 'shell1').onError, 'route')
  const wired = connect(routed, 'shell1', 'error', 'end')
  assert.deepEqual(wired.edges.at(-1), edge('shell1', 'error', 'end'))
  // Leaving route drops the error connection; fail is stored as no onError
  const failed = setOnError(wired, 'shell1', 'fail')
  assert.equal('onError' in failed.nodes.find((n) => n.id === 'shell1'), false)
  assert.deepEqual(failed.edges.map((e) => e.id), ['trigger-next'])
  assert.equal(setOnError(wired, 'shell1', 'continue').nodes.find((n) => n.id === 'shell1').onError, 'continue')
})

test('disconnect drops the port\'s edge', () => {
  assert.deepEqual(disconnect(base(), 'trigger', 'next').edges, [])
  assert.deepEqual(disconnect(base(), 'trigger', 'other').edges, base().edges)
})

test('removeElements: the steps with their connections, and the edges; never the trigger', () => {
  const g = connect(addNode(base(), 'action.shell', { x: 0, y: 0 }, ctx).graph, 'shell1', 'next', 'end')
  const r = removeElements(g, ['shell1', 'trigger'], [])
  assert.deepEqual(r.nodes.map((n) => n.id), ['trigger', 'end'])
  assert.deepEqual(r.edges.map((e) => e.id), ['trigger-next'])
  assert.deepEqual(removeElements(g, [], ['trigger-next']).edges.map((e) => e.id), ['shell1-next'])
})

test('setConfig merges; an undefined value removes the key', () => {
  const g = setConfig(base(), 'end', { outcome: 'failed' })
  assert.deepEqual(g.nodes[1].config, { outcome: 'failed' })
  assert.deepEqual(setConfig(g, 'end', { outcome: undefined }).nodes[1].config, {})
})

test('portTargets and targetChoices', () => {
  const g = setOnError(addNode(base(), 'logic.if', { x: 0, y: 0 }, ctx).graph, 'if1', 'route')
  const wired = connect(g, 'if1', 'true', 'end')
  assert.deepEqual(portTargets(wired, 'if1'), [
    { port: 'true', to: 'end' },
    { port: 'false', to: null },
    { port: 'error', to: null }
  ])
  assert.deepEqual(portTargets(wired, 'nope'), [])
  assert.deepEqual(targetChoices(wired, 'if1'), [{ id: 'end', label: 'End · end' }])
  assert.deepEqual(targetChoices(wired, 'trigger').map((c) => c.id), ['end', 'if1'])
})

test('setOnError leaves a trigger or End alone', () => {
  const g = base()
  assert.equal(setOnError(g, 'trigger', 'route'), g)
  assert.equal(setOnError(g, 'end', 'continue'), g)
  assert.equal(setOnError(g, 'nope', 'route'), g)
})

test('setOnError continue drops an existing error edge', () => {
  const routed = setOnError(addNode(base(), 'action.shell', { x: 0, y: 0 }, ctx).graph, 'shell1', 'route')
  const wired = connect(routed, 'shell1', 'error', 'end')
  assert.equal(wired.edges.some((e) => e.id === 'shell1-error'), true)
  assert.equal(setOnError(wired, 'shell1', 'continue').edges.some((e) => e.id === 'shell1-error'), false)
})

test('edits do not mutate their input', () => {
  const g = connect(addNode(base(), 'action.shell', { x: 0, y: 0 }, ctx).graph, 'shell1', 'next', 'end')
  const before = structuredClone(g)
  setOnError(g, 'shell1', 'route')
  setConfig(g, 'shell1', { command: 'ls' })
  removeElements(g, ['shell1'], ['trigger-next'])
  connect(g, 'trigger', 'next', 'shell1')
  assert.deepEqual(g, before)
})

test('removeElements: a step and an unrelated edge together; an unknown id', () => {
  const g = connect(addNode(base(), 'action.shell', { x: 0, y: 0 }, ctx).graph, 'shell1', 'next', 'end')
  const r = removeElements(g, ['shell1'], ['trigger-next'])
  assert.deepEqual(r.nodes.map((n) => n.id), ['trigger', 'end'])
  assert.deepEqual(r.edges, [])
  assert.deepEqual(removeElements(g, ['nope'], []), g)
})

test('addNode at the step limit returns null', () => {
  const full = { nodes: Array.from({ length: 200 }, (_, i) => node(`n${i}`, 'logic.end')), edges: [] }
  assert.equal(addNode(full, 'logic.end', { x: 0, y: 0 }, ctx), null)
})

test('sameGraph: compares what the server keeps, not key order, onError fail or extra fields', () => {
  const mk = (config, extra = {}) => ({
    nodes: [{ id: 'a', kind: 'action.shell', position: { x: 1, y: 2 }, config, ...extra }],
    edges: [{ id: 'a-next', from: { node: 'a', port: 'next' }, to: { node: 'b' } }]
  })
  assert.equal(sameGraph(mk({ x: 1, y: { p: 1, q: [1, 2] } }), mk({ y: { q: [1, 2], p: 1 }, x: 1 })), true)
  assert.equal(sameGraph(mk({ x: 1 }, { onError: 'fail' }), mk({ x: 1 })), true)
  assert.equal(sameGraph(mk({ x: 1 }, { onError: 'route' }), mk({ x: 1 })), false)
  assert.equal(sameGraph(mk({ x: 1 }, { extra: 1 }), mk({ x: 1 })), true)
  const e = mk({ x: 1 })
  e.edges[0].junk = true
  assert.equal(sameGraph(e, mk({ x: 1 })), true)
  assert.equal(sameGraph(mk({ x: 1 }), mk({ x: 2 })), false)
  assert.equal(sameGraph(mk({ y: [1, 2] }), mk({ y: [2, 1] })), false)
  const moved = mk({ x: 1 })
  moved.nodes[0].position = { x: 1, y: 3 }
  assert.equal(sameGraph(moved, mk({ x: 1 })), false)
})

test('quickAddItems: the kinds that can be added, in palette order, matching the label or the line', () => {
  const all = quickAddItems(base(), '')
  assert.equal(all.includes('trigger.manual'), false)
  assert.equal(all[0], 'action.startAgent')
  assert.deepEqual(quickAddItems(base(), 'command'), ['action.shell'])
  assert.deepEqual(quickAddItems(base(), '  TAG '), ['action.setTag'])
  assert.deepEqual(quickAddItems({ nodes: [], edges: [] }, 'by hand'), ['trigger.manual'])
  assert.deepEqual(quickAddItems(base(), 'zzz'), [])
})

test('quickAddItems: nothing at the step cap', () => {
  const nodes = Array.from({ length: MAX_WORKFLOW_NODES }, (_, i) => node(`n${i}`, 'logic.end'))
  assert.deepEqual(quickAddItems({ nodes, edges: [] }, ''), [])
})

test('numberConfig / numberText: a whole number is stored as a number, empty as nothing, anything else as typed (its check says why)', () => {
  assert.equal(numberConfig(''), undefined)
  assert.equal(numberConfig('  '), undefined)
  assert.equal(numberConfig(' 15 '), 15)
  assert.equal(numberConfig('1.5'), '1.5')
  assert.equal(numberConfig('abc'), 'abc')
  assert.equal(numberText(15), '15')
  assert.equal(numberText('abc'), 'abc')
  assert.equal(numberText(undefined), '')
  assert.deepEqual(NODE_DEFS['logic.wait'].check({ minutes: numberConfig('1.5') }).map((p) => p.field), ['minutes'])
})

test('problemTarget: the step a problem is on; a connection\'s problem is on the step it leaves; none for the workflow\'s own', () => {
  const g = base()
  assert.equal(problemTarget(g, { nodeId: 'end' }), 'end')
  assert.equal(problemTarget(g, { edgeId: 'trigger-next' }), 'trigger')
  assert.equal(problemTarget(g, {}), null)
  assert.equal(problemTarget(g, { nodeId: 'gone' }), null)
  assert.equal(problemTarget(g, { edgeId: 'nope' }), null)
})
