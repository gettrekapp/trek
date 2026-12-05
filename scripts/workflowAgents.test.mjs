// scripts/workflowAgents.test.mjs — Workflows W7a: Start agents in the shared model, the checker, the editor and the phone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateWorkflow } from '../src/shared/workflows/validate.ts'
import { NODE_DEFS, needsWorktreeOf, startAgentsKeys, startAgentsRows } from '../src/shared/workflows/registry.ts'
import { quickButtonListOf } from '../src/shared/workflows/quickButton.ts'
import { FINDINGS_TYPE } from '../src/shared/workflows/findings.ts'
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
  assert.deepEqual(def.outputs(three()), { agents: { kind: 'object', fields: { luffy: AGENT, franky: AGENT, nami: AGENT } }, findings: FINDINGS_TYPE })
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

// ---- The desktop (Task 6) ----
import { agentAdded, agentChanged, agentChoices, agentKeyProblem, agentRemoved, fromPicked, newAgentKey, nodeSummary, quickButtonFromChanged, quickButtonWhereChanged } from '../src/renderer/src/workflows.ts'
import { sessionSources } from '../src/renderer/src/workflowScope.ts'
import { stepRows } from '../src/renderer/src/workflowRuns.ts'
import { agentSessionsOf, agentsLabel } from '../src/shared/workflows/runs.ts'

test('agent rows: add up to 6 with the next free key, remove down to 2, change one and keep the rest', () => {
  const two = { agents: [{ key: 'agent1', prompt: '' }, { key: 'luffy', prompt: 'x', extra: 1 }] }
  assert.equal(newAgentKey(two), 'agent2')
  assert.deepEqual(agentAdded(two), { agents: [...two.agents, { key: 'agent2', prompt: '' }] })
  assert.deepEqual(agentAdded({}), { agents: [{ key: 'agent1', prompt: '' }] })
  const six = { agents: Array.from({ length: 6 }, (_, i) => ({ key: `a${i}`, prompt: '' })) }
  assert.deepEqual(agentAdded(six), { agents: six.agents })
  assert.deepEqual(agentRemoved(two, 0), { agents: two.agents })
  assert.deepEqual(agentRemoved(three(), 1), { agents: [three().agents[0], three().agents[2]] })
  assert.deepEqual(agentChanged(two, 1, { prompt: 'y', title: undefined, sessionTypeId: 'reviewer' }), { agents: [two.agents[0], { key: 'luffy', prompt: 'y', extra: 1, sessionTypeId: 'reviewer' }] })
  assert.deepEqual(agentChanged({ agents: [{ key: 'a', title: 't' }, 'odd'] }, 0, { title: undefined }), { agents: [{ key: 'a' }, 'odd'] })
})

test("an agent's Key field: no key, an unusable key, another agent's key; its own key and a free one are fine", () => {
  assert.equal(agentKeyProblem(three(), 1, ''), 'Agent 2 has no key')
  assert.equal(agentKeyProblem(three(), 1, 'Bad'), '"Bad" isn\'t a usable key: a lowercase letter, then lowercase letters, digits or _ (at most 24)')
  assert.equal(agentKeyProblem(three(), 1, 'nami'), 'Another agent has this key')
  assert.equal(agentKeyProblem(three(), 1, 'franky'), null)
  assert.equal(agentKeyProblem(three(), 1, 'zoro'), null)
})

test("a later step's agent: the keys of the Start agents step it names; picking another step clears it", () => {
  const nodes = [node('team', 'action.startAgents', three()), node('a', 'action.startAgent', { prompt: 'x' })]
  assert.deepEqual(agentChoices(nodes, 'team'), ['luffy', 'franky', 'nami'])
  assert.equal(agentChoices(nodes, 'a'), null)
  assert.equal(agentChoices(nodes, ''), null)
  assert.deepEqual(fromPicked({ from: 'team', agent: 'luffy' }, 'a'), { from: 'a', agent: undefined })
  assert.deepEqual(fromPicked({ from: '' }, 'team'), { from: 'team' })
  const qb = (config) => node('q', 'action.quickButton', config)
  assert.deepEqual(quickButtonFromChanged(qb({ where: 'step', from: 'team', agent: 'nami', buttonId: '' }), nodes, undefined, 'a'), { from: 'a', agent: undefined })
  assert.deepEqual(quickButtonWhereChanged(qb({ where: 'step', from: 'team', agent: 'nami', buttonId: '' }), nodes, undefined, 'new'), { where: 'new', from: undefined, agent: undefined })
  // Without an agent the patches are as before (W6a)
  assert.deepEqual(quickButtonWhereChanged(qb({ where: 'step', from: 'team', buttonId: '' }), nodes, undefined, 'new'), { where: 'new', from: undefined })
})

test("Start agents' card: the agents' session type names, else their keys; in Global", () => {
  const c = { agents: [{ key: 'luffy', sessionTypeId: 'reviewer', prompt: '' }, { key: 'franky', prompt: 'x' }, { key: '', prompt: 'y' }] }
  assert.equal(nodeSummary(node('team', 'action.startAgents', c), REFS), 'Luffy Reviewer, franky, Agent 3')
  assert.equal(nodeSummary(node('team', 'action.startAgents', { ...c, where: 'global' })), 'luffy, franky, Agent 3 in Global')
  assert.equal(nodeSummary(node('team', 'action.startAgents', {})), 'No agents yet')
  // A session type gone from the project reads as Start agent's card reads it
  const gone = { agents: [{ key: 'luffy', sessionTypeId: 'gone', prompt: '' }, { key: 'franky', prompt: 'x' }] }
  assert.equal(nodeSummary(node('team', 'action.startAgents', gone), REFS), 'gone (not found), franky')
  assert.equal(nodeSummary(node('team', 'action.startAgents', gone), REFS, 'id'), 'gone, franky')
  assert.equal(nodeSummary(node('team', 'action.startAgents', gone)), 'luffy, franky')
})

test('sessionSources: a Start agents step that succeeded on every path in', () => {
  const send = node('p', 'action.sendPrompt', { from: '', prompt: 'x' })
  assert.deepEqual(sessionSources(line([node('team', 'action.startAgents', three()), send]), 'p'), [{ id: 'team', label: 'Start agents · team' }])
  assert.deepEqual(sessionSources(line([node('team', 'action.startAgents', three(), { onError: 'continue' }), send]), 'p'), [])
})

test("the run view: each agent's session, and the step's line", () => {
  const ended = { agents: { luffy: { sessionId: 's1', status: 'done' }, franky: { sessionId: 's2', status: 'timeout' }, nami: { sessionId: 's3', status: 'exited' } } }
  const started = { agents: { luffy: { sessionId: 's1', status: 'started' }, franky: { sessionId: 's2', status: 'started' }, nami: { sessionId: 's3', status: 'started' } } }
  const allDone = { agents: { luffy: { sessionId: 's1', status: 'done' }, franky: { sessionId: 's2', status: 'complete' }, nami: { sessionId: 's3', status: 'exited' } } }
  assert.deepEqual(agentSessionsOf(ended), [{ key: 'luffy', sessionId: 's1', status: 'done' }, { key: 'franky', sessionId: 's2', status: 'timeout' }, { key: 'nami', sessionId: 's3', status: 'exited' }])
  assert.deepEqual(agentSessionsOf({ agents: { a: 'x', b: { sessionId: 3 } } }), [])
  assert.deepEqual(agentSessionsOf(undefined), [])
  const step = (status, outputs, kind = 'action.startAgents') => ({ nodeId: 'team', kind, status, outputs, startedAt: 0 })
  const wait = (settled) => ({ kind: 'sessions', sessionIds: ['s1', 's2', 's3'], settled, timeoutAt: 0 })
  assert.equal(agentsLabel(step('waiting', started), wait(['s2'])), '1 of 3 done')
  assert.equal(agentsLabel(step('waiting', started), wait([])), '0 of 3 done')
  assert.equal(agentsLabel(step('succeeded', started)), '3 agents started')
  assert.equal(agentsLabel(step('succeeded', allDone)), '3 agents · 2 done, 1 exited')
  const done = { agents: { luffy: { sessionId: 's1', status: 'done' }, franky: { sessionId: 's2', status: 'complete' } } }
  assert.equal(agentsLabel(step('succeeded', done)), '2 agents · all done')
  const exited = { agents: { luffy: { sessionId: 's1', status: 'exited' }, franky: { sessionId: 's2', status: 'exited' } } }
  assert.equal(agentsLabel(step('succeeded', exited)), '2 agents · all exited')
  assert.equal(agentsLabel(step('failed', ended)), '2 of 3 done')
  assert.equal(agentsLabel(step('failed', { agents: { luffy: { sessionId: 's1', status: 'started' } } })), '1 agent started')
  // A cancelled or interrupted step (agents left running, never resumed) reads as started
  assert.equal(agentsLabel(step('cancelled', started)), '3 agents started')
  assert.equal(agentsLabel(step('interrupted', started)), '3 agents started')
  assert.equal(agentsLabel(step('running', undefined)), '')
  assert.equal(agentsLabel(step('succeeded', started, 'action.startAgent')), '')
  const rows = stepRows({ steps: [step('failed', ended), { nodeId: 'p', kind: 'action.sendPrompt', status: 'succeeded', sessionId: 's2', startedAt: 0 }] })
  assert.deepEqual(rows[0].agents, [{ key: 'luffy', sessionId: 's1' }, { key: 'franky', sessionId: 's2' }, { key: 'nami', sessionId: 's3' }])
  assert.equal(rows[1].agents, undefined)
})

// ---- The phone (Task 7) ----
import { stepResult } from '../apps/mobile/src/logic/workflows.ts'

test("the phone's step label for Start agents", () => {
  const started = { agents: { luffy: { sessionId: 's1', status: 'started' }, franky: { sessionId: 's2', status: 'started' }, nami: { sessionId: 's3', status: 'started' } } }
  const allDone = { agents: { luffy: { sessionId: 's1', status: 'done' }, franky: { sessionId: 's2', status: 'done' }, nami: { sessionId: 's3', status: 'complete' } } }
  const step = (status, outputs) => ({ nodeId: 'team', kind: 'action.startAgents', status, outputs, startedAt: 0 })
  const run = (steps, wait) => ({ steps, wait, snapshot: { nodes: [], edges: [], inputs: [] } })
  const wait = { kind: 'sessions', sessionIds: ['s1', 's2', 's3'], settled: ['s1', 's3'], timeoutAt: 0 }
  assert.equal(stepResult(run([step('waiting', started)], wait), 0), '2 of 3 done')
  assert.equal(stepResult(run([step('succeeded', allDone)]), 0), '3 agents · all done')
  // An earlier visit in a loop doesn't read the run's wait (it belongs to the last step)
  assert.equal(stepResult(run([step('succeeded', started), step('waiting', started)], wait), 0), '3 agents started')
})
