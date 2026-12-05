// scripts/workflowAgents.test.mjs — Workflows W7a: Start agents in the shared model, the checker, the editor and the phone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateWorkflow } from '../src/shared/workflows/validate.ts'
import { NODE_DEFS, needsWorktreeOf, startAgentsKeys, startAgentsRows } from '../src/shared/workflows/registry.ts'
import { quickButtonListOf } from '../src/shared/workflows/quickButton.ts'
import { AGENT_KEY_RE, START_AGENTS_LIMITS } from '../src/shared/model/workflows.ts'
import { KIND_LINES, PALETTE, defaultConfig, newNodeId, paletteGroups } from '../src/renderer/src/workflowGraph.ts'

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const graph = (nodes, edges) => ({ inputs: [], nodes, edges })
/** trigger → steps in a line → end; the manual trigger needs a worktree unless `worktree` is false */
const line = (steps, { worktree = true } = {}) => {
  const nodes = [node('t', 'trigger.manual', worktree ? {} : { allowNoWorktree: true }), ...steps, node('end', 'logic.end')]
  return graph(nodes, nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id)))
}
const errors = (w, refs) => validateWorkflow(w, refs).filter((p) => p.severity === 'error').map((p) => `${p.nodeId ?? ''}:${p.field ?? ''}:${p.message}`)
const REFS = {
  quickButtons: [{ id: 'qb1', label: 'Linear Plan', text: 'Plan {TICKET}' }],
  globalQuickButtons: [{ id: 'gb1', label: 'Request Changes', text: 'Request changes' }],
  sessionTypes: [{ id: 'reviewer', name: 'Luffy Reviewer', initialMessage: 'Review it' }, { id: 'quiet', name: 'Quiet' }],
  customTags: []
}
const three = (over = {}) => ({ agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'franky', prompt: 'Docker' }, { key: 'nami', prompt: 'Plan' }], ...over })
const AGENT = { kind: 'object', fields: { sessionId: { kind: 'string' }, status: { kind: 'enum', values: ['started', 'done', 'complete', 'exited', 'timeout'] } } }

test('Start agents is an action with a next port, no worktree of its own, side effects, and an agents output per key', () => {
  const def = NODE_DEFS['action.startAgents']
  assert.equal(def.label, 'Start agents')
  assert.equal(def.group, 'action')
  assert.deepEqual(def.ports({}), ['next'])
  assert.equal(needsWorktreeOf('action.startAgents', {}), false)
  assert.equal(needsWorktreeOf('action.startAgents', { where: 'global' }), false)
  assert.equal(def.sideEffects, true)
  assert.equal(def.waits({ wait: true }), true)
  assert.equal(def.waits({}), false)
  assert.deepEqual(def.outputs(three()), { agents: { kind: 'object', fields: { luffy: AGENT, franky: AGENT, nami: AGENT } } })
  assert.deepEqual(START_AGENTS_LIMITS, [2, 6])
  assert.deepEqual(['luffy', 'nami_2', 'Luffy', '2nami', 'a'.repeat(24), 'a'.repeat(25)].map((k) => AGENT_KEY_RE.test(k)), [true, true, false, false, true, false])
})

test("Start agents' check: 2 to 6 agents, usable unique keys, a prompt or a session type, where and timeout", () => {
  const check = (c) => NODE_DEFS['action.startAgents'].check(c).map((p) => `${p.field}:${p.message}`)
  const COUNT = 'agents:Start agents needs 2 to 6 agents'
  assert.deepEqual(check(three()), [])
  assert.deepEqual(check({}), [COUNT])
  assert.deepEqual(check({ agents: [{ key: 'luffy', prompt: 'x' }] }), [COUNT])
  assert.deepEqual(check({ agents: Array.from({ length: 7 }, (_, i) => ({ key: `a${i}`, prompt: 'x' })) }), [COUNT])
  assert.deepEqual(check({ agents: [{ key: 'luffy', prompt: 'x' }, 'nope'] }), ['agents.1:Each agent needs a key and a prompt or session type'])
  assert.deepEqual(check({ agents: [{ key: '', prompt: 'x' }, { key: 'Bad', prompt: 'x' }, { key: 'nami', prompt: 'x' }, { key: 'nami', prompt: 'x' }] }), [
    'agents.0.key:Agent 1 has no key',
    'agents.1.key:"Bad" isn\'t a usable key: a lowercase letter, then lowercase letters, digits or _ (at most 24)',
    'agents.3.key:"nami" is used twice'
  ])
  assert.deepEqual(check({ agents: [{ key: 'luffy', prompt: ' ' }, { key: 'franky', sessionTypeId: 'reviewer', prompt: '' }, { key: 'nami', sessionTypeId: '', prompt: 'x' }] }), [
    'agents.0.prompt:luffy: Prompt is empty',
    'agents.2.sessionTypeId:nami: choose a session type, or none'
  ])
  assert.deepEqual(check(three({ where: 'moon', timeoutMinutes: 0 })), ['where:Where must be one of worktree, global', 'timeoutMinutes:Timeout must be a whole number from 1 to 1440'])
  assert.deepEqual(check(three({ where: 'global', timeoutMinutes: 1440, wait: true })), [])
})

test('the rows and keys are read leniently: objects only, a usable key once', () => {
  const c = { agents: [{ key: 'luffy', prompt: 'a', title: 't', llm: { provider: 'codex' }, sessionTypeId: 'reviewer' }, 'x', { key: 'Bad' }, { key: 'luffy', prompt: 'b' }, { key: 'nami', prompt: 3 }] }
  assert.deepEqual(startAgentsRows(c), [
    { key: 'luffy', sessionTypeId: 'reviewer', prompt: 'a', title: 't', llm: { provider: 'codex' } },
    { key: 'Bad', prompt: '' },
    { key: 'luffy', prompt: 'b' },
    { key: 'nami', prompt: '' }
  ])
  assert.deepEqual(startAgentsKeys(c), ['luffy', 'nami'])
  assert.deepEqual(startAgentsRows({}), [])
})

test("problem and template fields name each agent's own index in agents, past a non-object entry", () => {
  const agents = ['nope', { key: '', prompt: ' ' }, { key: 'nami', prompt: 'x', title: '{{ nope.x }}', sessionTypeId: 'gone' }, null]
  assert.deepEqual(NODE_DEFS['action.startAgents'].check({ agents }).map((p) => `${p.field}:${p.message}`), [
    'agents.0:Each agent needs a key and a prompt or session type',
    'agents.3:Each agent needs a key and a prompt or session type',
    'agents.1.key:Agent 2 has no key',
    'agents.1.prompt:Agent 2: Prompt is empty'
  ])
  assert.deepEqual(NODE_DEFS['action.startAgents'].expressions({ agents }).map((f) => f.field), ['agents.1.prompt', 'agents.2.prompt', 'agents.2.title'])
  const w = line([node('team', 'action.startAgents', { agents })])
  assert.ok(errors(w).includes('team:agents.2.title:unknown property nope'))
  assert.ok(errors(w, REFS).includes("team:agents.2.sessionTypeId:nami: that session type isn't in this project"))
})

test("each agent's prompt and title are templates checked against the step's scope; later steps read agents.<key>.*", () => {
  const team = node('team', 'action.startAgents', { agents: [{ key: 'luffy', prompt: 'Review {{ worktree.branch }}', title: '{{ nope.x }}' }, { key: 'franky', prompt: 'Docker' }] })
  const ok = node('if1', 'logic.if', { condition: 'steps.team.agents.franky.status == "done"' })
  const bad = node('if2', 'logic.if', { condition: 'steps.team.agents.zoro.status == "done"' })
  const w = graph(
    [node('t', 'trigger.manual'), team, ok, bad, node('end', 'logic.end')],
    [edge('t', 'next', 'team'), edge('team', 'next', 'if1'), edge('if1', 'true', 'if2'), edge('if1', 'false', 'end'), edge('if2', 'true', 'end'), edge('if2', 'false', 'end')]
  )
  assert.deepEqual(errors(w), ['team:agents.0.title:unknown property nope', 'if2:condition:unknown property steps.team.agents.zoro'])
})

test('Send prompt and Run quick button in a Start agents tab need an agent of that step', () => {
  const team = node('team', 'action.startAgents', three())
  const send = (config) => line([team, node('p', 'action.sendPrompt', { from: 'team', prompt: 'go', ...config })])
  assert.deepEqual(errors(send({})), ['p:agent:team started several agents; choose which one this step uses'])
  assert.deepEqual(errors(send({ agent: 'zoro' })), ['p:agent:team has no agent zoro'])
  assert.deepEqual(errors(send({ agent: 'franky' })), [])
  assert.deepEqual(errors(send({ agent: 3 })), ["p:agent:Agent must be an agent's key", 'p:agent:team started several agents; choose which one this step uses'])
  const button = (config) => line([team, node('q', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'team', inputs: { TICKET: 'x' }, ...config })])
  assert.deepEqual(errors(button({}), REFS), ['q:agent:team started several agents; choose which one this step uses'])
  assert.deepEqual(errors(button({ agent: 'nami' }), REFS), [])
  // An agent on a step whose from is a plain Start agent is ignored
  assert.deepEqual(errors(line([node('a', 'action.startAgent', { prompt: 'x' }), node('p', 'action.sendPrompt', { from: 'a', prompt: 'go', agent: 'luffy' })])), [])
  // A Start agents step that may have failed (continue on error) can't be named, as Start agent
  assert.deepEqual(errors(line([node('team', 'action.startAgents', three(), { onError: 'continue' }), node('p', 'action.sendPrompt', { from: 'team', prompt: 'go', agent: 'luffy' })])), [
    'p:from:Send prompt needs that Start agent, Start agents or Run quick button step to run before it on every path'
  ])
})

test("references: each agent's session type is in the project; with Wait, a typed agent with no prompt needs the type's first message", () => {
  const typed = (agents, over = {}) => line([node('team', 'action.startAgents', { agents, ...over })])
  const gone = [{ key: 'luffy', sessionTypeId: 'gone', prompt: '' }, { key: 'franky', prompt: 'x' }]
  assert.deepEqual(errors(typed(gone), REFS), ["team:agents.0.sessionTypeId:luffy: that session type isn't in this project"])
  assert.deepEqual(errors(typed(gone)), [], 'not checked without refs')
  const quiet = [{ key: 'luffy', sessionTypeId: 'quiet', prompt: '' }, { key: 'franky', sessionTypeId: 'reviewer', prompt: '' }]
  assert.deepEqual(errors(typed(quiet, { wait: true }), REFS), ['team:agents.0.prompt:Quiet has no first message: give luffy a Prompt, or turn off Wait'])
  assert.deepEqual(errors(typed(quiet, { wait: false }), REFS), [])
})

test('a run without a worktree is fine (its agents start as Global tabs, as Start agent)', () => {
  assert.deepEqual(errors(line([node('team', 'action.startAgents', three())], { worktree: false })), [])
})

test("quickButtonListOf: a Run quick button in a Start agents tab picks from that step's place", () => {
  const q = node('q', 'action.quickButton', { where: 'step', from: 'team' })
  assert.equal(quickButtonListOf([node('team', 'action.startAgents', three({ where: 'global' })), q], q), 'global')
  assert.equal(quickButtonListOf([node('team', 'action.startAgents', three()), q], q), 'worktree')
})

test('the palette: Start agents after Start agent, offered only with workflowAgents; its default, id and line', () => {
  const actions = PALETTE.find((g) => g.group === 'action').kinds
  assert.equal(actions.indexOf('action.startAgents'), actions.indexOf('action.startAgent') + 1)
  const offered = (groups) => groups.find((g) => g.group === 'action')?.kinds ?? []
  assert.equal(offered(paletteGroups(true, true, true, true, true, true, true)).includes('action.startAgents'), false)
  assert.equal(offered(paletteGroups(true, true, true, true, true, true, true, true)).includes('action.startAgents'), true)
  assert.deepEqual(defaultConfig('action.startAgents', { repositoryIds: [], tagIds: [] }), { agents: [{ key: 'agent1', prompt: '' }, { key: 'agent2', prompt: '' }], wait: true })
  assert.equal(newNodeId('action.startAgents', []), 'agents1')
  assert.equal(KIND_LINES['action.startAgents'], 'Starts 2 to 6 agents at once')
})
