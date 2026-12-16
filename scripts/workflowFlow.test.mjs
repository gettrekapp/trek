// scripts/workflowFlow.test.mjs — the graph as React Flow draws it, and a run's marks (src/renderer/src/workflowFlow.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { boardFlowNodes, flowEdges, flowNodes, runMarks } from '../src/renderer/src/workflowFlow.ts'
import { validateWorkflow } from '../src/shared/workflows/validate.ts'

const node = (id, kind, config = {}, x = 0, y = 0) => ({ id, kind, position: { x, y }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const graph = {
  nodes: [
    node('trigger', 'trigger.manual'),
    node('shell1', 'action.shell', { command: '' }, 280, 0),
    node('if1', 'logic.if', { condition: 'steps.shell1.exitCode == 0' }, 560, 0),
    node('tag1', 'action.setTag', { tag: 'In Review' }, 840, -80),
    node('end', 'logic.end', {}, 1120, 0),
    node('odd', 'mystery.kind', {}, 0, 300)
  ],
  edges: [
    edge('trigger', 'next', 'shell1'),
    edge('shell1', 'next', 'if1'),
    edge('if1', 'true', 'tag1'),
    edge('if1', 'false', 'end'),
    edge('tag1', 'next', 'end'),
    edge('shell1', 'nope', 'end'),
    edge('tag1', 'other', 'gone'),
    edge('end', 'next', 'trigger')
  ]
}

test('flowNodes: a card per step with its label, group, summary, ports and problem counts', () => {
  const problems = validateWorkflow({ inputs: [], ...graph })
  const nodes = flowNodes(graph, problems)
  assert.deepEqual(nodes.map((n) => n.id), ['trigger', 'shell1', 'if1', 'tag1', 'end', 'odd'])
  const [trigger, shell, iff, , end, odd] = nodes
  assert.deepEqual(trigger, {
    id: 'trigger',
    type: 'step',
    position: { x: 0, y: 0 },
    deletable: false,
    data: { nodeId: 'trigger', label: 'Run by hand', group: 'trigger', summary: 'On a worktree', ports: ['next'], hasInput: false, unreachable: false, errors: 0, warnings: 0, status: null }
  })
  assert.equal(shell.data.summary, 'No command yet')
  assert.ok(shell.data.errors >= 1)
  assert.equal(shell.deletable, true)
  assert.deepEqual(iff.data.ports, ['true', 'false'])
  assert.deepEqual(end.data.ports, [])
  assert.deepEqual([odd.data.label, odd.data.group, odd.data.ports, odd.data.hasInput], ['mystery.kind', 'unknown', [], true])
})

test('flowNodes: a step the trigger cannot reach is marked; the trigger never is', () => {
  assert.deepEqual(flowNodes(graph, []).map((n) => [n.id, n.data.unreachable]), [['trigger', false], ['shell1', false], ['if1', false], ['tag1', false], ['end', false], ['odd', true]])
  const cut = { nodes: [...graph.nodes, node('wait1', 'logic.wait', { minutes: 5 })], edges: [...graph.edges.filter((e) => e.id !== 'trigger-next'), edge('wait1', 'next', 'end')] }
  assert.deepEqual(flowNodes(cut, []).filter((n) => n.data.unreachable).map((n) => n.id), ['shell1', 'if1', 'tag1', 'end', 'odd', 'wait1'])
  const alone = { nodes: [node('trigger', 'trigger.manual')], edges: [] }
  assert.equal(flowNodes(alone, [])[0].data.unreachable, false)
})

test('flowNodes: a run\'s status per step', () => {
  const nodes = flowNodes(graph, [], new Map([['shell1', 'succeeded'], ['if1', 'failed']]))
  assert.deepEqual(nodes.map((n) => n.data.status), [null, 'succeeded', 'failed', null, null, null])
})

test('flowEdges: drawable connections only; a port label where a step has more than one way out; taken and error marks', () => {
  const edges = flowEdges(graph)
  assert.deepEqual(edges.map((e) => e.id), ['trigger-next', 'shell1-next', 'if1-true', 'if1-false', 'tag1-next'])
  assert.deepEqual(edges[2], { id: 'if1-true', source: 'if1', sourceHandle: 'true', target: 'tag1', label: 'true' })
  assert.equal('label' in edges[0], false)
  const routed = { nodes: graph.nodes.map((n) => (n.id === 'shell1' ? { ...n, onError: 'route' } : n)), edges: [...graph.edges, edge('shell1', 'error', 'end')] }
  const withError = flowEdges(routed, new Set(['trigger-next', 'shell1-error']))
  assert.equal(withError.find((e) => e.id === 'trigger-next').className, 'taken')
  assert.equal(withError.find((e) => e.id === 'shell1-error').className, 'port-error taken')
  assert.equal(withError.find((e) => e.id === 'shell1-error').label, 'error')
})

test('runMarks: each step\'s last status; the connections taken from one record to the next', () => {
  const run = {
    snapshot: { inputs: [], nodes: graph.nodes, edges: graph.edges },
    steps: [
      { nodeId: 'trigger', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1 },
      { nodeId: 'shell1', kind: 'action.shell', status: 'succeeded', port: 'next', startedAt: 2 },
      { nodeId: 'if1', kind: 'logic.if', status: 'succeeded', port: 'false', startedAt: 3 },
      { nodeId: 'end', kind: 'logic.end', status: 'succeeded', startedAt: 4 }
    ]
  }
  const marks = runMarks(run)
  assert.deepEqual([...marks.status], [['trigger', 'succeeded'], ['shell1', 'succeeded'], ['if1', 'succeeded'], ['end', 'succeeded']])
  assert.deepEqual([...marks.taken], ['trigger-next', 'shell1-next', 'if1-false'])
  const failed = runMarks({ ...run, steps: [run.steps[0], { ...run.steps[1], status: 'failed', port: undefined }] })
  assert.deepEqual([...failed.status], [['trigger', 'succeeded'], ['shell1', 'failed']])
  assert.deepEqual([...failed.taken], ['trigger-next'])
})

test('runMarks: a looping step has its last status and every connection it took', () => {
  const loop = {
    nodes: [node('trigger', 'trigger.manual'), node('a', 'action.shell', { command: 'x' }), node('b', 'action.shell', { command: 'y' })],
    edges: [edge('trigger', 'next', 'a'), edge('a', 'next', 'b'), edge('b', 'next', 'a')]
  }
  const rec = (nodeId, status, port) => ({ nodeId, kind: nodeId === 'trigger' ? 'trigger.manual' : 'action.shell', status, port, startedAt: 1 })
  const marks = runMarks({
    snapshot: { inputs: [], ...loop },
    steps: [rec('trigger', 'succeeded', 'next'), rec('a', 'succeeded', 'next'), rec('b', 'succeeded', 'next'), rec('a', 'failed', undefined)]
  })
  assert.equal(marks.status.get('a'), 'failed')
  assert.equal(marks.status.get('b'), 'succeeded')
  assert.deepEqual([...marks.taken].sort(), ['a-next', 'b-next', 'trigger-next'])
  assert.deepEqual([...marks.runs], [['trigger', 1], ['a', 2], ['b', 1]])
})

test('runMarks: a failed step that continued marks failed and still takes its connection', () => {
  const flow = {
    nodes: [node('trigger', 'trigger.manual'), node('a', 'action.shell', { command: 'x' }, 0, 0), node('b', 'action.shell', { command: 'y' }), node('end', 'logic.end')],
    edges: [edge('trigger', 'next', 'a'), edge('a', 'next', 'b'), edge('b', 'next', 'end')]
  }
  flow.nodes[1].onError = 'continue'
  const rec = (nodeId, kind, status, port) => ({ nodeId, kind, status, port, startedAt: 1 })
  const marks = runMarks({
    snapshot: { inputs: [], ...flow },
    steps: [rec('trigger', 'trigger.manual', 'succeeded', 'next'), rec('a', 'action.shell', 'failed', 'next'), rec('b', 'action.shell', 'succeeded', 'next'), rec('end', 'logic.end', 'succeeded')]
  })
  assert.equal(marks.status.get('a'), 'failed')
  assert.deepEqual([...marks.taken], ['trigger-next', 'a-next', 'b-next'])
})

test('runMarks: a Decide step’s answer and confidence as its card’s result; flowNodes shows it', () => {
  const g = {
    nodes: [node('trigger', 'trigger.manual'), node('d', 'decide.ask', { mode: 'choice', question: 'q', options: [{ key: 'bug', description: '' }, { key: 'feature', description: '' }], state: [], threshold: 0.6, provider: 'auto' }), node('end', 'logic.end')],
    edges: [edge('trigger', 'next', 'd'), edge('d', 'bug', 'end'), edge('d', 'feature', 'end')]
  }
  const run = {
    snapshot: { inputs: [], ...g },
    steps: [
      { nodeId: 'trigger', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1 },
      { nodeId: 'd', kind: 'decide.ask', status: 'succeeded', port: 'bug', outputs: { answer: 'bug', confidence: 0.8234, reason: '', provider: 'jev' }, startedAt: 2 },
      { nodeId: 'end', kind: 'logic.end', status: 'succeeded', startedAt: 3 }
    ]
  }
  const marks = runMarks(run)
  assert.equal(marks.result.get('d'), 'bug · 0.82')
  assert.equal(marks.result.has('trigger'), false, 'only Decide steps have one')
  const cards = flowNodes(g, [], marks.status, marks.result)
  assert.equal(cards.find((c) => c.id === 'd').data.result, 'bug · 0.82')
  assert.equal('result' in cards.find((c) => c.id === 'end').data, false)
  assert.equal('result' in flowNodes(g, [])[1].data, false, 'the editor’s cards have none')
  const failed = runMarks({ ...run, steps: [run.steps[0], { nodeId: 'd', kind: 'decide.ask', status: 'failed', error: 'TypeSafe rejected the key', startedAt: 2 }] })
  assert.equal(failed.result.has('d'), false, 'no answer, no result')
  const invalid = runMarks({
    ...run,
    steps: [run.steps[0], { nodeId: 'd', kind: 'decide.ask', status: 'succeeded', port: 'low_confidence', outputs: { answer: null, confidence: 0, reason: 'not an option', provider: 'agent' }, startedAt: 2 }]
  })
  assert.equal(invalid.result.get('d'), 'no answer', 'an invalid agent reply routed to low_confidence')
  const again = runMarks({ ...run, steps: [...run.steps, { nodeId: 'd', kind: 'decide.ask', status: 'failed', error: 'x', startedAt: 4 }] })
  assert.equal(again.result.has('d'), false, 'its last record counts')
})

test('runMarks: a Request decision step’s answer as its card’s result; "timed out" when nobody answered', () => {
  const run = (outputs, port) => ({
    snapshot: { inputs: [], nodes: [], edges: [] },
    steps: [{ nodeId: 'request1', kind: 'decide.request', status: 'succeeded', port, outputs, startedAt: 1 }]
  })
  assert.equal(runMarks(run({ answer: 'approve', answeredBy: 'desktop' }, 'approve')).result.get('request1'), 'approve')
  assert.equal(runMarks(run({ answer: 'timeout', answeredBy: '' }, 'timeout')).result.get('request1'), 'timed out')
  const waiting = { snapshot: { inputs: [], nodes: [], edges: [] }, steps: [{ nodeId: 'request1', kind: 'decide.request', status: 'waiting', startedAt: 1 }] }
  assert.equal(runMarks(waiting).result.has('request1'), false, 'no result while it waits')
})

test('runMarks: the last step waiting on its own work is running; on a decision, waiting', () => {
  const run = { snapshot: { nodes: [], edges: [] }, steps: [{ nodeId: 'w', kind: 'logic.wait', status: 'waiting', startedAt: 1 }] }
  assert.equal(runMarks({ ...run, wait: { kind: 'time', at: 9 } }).status.get('w'), 'running')
  assert.equal(runMarks({ ...run, wait: { kind: 'decision', question: 'q', options: [] } }).status.get('w'), 'waiting')
})
test('boardFlowNodes: frames first (behind, dragged by the head), then notes; sized; editable flag', () => {
  const graph = {
    nodes: [], edges: [],
    notes: [{ id: 'n1', position: { x: 1, y: 2 }, size: { w: 200, h: 120 }, text: 'Hi', color: 'yellow' }],
    frames: [{ id: 'f1', position: { x: 3, y: 4 }, size: { w: 480, h: 300 }, label: 'L', color: 'grey' }]
  }
  assert.deepEqual(boardFlowNodes(graph, true), [
    { id: 'frame:f1', type: 'frame', position: { x: 3, y: 4 }, width: 480, height: 300, zIndex: -1, dragHandle: '.wf-frame-head', deletable: true, data: { boardId: 'f1', label: 'L', color: 'grey', editable: true } },
    { id: 'note:n1', type: 'note', position: { x: 1, y: 2 }, width: 200, height: 120, zIndex: 1, deletable: true, data: { boardId: 'n1', text: 'Hi', color: 'yellow', editable: true } }
  ])
  assert.equal(boardFlowNodes(graph, false)[0].deletable, false)
  assert.deepEqual(boardFlowNodes({ nodes: [], edges: [] }, true), [])
})

test('runMarks (2c-1): a node\'s result line says where it ran, or that its worker is offline', () => {
  const marks = runMarks({
    snapshot: { inputs: [], nodes: graph.nodes, edges: graph.edges },
    steps: [{ nodeId: 'ag', kind: 'action.startAgent', status: 'waiting', startedAt: 1, server: { id: 'wk1', name: 'mac-mini' }, offline: true }]
  })
  assert.equal(marks.result.get('ag'), 'mac-mini offline')
})

test('runMarks (run handling): set-aside records are left out of the card status, the ×N count and the path taken', () => {
  const flow = {
    nodes: [node('trigger', 'trigger.manual'), node('w', 'logic.wait', { minutes: 1 }), node('sh', 'action.shell', { command: 'x' }), node('end', 'logic.end')],
    edges: [edge('trigger', 'next', 'w'), edge('w', 'next', 'sh'), edge('sh', 'next', 'end')]
  }
  const r = (nodeId, kind, status, extra = {}) => ({ nodeId, kind, status, startedAt: 1, ...extra })
  // The Wait retried, then a Run from here on the failed command, running again
  const marks = runMarks({
    snapshot: { inputs: [], ...flow },
    steps: [
      r('trigger', 'trigger.manual', 'succeeded', { port: 'next' }),
      r('w', 'logic.wait', 'cancelled', { setAside: true }),
      r('w', 'logic.wait', 'succeeded', { port: 'next' }),
      r('sh', 'action.shell', 'failed', { setAside: true }),
      r('sh', 'action.shell', 'running')
    ]
  })
  assert.deepEqual([...marks.status], [['trigger', 'succeeded'], ['w', 'succeeded'], ['sh', 'running']])
  assert.deepEqual([...marks.runs], [['trigger', 1], ['w', 1], ['sh', 1]])
  assert.deepEqual([...marks.taken], ['trigger-next', 'w-next'])
  // Run from here on the Wait after the command failed: the old way on from the Wait is not marked, the command not at all
  const rerun = runMarks({
    snapshot: { inputs: [], ...flow },
    steps: [
      r('trigger', 'trigger.manual', 'succeeded', { port: 'next' }),
      r('w', 'logic.wait', 'succeeded', { port: 'next', setAside: true }),
      r('sh', 'action.shell', 'failed', { setAside: true }),
      r('w', 'logic.wait', 'waiting')
    ]
  })
  assert.deepEqual([...rerun.status], [['trigger', 'succeeded'], ['w', 'running']])
  assert.deepEqual([...rerun.taken], ['trigger-next'])
})
