// scripts/workflowSessionReuse.test.mjs — session reuse (Start agent / Start agents' reuse, reusePrompt) and Close sessions:
// the registry's definitions and the checker.
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_DEFS } from '../src/shared/workflows/registry.ts'
import { validateWorkflow } from '../src/shared/workflows/validate.ts'
import { agentsLabel } from '../src/shared/workflows/runs.ts'
import { defaultConfig, newNodeId, paletteGroups, KIND_LINES } from '../src/renderer/src/workflowGraph.ts'
import { closeSources } from '../src/renderer/src/workflowScope.ts'
import { nodeSummary } from '../src/renderer/src/workflows.ts'

const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const wf = (nodes, edges) => ({ id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0 })
const line = (steps) => {
  const nodes = [node('t', 'trigger.manual'), ...steps, node('end', 'logic.end')]
  return wf(nodes, nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id)))
}
const team = (over = {}) => node('team', 'action.startAgents', { agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'nami', prompt: 'Plan' }], wait: true, ...over })
const errors = (w) => validateWorkflow(w).filter((p) => p.severity === 'error')

test('Close sessions is an action with a next port, a closed output, side effects, no wait and no worktree', () => {
  const d = NODE_DEFS['action.closeSessions']
  assert.deepEqual([d.group, d.label, d.ports({}), d.sideEffects, d.waits({}), d.needsWorktree], ['action', 'Close sessions', ['next'], true, false, false])
  assert.deepEqual(Object.keys(d.outputs({})), ['closed'])
})

test("Close sessions' from: 1 or more step ids, each once", () => {
  const check = NODE_DEFS['action.closeSessions'].check
  assert.deepEqual(check({ from: ['team'] }), [])
  for (const from of [undefined, [], [''], 'team']) assert.equal(check({ from })[0]?.field, 'from')
  assert.equal(check({ from: ['team', 'team'] })[0]?.message, 'A step is listed twice')
})

test('Close sessions needs each from to be a Start agent, Start agents or Work through findings step before it on every path', () => {
  assert.deepEqual(errors(line([team(), node('close', 'action.closeSessions', { from: ['team'] })])), [])
  const fix = node('fix', 'action.workFindings', { from: ['team'], where: 'new', prompt: 'Fix {{ finding.title }}' })
  assert.deepEqual(errors(line([team(), fix, node('close', 'action.closeSessions', { from: ['team', 'fix'] })])), [])
  const after = errors(line([node('close', 'action.closeSessions', { from: ['team'] }), team()]))
  assert.equal(after[0]?.message, 'Close sessions needs team to be a Start agent, Start agents or Work through findings step that runs before it on every path')
  const shell = errors(line([node('sh', 'action.shell', { command: 'true' }), node('close', 'action.closeSessions', { from: ['sh'] })]))
  assert.equal(shell[0]?.field, 'from')
})

test('reuse must be yes or no; reusePrompt is a template checked like the prompt', () => {
  for (const kind of ['action.startAgent', 'action.startAgents']) {
    const base = kind === 'action.startAgent' ? { prompt: 'Go' } : team().config
    const check = NODE_DEFS[kind].check
    assert.deepEqual(check({ ...base, reuse: true, reusePrompt: 'Again' }), [])
    assert.equal(check({ ...base, reuse: 'yes' }).find((p) => p.field === 'reuse')?.message, 'Reuse sessions must be yes or no')
    assert.ok(NODE_DEFS[kind].expressions({ ...base, reusePrompt: 'Check {{ worktree.branch }}' }).some((f) => f.field === 'reusePrompt' && f.kind === 'template'))
  }
  const bad = errors(line([team({ reuse: true, reusePrompt: '{{ nope.x }}' })]))
  assert.equal(bad[0]?.field, 'reusePrompt')
})

test("Close sessions' from: a step that runs on only one branch of an If, or a missing step, is the from problem", () => {
  const nodes = [
    node('t', 'trigger.manual'),
    node('check', 'logic.if', { condition: 'worktree.branch == "x"' }),
    team(),
    node('close', 'action.closeSessions', { from: ['team'] }),
    node('end', 'logic.end')
  ]
  const edges = [edge('t', 'next', 'check'), edge('check', 'true', 'team'), edge('team', 'next', 'close'), edge('check', 'false', 'close'), edge('close', 'next', 'end')]
  const branch = errors(wf(nodes, edges)).filter((p) => p.field === 'from')
  assert.deepEqual(branch.map((p) => [p.nodeId, p.message]), [['close', 'Close sessions needs team to be a Start agent, Start agents or Work through findings step that runs before it on every path']])
  const missing = errors(line([team(), node('close', 'action.closeSessions', { from: ['ghost'] })])).filter((p) => p.field === 'from')
  assert.deepEqual(missing.map((p) => p.message), ['Close sessions needs ghost to be a Start agent, Start agents or Work through findings step that runs before it on every path'])
})


test('agentsLabel says how many agents were reused', () => {
  const step = (over) => ({ kind: 'action.startAgents', status: 'succeeded', outputs: { agents: { luffy: { sessionId: 's1', status: 'done' }, nami: { sessionId: 's2', status: 'done' } } }, ...over })
  assert.equal(agentsLabel(step({ inputs: { reused: ['luffy'] } })), '2 agents · all done · 1 reused')
  assert.equal(agentsLabel(step({ inputs: { reused: ['luffy', 'nami'] } })), '2 agents · all done · all reused')
  assert.equal(agentsLabel(step({})), '2 agents · all done')
})


test('the palette offers Close sessions only with workflowSessionReuse; its default, id and line', () => {
  const kinds = (on) => paletteGroups(true, true, true, true, true, true, true, true, true, true, on).flatMap((g) => g.kinds)
  assert.equal(kinds(false).includes('action.closeSessions'), false)
  const on = kinds(true)
  assert.equal(on.indexOf('action.closeSessions'), on.indexOf('action.workFindings') + 1)
  assert.deepEqual(defaultConfig('action.closeSessions', { repositoryIds: [], tagIds: [] }), { from: [] })
  assert.equal(newNodeId('action.closeSessions', []), 'close1')
  assert.equal(KIND_LINES['action.closeSessions'], 'Closes the sessions steps started')
})

test('closeSources lists Start agent, Start agents and Work through findings steps before it', () => {
  const nd = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
  const ed = (from, to) => ({ id: `${from}-next`, from: { node: from, port: 'next' }, to: { node: to } })
  const nodes = [
    nd('t', 'trigger.manual'),
    nd('team', 'action.startAgents', { agents: [{ key: 'luffy', prompt: 'x' }], wait: true }),
    nd('one', 'action.startAgent', { prompt: 'x' }),
    nd('fix1', 'action.workFindings', { from: ['team'], where: 'new', prompt: 'p' }),
    nd('close1', 'action.closeSessions', { from: [] }),
    nd('end', 'logic.end')
  ]
  const ids = nodes.map((n) => n.id)
  const draft = { inputs: [], nodes, edges: ids.slice(0, -1).map((id, i) => ed(id, ids[i + 1])) }
  assert.deepEqual(closeSources(draft, 'close1'), [
    { id: 'team', label: 'Start agents · team' },
    { id: 'one', label: 'Start agent · one' },
    { id: 'fix1', label: 'Work through findings · fix1' }
  ])
})

test('agentsLabel keeps the reused tail on the started and N of M done lines', () => {
  const agents = { luffy: { sessionId: 's1', status: 'started' }, nami: { sessionId: 's2', status: 'started' } }
  assert.equal(agentsLabel({ kind: 'action.startAgents', status: 'succeeded', outputs: { agents }, inputs: { reused: ['luffy'] } }), '2 agents started · 1 reused')
  const mixed = { luffy: { sessionId: 's1', status: 'done' }, nami: { sessionId: 's2', status: 'started' } }
  assert.equal(agentsLabel({ kind: 'action.startAgents', status: 'running', outputs: { agents: mixed }, inputs: { reused: ['luffy', 'nami'] } }), '1 of 2 done · all reused')
})

test('the node summary of Close sessions names its steps, or says none yet', () => {
  assert.equal(nodeSummary(node('c', 'action.closeSessions', { from: ['team', 'one'] })), 'Closes team, one')
  assert.equal(nodeSummary(node('c', 'action.closeSessions', { from: [] })), 'No steps yet')
})

test('closeSources leaves out a step that runs on only one branch of an If', () => {
  const nodes = [
    node('t', 'trigger.manual'),
    node('check', 'logic.if', { condition: 'worktree.branch == "x"' }),
    team(),
    node('close', 'action.closeSessions', { from: [] }),
    node('end', 'logic.end')
  ]
  const edges = [edge('t', 'next', 'check'), edge('check', 'true', 'team'), edge('team', 'next', 'close'), edge('check', 'false', 'close'), edge('close', 'next', 'end')]
  assert.deepEqual(closeSources({ inputs: [], nodes, edges }, 'close'), [])
})
