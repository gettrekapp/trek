// scripts/workflowGraph.test.mjs — the canvas's edits to a workflow's graph (src/renderer/src/workflowGraph.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PALETTE,
  KIND_LINES,
  addBlocked,
  addDecideOption,
  addNode,
  connect,
  connectBlocked,
  decideKeyProblem,
  decideOptions,
  defaultConfig,
  disconnect,
  freeSpot,
  minutesText,
  graphOf,
  localTimeZone,
  moveDecideOption,
  moveNodes,
  newNodeId,
  numberConfig,
  numberText,
  paletteGroups,
  portTargets,
  prEventsWith,
  problemTarget,
  quickAddItems,
  removeDecideOption,
  removeElements,
  renameDecideKey,
  replaceTrigger,
  replaceTriggerOptions,
  reservedKeys,
  sameGraph,
  setConfig,
  setDecideMode,
  setOnError,
  setRequestTimeout,
  targetChoices,
  thresholdConfig,
  thresholdText,
  triggerChoices
} from '../src/renderer/src/workflowGraph.ts'
import { MAX_WORKFLOW_NODES, REQUEST_RESERVED_KEYS } from '../src/shared/model/workflows.ts'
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
  assert.deepEqual(Object.keys(g), ['nodes', 'edges', 'notes', 'frames'])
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
  assert.deepEqual(defaultConfig('decide.request', ctx), { question: '', options: [{ key: 'approve', label: 'Approve' }, { key: 'reject', label: 'Reject' }] })
  assert.deepEqual(NODE_DEFS['decide.request'].check(defaultConfig('decide.request', ctx)).map((p) => p.field), ['question'])
  assert.equal(newNodeId('decide.request', ['request1']), 'request2')
  assert.deepEqual(defaultConfig('trigger.schedule', ctx), { cron: '0 9 * * 1-5', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })
  assert.deepEqual(defaultConfig('trigger.pr', ctx), { events: ['checksFailed'] })
  assert.deepEqual(defaultConfig('trigger.task', ctx), {})
  for (const kind of ['trigger.schedule', 'trigger.pr', 'trigger.task']) assert.deepEqual(NODE_DEFS[kind].check(defaultConfig(kind, ctx)), [], kind)
  assert.deepEqual(['trigger.schedule', 'trigger.pr', 'trigger.task'].map((k) => newNodeId(k, [])), ['schedule1', 'prEvent1', 'taskStart1'])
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

test('quickAddItems (W6a): the Trek steps only with workflowTrekSteps', () => {
  assert.deepEqual(quickAddItems(base(), 'speak', paletteGroups(true, true, true, true, true)), [])
  assert.ok(quickAddItems(base(), 'speak', paletteGroups(true, true, true, true, true, true)).includes('action.speak'))
  assert.ok(quickAddItems(base(), 'quick button', paletteGroups(true, true, true, true, true, true)).includes('action.quickButton'))
  assert.ok(quickAddItems(base(), 'custom tags', paletteGroups(true, true, true, true, true, true)).includes('action.customTags'))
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

// ---- Decide (W2a) ------------------------------------------------------------------------------

const decideNode = (config = {}) =>
  node(
    'decide1',
    'decide.ask',
    {
      mode: 'choice',
      question: 'Bug or feature?',
      options: [
        { key: 'bug', description: 'Fixes something' },
        { key: 'feature', description: 'Adds something' }
      ],
      state: [],
      threshold: 0.6,
      provider: 'auto',
      ...config
    },
    280,
    0
  )
const decideGraph = (config) => ({
  nodes: [node('trigger', 'trigger.manual'), decideNode(config), node('tag1', 'action.setTag', { tag: 'In Review' }, 560, 0), node('end', 'logic.end', {}, 840, 0)],
  edges: [edge('trigger', 'next', 'decide1'), edge('decide1', 'bug', 'tag1'), edge('decide1', 'feature', 'end'), edge('tag1', 'next', 'end')]
})

test('defaultConfig: a Decide starts as a choice of two, the workflow default provider, threshold 0.6', () => {
  assert.deepEqual(defaultConfig('decide.ask', ctx), {
    mode: 'choice',
    question: '',
    options: [
      { key: 'option_a', description: '' },
      { key: 'option_b', description: '' }
    ],
    state: [],
    threshold: 0.6,
    provider: 'auto'
  })
  assert.equal(defaultConfig('decide.ask', { ...ctx, decideProvider: 'jev' }).provider, 'jev')
  assert.equal(newNodeId('decide.ask', ['decide1']), 'decide2')
  assert.equal(typeof KIND_LINES['decide.ask'], 'string')
})

test('paletteGroups: the Decide group only when the server has it; quick-add follows the groups', () => {
  assert.deepEqual(
    paletteGroups(true).map((g) => g.group),
    ['trigger', 'action', 'logic', 'decide']
  )
  assert.deepEqual(
    paletteGroups(false).map((g) => g.group),
    ['trigger', 'action', 'logic']
  )
  assert.deepEqual(PALETTE.find((g) => g.group === 'decide')?.kinds, ['decide.ask', 'decide.request'])
  assert.equal(quickAddItems(base(), 'decide', paletteGroups(false)).includes('decide.ask'), false)
  assert.equal(quickAddItems(base(), '', paletteGroups(false)).includes('decide.ask'), false, 'not even with no query')
  assert.equal(quickAddItems(base(), 'decide', paletteGroups(true)).includes('decide.ask'), true)
  assert.equal(quickAddItems(base(), 'decide').includes('decide.ask'), false, 'without groups, no Decide (fail safe)')
  assert.equal(quickAddItems(base(), '').includes('decide.ask'), false)
})

test('paletteGroups: the event triggers only with workflowTriggers (W3a); Run by hand always', () => {
  assert.deepEqual(PALETTE.find((g) => g.group === 'trigger')?.kinds, ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task', 'trigger.ticket'])
  assert.deepEqual(paletteGroups(true, true).find((g) => g.group === 'trigger')?.kinds, ['trigger.manual'])
  assert.deepEqual(paletteGroups(false).find((g) => g.group === 'trigger')?.kinds, ['trigger.manual'])
  assert.deepEqual(paletteGroups(true, true, true).find((g) => g.group === 'trigger')?.kinds, ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task'])
})

test('the Trek steps (W6a): in the palette, after the writes, only with workflowTrekSteps', () => {
  const W6A = ['action.quickButton', 'action.customTags', 'action.speak']
  const actions = (groups) => groups.find((g) => g.group === 'action')?.kinds ?? []
  for (const kind of W6A) assert.equal(actions(paletteGroups(true, true, true, true, true)).includes(kind), false, kind)
  assert.deepEqual(actions(paletteGroups(true, true, true, true, true, true)).slice(-5), ['action.setTicketStatus', 'action.commentOnPr', ...W6A])
})

test('the write steps (W3b): defaults, ids and lines; in the palette and the quick-add only with workflowWrites', () => {
  assert.deepEqual(defaultConfig('action.setTicketStatus', ctx), { status: '' })
  assert.deepEqual(defaultConfig('action.commentOnPr', ctx), { body: '' })
  assert.deepEqual(NODE_DEFS['action.setTicketStatus'].check(defaultConfig('action.setTicketStatus', ctx)).map((p) => p.field), ['status'])
  assert.deepEqual(NODE_DEFS['action.commentOnPr'].check(defaultConfig('action.commentOnPr', ctx)).map((p) => p.field), ['body'])
  assert.deepEqual([newNodeId('action.setTicketStatus', []), newNodeId('action.commentOnPr', ['comment1'])], ['status1', 'comment2'])
  assert.equal(KIND_LINES['action.setTicketStatus'], "Sets the linked ticket's status")
  assert.equal(KIND_LINES['action.commentOnPr'], 'Comments on the linked pull request')
  const actions = (groups) => groups.find((g) => g.group === 'action')?.kinds ?? []
  // W6a's steps follow the writes
  assert.deepEqual(PALETTE.find((g) => g.group === 'action')?.kinds.slice(-7), ['action.setTicketStatus', 'action.setTicketAssignee', 'action.commentOnPr', 'action.quickButton', 'action.customTags', 'action.speak', 'action.runWorkflow'])
  for (const kind of ['action.setTicketStatus', 'action.commentOnPr']) {
    assert.equal(actions(paletteGroups(true, true, true)).includes(kind), false, kind)
    assert.equal(actions(paletteGroups(false)).includes(kind), false, kind)
  }
  assert.deepEqual(actions(paletteGroups(true, true, true, true)).slice(-2), ['action.setTicketStatus', 'action.commentOnPr'])
  assert.equal(actions(paletteGroups(false, false, false, true)).length, 10)
  assert.equal(quickAddItems(base(), 'ticket').includes('action.setTicketStatus'), false, 'without groups, no writes (fail safe)')
  assert.deepEqual(quickAddItems(base(), 'status', paletteGroups(false, false, false, true)), ['action.setTicketStatus'])
  assert.deepEqual(triggerChoices(true), ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task'], 'the trigger choices do not move')
})

test('decideOptions: the options as stored; non-objects dropped, a missing key or description read as empty', () => {
  assert.deepEqual(decideOptions({ options: [{ key: 'a', description: 'x' }, { key: 3 }, null, { key: 'b' }] }), [
    { key: 'a', description: 'x' },
    { key: '', description: '' },
    { key: 'b', description: '' }
  ])
  assert.deepEqual(decideOptions({}), [])
})

test('decideKeyProblem: the key rules, reserved names and duplicates', () => {
  const keys = ['bug', 'feature']
  assert.equal(decideKeyProblem(keys, 0, 'bug'), null, 'its own key')
  assert.equal(decideKeyProblem(keys, 0, 'chore'), null)
  assert.match(decideKeyProblem(keys, 0, 'feature'), /Another option/)
  assert.match(decideKeyProblem(keys, 0, ''), /a–z/)
  assert.match(decideKeyProblem(keys, 0, 'Bug'), /a–z/)
  assert.match(decideKeyProblem(keys, 0, '1bug'), /a–z/)
  assert.match(decideKeyProblem(keys, 0, 'x'.repeat(31)), /a–z/)
  assert.match(decideKeyProblem(keys, 0, 'low_confidence'), /taken/)
  assert.match(decideKeyProblem(keys, 0, 'error'), /taken/)
})

test('renameDecideKey: the option and its connection move to the new key, in one graph', () => {
  const g = renameDecideKey(decideGraph(), 'decide1', 'bug', 'fix')
  assert.deepEqual(
    decideOptions(g.nodes[1].config).map((o) => o.key),
    ['fix', 'feature']
  )
  assert.equal(g.nodes[1].config.options[0].description, 'Fixes something', 'the description stays')
  const moved = g.edges.find((e) => e.from.node === 'decide1' && e.from.port === 'fix')
  assert.deepEqual(moved, { id: 'decide1-fix', from: { node: 'decide1', port: 'fix' }, to: { node: 'tag1' } })
  assert.equal(
    g.edges.some((e) => e.from.port === 'bug'),
    false
  )
  assert.deepEqual(
    validateWorkflow({ inputs: [], ...g }).filter((p) => p.severity === 'error'),
    [],
    'still valid'
  )
  assert.equal(renameDecideKey(decideGraph(), 'decide1', 'bug', 'feature'), null, 'taken')
  assert.equal(renameDecideKey(decideGraph(), 'decide1', 'bug', 'Bad Key'), null, 'invalid')
  assert.equal(renameDecideKey(decideGraph(), 'decide1', 'nope', 'x'), null, 'no such option')
  assert.equal(renameDecideKey(decideGraph(), 'tag1', 'bug', 'x'), null, 'not a Decide')
  const same = decideGraph()
  assert.equal(renameDecideKey(same, 'decide1', 'bug', 'bug'), same, 'the same key: the same graph')
})

test('renameDecideKey: a stale edge from the new key is dropped, so edge ids stay unique', () => {
  const g0 = decideGraph()
  g0.edges.push(edge('decide1', 'fix', 'end'))
  const g = renameDecideKey(g0, 'decide1', 'bug', 'fix')
  assert.equal(g.edges.filter((e) => e.id === 'decide1-fix').length, 1)
  assert.equal(g.edges.find((e) => e.id === 'decide1-fix').to.node, 'tag1')
})

test('removeDecideOption: the option and its connection go', () => {
  const g = removeDecideOption(
    decideGraph({
      options: [
        { key: 'bug', description: '' },
        { key: 'feature', description: '' },
        { key: 'chore', description: '' }
      ]
    }),
    'decide1',
    'bug'
  )
  assert.deepEqual(
    decideOptions(g.nodes[1].config).map((o) => o.key),
    ['feature', 'chore']
  )
  assert.equal(
    g.edges.some((e) => e.from.node === 'decide1' && e.from.port === 'bug'),
    false
  )
  assert.equal(g.edges.length, 3)
})

test('renameDecideKey: with duplicated keys, only the option at the index; the connection stays while the old key is still a port', () => {
  const dup = () =>
    decideGraph({
      options: [
        { key: 'bug', description: 'one' },
        { key: 'bug', description: 'two' },
        { key: 'feature', description: '' }
      ]
    })
  const g = renameDecideKey(dup(), 'decide1', 'bug', 'fix', 1)
  assert.deepEqual(
    g.nodes[1].config.options.map((o) => [o.key, o.description]),
    [
      ['bug', 'one'],
      ['fix', 'two'],
      ['feature', '']
    ]
  )
  assert.equal(g.edges.find((e) => e.from.node === 'decide1' && e.from.port === 'bug')?.to.node, 'tag1', 'bug is still a port: its edge stays')
  assert.equal(
    g.edges.some((e) => e.from.port === 'fix'),
    false
  )
  const first = renameDecideKey(dup(), 'decide1', 'bug', 'fix')
  assert.deepEqual(
    first.nodes[1].config.options.map((o) => o.key),
    ['fix', 'bug', 'feature'],
    'no index: the first match'
  )
  const wrong = renameDecideKey(dup(), 'decide1', 'bug', 'fix', 2)
  assert.deepEqual(
    wrong.nodes[1].config.options.map((o) => o.key),
    ['fix', 'bug', 'feature'],
    'an index without the key: the first match'
  )
  // renaming the second leaves one bug, then renaming that one moves the edge
  const both = renameDecideKey(g, 'decide1', 'bug', 'chore', 0)
  assert.equal(both.edges.find((e) => e.from.node === 'decide1' && e.from.port === 'chore')?.to.node, 'tag1')
})

test('removeDecideOption: with duplicated keys, only the option at the index; the connection stays while another has the key', () => {
  const g = removeDecideOption(
    decideGraph({
      options: [
        { key: 'bug', description: 'one' },
        { key: 'bug', description: 'two' },
        { key: 'feature', description: '' }
      ]
    }),
    'decide1',
    'bug',
    0
  )
  assert.deepEqual(
    g.nodes[1].config.options.map((o) => [o.key, o.description]),
    [
      ['bug', 'two'],
      ['feature', '']
    ]
  )
  assert.equal(g.edges.find((e) => e.from.node === 'decide1' && e.from.port === 'bug')?.to.node, 'tag1')
  const last = removeDecideOption(g, 'decide1', 'bug', 0)
  assert.equal(
    last.edges.some((e) => e.from.node === 'decide1' && e.from.port === 'bug'),
    false,
    'the last bug gone: its edge goes'
  )
  assert.equal(removeDecideOption(g, 'decide1', 'nope'), g, 'no such option: the same graph')
})

test('addDecideOption: a new option with the next free key; moveDecideOption reorders', () => {
  const g = addDecideOption(
    decideGraph({
      options: [
        { key: 'option_a', description: '' },
        { key: 'option_b', description: '' }
      ]
    }),
    'decide1'
  )
  assert.deepEqual(
    decideOptions(g.nodes[1].config).map((o) => o.key),
    ['option_a', 'option_b', 'option_c']
  )
  const up = moveDecideOption(g, 'decide1', 2, -1)
  assert.deepEqual(
    decideOptions(up.nodes[1].config).map((o) => o.key),
    ['option_a', 'option_c', 'option_b']
  )
  assert.equal(moveDecideOption(g, 'decide1', 0, -1), g, 'the first cannot go up')
  assert.equal(moveDecideOption(g, 'decide1', 2, 1), g, 'the last cannot go down')
})

test('setDecideMode: yes/no has no options; leaving a mode drops the connections of ports it loses', () => {
  const yn = setDecideMode(decideGraph(), 'decide1', 'yesno')
  assert.equal(yn.nodes[1].config.mode, 'yesno')
  assert.deepEqual(yn.nodes[1].config.options, [])
  assert.equal(
    yn.edges.some((e) => e.from.node === 'decide1' && e.from.port !== 'yes' && e.from.port !== 'no'),
    false
  )
  const back = setDecideMode(yn, 'decide1', 'choice')
  assert.deepEqual(
    decideOptions(back.nodes[1].config).map((o) => o.key),
    ['option_a', 'option_b'],
    'two fresh options'
  )
  const meanings = setDecideMode(setConfig(yn, 'decide1', { yesMeans: 'ship it' }), 'decide1', 'score')
  assert.equal('yesMeans' in meanings.nodes[1].config, false, 'yes/no meanings go with yes/no')
  assert.deepEqual(
    decideOptions(meanings.nodes[1].config).map((o) => o.key),
    ['low', 'high']
  )
  const score = setDecideMode(decideGraph(), 'decide1', 'score')
  assert.deepEqual(
    decideOptions(score.nodes[1].config).map((o) => o.key),
    ['bug', 'feature'],
    'choice → score keeps the options as levels'
  )
  assert.equal(score.edges.find((e) => e.id === 'decide1-bug')?.to.node, 'tag1', '…and their connections')
})

test('thresholdConfig: a decimal as a number, anything else as typed', () => {
  assert.equal(thresholdConfig('0.75'), 0.75)
  assert.equal(thresholdConfig(' .5 '), 0.5)
  assert.equal(thresholdConfig('1'), 1)
  assert.equal(thresholdConfig(''), '')
  assert.equal(thresholdConfig('high'), 'high')
  // half-typed decimals store their number; the field keeps the text (thresholdText)
  assert.equal(thresholdConfig('0.'), 0)
  assert.equal(thresholdConfig('0.0'), 0)
  assert.equal(thresholdConfig('0.50'), 0.5)
})

test('minutesText: a time limit field keeps its typed text while it still means the stored value, else the stored value', () => {
  assert.equal(minutesText('07', 7), '07', 'a leading zero stays while typing')
  assert.equal(minutesText('15 ', 15), '15 ', 'a trailing space stays')
  assert.equal(minutesText('1.', '1.'), '1.', 'invalid text stays as typed (its check flags it)')
  assert.equal(minutesText('', undefined), '')
  assert.equal(minutesText('  ', undefined), '  ', 'blank is no limit, and stays as typed')
  assert.equal(minutesText('15', 30), '30', 'changed elsewhere (undo, another window): the stored value')
  assert.equal(minutesText('15', undefined), '', 'cleared elsewhere')
  assert.equal(minutesText('', 20), '20')
})

test('thresholdText: the typed text while it still means the stored value, else the stored value', () => {
  assert.equal(thresholdText('0.', 0), '0.', 'typing 0.8: the dot stays')
  assert.equal(thresholdText('0.0', 0), '0.0')
  assert.equal(thresholdText('0.50', 0.5), '0.50')
  assert.equal(thresholdText('high', 'high'), 'high')
  assert.equal(thresholdText('0.', 0.6), '0.6', 'changed elsewhere (undo, another window): the stored value')
  assert.equal(thresholdText('', undefined), '')
  assert.equal(thresholdText('0.5', undefined), '', 'cleared elsewhere')
})

const requestNode = (config = {}) =>
  node('request1', 'decide.request', { question: 'Ship it?', options: [{ key: 'approve', label: 'Approve' }, { key: 'reject', label: 'Reject' }], ...config }, 280, 0)
const requestGraph = (config) => ({
  nodes: [node('trigger', 'trigger.manual'), requestNode(config), node('end', 'logic.end', {}, 560, 0)],
  edges: [edge('trigger', 'next', 'request1'), edge('request1', 'approve', 'end'), edge('request1', 'reject', 'end')]
})
const opts = (g, id = 'request1') => g.nodes.find((n) => n.id === id).config.options

test('defaultConfig: a Request decision starts with Approve and Reject, no question, no time limit', () => {
  assert.deepEqual(defaultConfig('decide.request', ctx), {
    question: '',
    options: [
      { key: 'approve', label: 'Approve' },
      { key: 'reject', label: 'Reject' }
    ]
  })
  assert.equal(newNodeId('decide.request', ['request1']), 'request2')
  assert.equal(KIND_LINES['decide.request'], 'Waits for you to choose')
})

test('paletteGroups: each Decide kind follows its own feature; the group goes when it has none', () => {
  const decideKinds = (groups) => groups.find((g) => g.group === 'decide')?.kinds
  assert.deepEqual(decideKinds(paletteGroups(true, true)), ['decide.ask', 'decide.request'])
  assert.deepEqual(decideKinds(paletteGroups(true, false)), ['decide.ask'])
  assert.deepEqual(decideKinds(paletteGroups(false, true)), ['decide.request'])
  assert.equal(decideKinds(paletteGroups(false, false)), undefined)
  assert.deepEqual(decideKinds(paletteGroups(true)), ['decide.ask'], 'without the second flag, no Request decision (fail safe)')
  assert.equal(quickAddItems(base(), 'request', paletteGroups(true, false)).includes('decide.request'), false)
  assert.equal(quickAddItems(base(), 'request', paletteGroups(false, true)).includes('decide.request'), true)
  assert.equal(quickAddItems(base(), '').includes('decide.request'), false, 'without groups, none')
})

test('decideKeyProblem: a Request decision reserves timeout and error, not low_confidence', () => {
  const reserved = reservedKeys('decide.request')
  assert.deepEqual([...reserved], [...REQUEST_RESERVED_KEYS])
  assert.match(decideKeyProblem(['approve', 'reject'], 0, 'timeout', reserved), /taken/)
  assert.match(decideKeyProblem(['approve', 'reject'], 0, 'error', reserved), /taken/)
  assert.equal(decideKeyProblem(['approve', 'reject'], 0, 'low_confidence', reserved), null)
  assert.equal(decideKeyProblem(['approve', 'reject'], 0, 'timeout'), null, 'a Decide step may use timeout')
  assert.match(decideKeyProblem(['approve', 'reject'], 0, 'low_confidence'), /taken/, 'a Decide step reserves low_confidence')
})

test('renameDecideKey on a Request decision: the label stays, the connection moves; a reserved key is refused', () => {
  const g = renameDecideKey(requestGraph(), 'request1', 'approve', 'ship', 0)
  assert.deepEqual(opts(g), [
    { key: 'ship', label: 'Approve' },
    { key: 'reject', label: 'Reject' }
  ])
  assert.deepEqual(
    g.edges.find((e) => e.from.node === 'request1' && e.from.port === 'ship'),
    { id: 'request1-ship', from: { node: 'request1', port: 'ship' }, to: { node: 'end' } }
  )
  assert.equal(g.edges.some((e) => e.from.port === 'approve'), false)
  assert.equal(renameDecideKey(requestGraph(), 'request1', 'approve', 'timeout'), null)
})

test('removeDecideOption, addDecideOption, moveDecideOption on a Request decision keep the labels', () => {
  const removed = removeDecideOption(requestGraph(), 'request1', 'reject', 1)
  assert.deepEqual(opts(removed), [{ key: 'approve', label: 'Approve' }])
  assert.equal(removed.edges.some((e) => e.from.port === 'reject'), false)
  const added = addDecideOption(requestGraph(), 'request1')
  assert.deepEqual(opts(added).at(-1), { key: 'option_a', label: '' })
  const moved = moveDecideOption(requestGraph(), 'request1', 0, 1)
  assert.deepEqual(opts(moved).map((o) => o.label), ['Reject', 'Approve'])
  const g = requestGraph()
  assert.equal(setDecideMode(g, 'request1', 'yesno'), g, 'a Request decision has no mode')
})

test('Request decision options with a duplicate key: act on the one row; its connection stays while the key remains', () => {
  const dup = {
    ...requestGraph(),
    nodes: [
      node('trigger', 'trigger.manual'),
      requestNode({ options: [{ key: 'approve', label: 'Yes' }, { key: 'approve', label: 'Sure' }, { key: 'reject', label: 'No' }] }),
      node('end', 'logic.end', {}, 560, 0)
    ]
  }
  const renamed = renameDecideKey(dup, 'request1', 'approve', 'ship', 1)
  assert.deepEqual(opts(renamed).map((o) => [o.key, o.label]), [['approve', 'Yes'], ['ship', 'Sure'], ['reject', 'No']])
  assert.ok(renamed.edges.some((e) => e.from.port === 'approve'), 'another option still has approve')
  const removed = removeDecideOption(dup, 'request1', 'approve', 1)
  assert.deepEqual(opts(removed).map((o) => o.label), ['Yes', 'No'])
  assert.ok(removed.edges.some((e) => e.from.port === 'approve'))
})

test('setRequestTimeout: a time limit adds the timeout way out; clearing it drops its connection, in one graph', () => {
  const on = setRequestTimeout(requestGraph(), 'request1', 30)
  assert.equal(on.nodes[1].config.timeoutMinutes, 30)
  const wired = connect(on, 'request1', 'timeout', 'end')
  assert.ok(wired.edges.some((e) => e.from.port === 'timeout'))
  const off = setRequestTimeout(wired, 'request1', undefined)
  assert.equal('timeoutMinutes' in off.nodes[1].config, false)
  assert.equal(off.edges.some((e) => e.from.port === 'timeout'), false)
  assert.equal(setRequestTimeout(requestGraph(), 'request1', '3x').nodes[1].config.timeoutMinutes, '3x', 'typed text kept for the check to flag')
  for (const blank of ['', '  ']) {
    const cleared = setRequestTimeout(wired, 'request1', blank)
    assert.equal('timeoutMinutes' in cleared.nodes[1].config, false, `cleared by ${JSON.stringify(blank)}: no timeout port`)
    assert.equal(cleared.edges.some((e) => e.from.port === 'timeout'), false)
  }
  const ask = decideGraph()
  assert.equal(setRequestTimeout(ask, 'decide1', 30), ask, 'only a Request decision has a time limit')
})

test('defaultConfig: a new schedule takes the context\'s time zone, else this computer\'s (localTimeZone)', () => {
  assert.deepEqual(defaultConfig('trigger.schedule', { ...ctx, timeZone: 'Europe/Paris' }), { cron: '0 9 * * 1-5', timeZone: 'Europe/Paris' })
  assert.equal(defaultConfig('trigger.schedule', ctx).timeZone, localTimeZone())
  assert.ok(localTimeZone().length > 0)
  assert.deepEqual(NODE_DEFS['trigger.schedule'].check(defaultConfig('trigger.schedule', { ...ctx, timeZone: 'UTC' })), [])
})

test('localTimeZone: UTC when Intl can\'t say', () => {
  const real = Intl.DateTimeFormat
  try {
    Intl.DateTimeFormat = function () {
      throw new RangeError('no time zone data')
    }
    assert.equal(localTimeZone(), 'UTC')
  } finally {
    Intl.DateTimeFormat = real
  }
})

test('triggerChoices and the quick-add follow the event-trigger gate (Task 1\'s paletteGroups)', () => {
  const empty = { nodes: [], edges: [] }
  assert.deepEqual(quickAddItems(empty, 'schedule', paletteGroups(false, false, true)), ['trigger.schedule'])
  assert.deepEqual(quickAddItems(empty, 'schedule', paletteGroups(false, false)), [])
  assert.deepEqual(triggerChoices(false), ['trigger.manual'])
  assert.deepEqual(triggerChoices(true), ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task'])
})

test('replaceTrigger: the one trigger becomes another kind in its place, with that kind\'s defaults; its next connection stays', () => {
  const g = {
    nodes: [node('trigger', 'trigger.manual', { allowNoWorktree: true }, 10, 20), node('end', 'logic.end', {}, 280, 0)],
    edges: [edge('trigger', 'next', 'end')]
  }
  const r = replaceTrigger(g, 'trigger.pr', ctx)
  assert.equal(r.id, 'trigger')
  assert.deepEqual(r.graph.nodes[0], { id: 'trigger', kind: 'trigger.pr', position: { x: 10, y: 20 }, config: { events: ['checksFailed'] } })
  assert.deepEqual(r.graph.nodes[1], g.nodes[1])
  assert.deepEqual(r.graph.edges, g.edges)
  assert.deepEqual(validateWorkflow({ inputs: [], ...replaceTrigger(g, 'trigger.task', ctx).graph }).filter((p) => p.severity === 'error'), [])
  assert.equal(replaceTrigger(g, 'trigger.manual', ctx), null, 'already that kind')
  assert.equal(replaceTrigger(g, 'logic.end', ctx), null, 'not a trigger kind')
  assert.equal(replaceTrigger({ nodes: [node('end', 'logic.end')], edges: [] }, 'trigger.pr', ctx), null, 'no trigger to replace')
  assert.equal(g.nodes[0].kind, 'trigger.manual', 'its input is left alone')
  // A stale edge from a port the new kind doesn't have goes with the swap
  const stale = { ...g, edges: [...g.edges, edge('trigger', 'error', 'end')] }
  assert.deepEqual(replaceTrigger(stale, 'trigger.schedule', { ...ctx, timeZone: 'UTC' }).graph.edges, g.edges)
})

test('replaceTriggerOptions: the other triggers this server runs; a trigger it doesn\'t run shows as itself, never as another', () => {
  // With the gate: a placeholder, then the other kinds
  const on = replaceTriggerOptions('trigger.schedule', triggerChoices(true))
  assert.equal(on.value, '')
  assert.deepEqual(on.options.map((o) => o.value), ['', 'trigger.manual', 'trigger.pr', 'trigger.task'])
  assert.equal(on.options[0].label, 'Choose another trigger…')
  assert.equal(on.options[1].label, NODE_DEFS['trigger.manual'].label)
  // Without it: the event trigger is the selected option, marked and not choosable; Run by hand is still offered
  const off = replaceTriggerOptions('trigger.pr', triggerChoices(false))
  assert.equal(off.value, 'trigger.pr')
  assert.deepEqual(off.options, [
    { value: 'trigger.pr', label: `${NODE_DEFS['trigger.pr'].label} (needs a newer server)`, disabled: true },
    { value: 'trigger.manual', label: NODE_DEFS['trigger.manual'].label }
  ])
  // Nothing else to pick: no select
  assert.equal(replaceTriggerOptions('trigger.manual', triggerChoices(false)), null)
})

test('prEventsWith: a PR trigger\'s events with one ticked or unticked, in the fixed order; anything unknown dropped', () => {
  assert.deepEqual(prEventsWith(['merged'], 'checksFailed', true), ['checksFailed', 'merged'])
  assert.deepEqual(prEventsWith(['checksFailed', 'merged'], 'checksFailed', false), ['merged'])
  assert.deepEqual(prEventsWith(['merged'], 'merged', false), [], 'none left: its check says so')
  assert.deepEqual(prEventsWith(['merged'], 'merged', true), ['merged'])
  assert.deepEqual(prEventsWith('junk', 'closed', true), ['closed'])
  assert.deepEqual(prEventsWith(['bogus', 'closed'], 'comments', true), ['comments', 'closed'])
})

test("the ticket trigger (W3c): defaults, id and line; in the palette and Replace trigger only with workflowTicketTrigger", () => {
  assert.deepEqual(defaultConfig('trigger.ticket', ctx), { to: [], from: [] })
  assert.deepEqual(NODE_DEFS['trigger.ticket'].check(defaultConfig('trigger.ticket', ctx)).map((p) => p.field), ['to'], 'To is left to pick')
  assert.equal(newNodeId('trigger.ticket', ['ticket1']), 'ticket2')
  assert.equal(KIND_LINES['trigger.ticket'], "Starts when a linked ticket's status changes")
  const triggers = (groups) => groups.find((g) => g.group === 'trigger')?.kinds ?? []
  assert.equal(triggers(PALETTE).at(-1), 'trigger.ticket')
  assert.equal(triggers(paletteGroups(true, true, true, true)).includes('trigger.ticket'), false, 'not without the fifth flag')
  assert.deepEqual(triggers(paletteGroups(true, true, true, true, true)), ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task', 'trigger.ticket'])
  assert.deepEqual(quickAddItems({ nodes: [], edges: [] }, 'ticket', paletteGroups(false, false, true)).includes('trigger.ticket'), false)
  assert.deepEqual(quickAddItems({ nodes: [], edges: [] }, 'ticket', paletteGroups(false, false, true, false, true)).includes('trigger.ticket'), true)
  assert.deepEqual(triggerChoices(true, true), ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task', 'trigger.ticket'])
  assert.deepEqual(triggerChoices(true), ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task'])
  // A stored ticket trigger on a server without it: itself, marked, not choosable
  const off = replaceTriggerOptions('trigger.ticket', triggerChoices(true))
  assert.deepEqual(off.options[0], { value: 'trigger.ticket', label: "When a ticket's status changes (needs a newer server)", disabled: true })
  assert.equal(off.value, 'trigger.ticket')
  assert.deepEqual(replaceTriggerOptions('trigger.ticket', triggerChoices(true, true)).options.map((o) => o.value), ['', 'trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task'])
  const g = { nodes: [node('trigger', 'trigger.manual'), node('end', 'logic.end', {}, 280, 0)], edges: [edge('trigger', 'next', 'end')] }
  assert.deepEqual(replaceTrigger(g, 'trigger.ticket', ctx).graph.nodes[0].config, { to: [], from: [] })
})

test('Read ticket: default config, id base, offered only with workflowReadTicket', () => {
  assert.deepEqual(defaultConfig('action.readTicket', ctx), { ticket: '' })
  assert.equal(newNodeId('action.readTicket', []), 'read1')
  const actions = (readTicket) => paletteGroups(true, true, true, true, true, true, true, true, true, readTicket).find((g) => g.group === 'action').kinds
  assert.equal(actions(false).includes('action.readTicket'), false)
  assert.equal(actions(true).includes('action.readTicket'), true)
  assert.ok(actions(true).indexOf('action.readTicket') < actions(true).indexOf('action.setTicket'), 'next to the other ticket steps, before Set ticket')
})

const NOTE = { id: 'n1', position: { x: 0, y: 0 }, size: { w: 200, h: 120 }, text: 'x', color: 'yellow' }
const FRAME = { id: 'f1', position: { x: -40, y: -60 }, size: { w: 400, h: 300 }, label: 'L', color: 'grey' }
const boardGraph = () => graphOf({
  nodes: [{ id: 'trigger', kind: 'trigger.manual', position: { x: 0, y: 0 }, config: {} }, { id: 'end', kind: 'logic.end', position: { x: 280, y: 0 }, config: {} }],
  edges: [],
  notes: [NOTE],
  frames: [FRAME]
})

test('graphOf reads notes and frames ([] when absent)', () => {
  assert.deepEqual(graphOf({ nodes: [], edges: [] }), { nodes: [], edges: [], notes: [], frames: [] })
  assert.deepEqual(boardGraph().notes, [NOTE])
})

test('step edits keep the board', () => {
  const g = boardGraph()
  for (const next of [
    moveNodes(g, new Map([['end', { x: 300, y: 0 }]])),
    connect(g, 'trigger', 'next', 'end'),
    removeElements(g, ['end'], []),
    setConfig(g, 'end', { outcome: 'failed' })
  ]) assert.deepEqual([next.notes, next.frames], [[NOTE], [FRAME]])
})

test('sameGraph compares notes and frames', () => {
  const g = boardGraph()
  assert.equal(sameGraph(g, structuredClone(g)), true)
  assert.equal(sameGraph(g, { ...g, notes: [{ ...NOTE, text: 'y' }] }), false)
  assert.equal(sameGraph(g, { ...g, frames: [] }), false)
  assert.equal(sameGraph({ nodes: [], edges: [] }, { nodes: [], edges: [], notes: [], frames: [] }), true)
})

test('Set ticket assignee: default config (me), id base, line; offered only with workflowWrites and workflowTicketAssignee, after Set ticket status', () => {
  assert.deepEqual(defaultConfig('action.setTicketAssignee', ctx), { assignee: 'me' })
  assert.deepEqual(NODE_DEFS['action.setTicketAssignee'].check(defaultConfig('action.setTicketAssignee', ctx)), [], 'the default is ready to run')
  assert.equal(newNodeId('action.setTicketAssignee', []), 'assign1')
  assert.equal(KIND_LINES['action.setTicketAssignee'], 'Assigns the linked ticket to you, nobody or a person')
  const actions = (writes, assignee) => paletteGroups(true, true, true, writes, true, true, true, true, true, true, false, assignee).find((g) => g.group === 'action').kinds
  assert.equal(actions(true, false).includes('action.setTicketAssignee'), false)
  assert.equal(actions(false, true).includes('action.setTicketAssignee'), false)
  const on = actions(true, true)
  assert.equal(on.indexOf('action.setTicketAssignee'), on.indexOf('action.setTicketStatus') + 1)
  assert.deepEqual(quickAddItems(base(), 'assignee', paletteGroups(true, true, true, true, true, true, true, true, true, true, false, true)), ['action.setTicketAssignee'])
})

test('paletteGroups: Run workflow only with workflowSubruns (the 13th argument)', () => {
  const actions = (g) => g.find((x) => x.group === 'action')?.kinds ?? []
  assert.equal(actions(paletteGroups(true, true, true, true, true, true, true, true, true, true, true, true, true)).includes('action.runWorkflow'), true)
  assert.equal(actions(paletteGroups(true, true, true, true, true, true, true, true, true, true, true, true, false)).includes('action.runWorkflow'), false)
  assert.equal(actions(paletteGroups(true, true, true, true, true, true, true, true, true, true, true, true)).includes('action.runWorkflow'), false)
})
