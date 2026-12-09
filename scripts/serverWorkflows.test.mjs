// scripts/serverWorkflows.test.mjs — workflows' v2 methods (workflowHandlers.ts) end to end on a fake env.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { welcomeCapabilities } from '../server/src/capabilities.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { HistoryStore } from '../server/src/history/store.ts'
import { attentionEntries } from '../server/src/sessions/status.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfh-')); dirs.push(d); return d }

const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const draft = (over = {}) => ({
  name: 'Ship', enabled: true, inputs: [], settings: { concurrency: 'skip' },
  nodes: [node('t', 'trigger.manual'), node('end', 'logic.end')],
  edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }], ...over
})

function setup({ sessionStatus = () => 'done', plugins, workflowTriggers } = {}) {
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const runs = new WorkflowRunStore(tempDir())
  const history = new HistoryStore(tempDir())
  // A clock that moves on each read, as a real one does between two runs (a stuck clock leaves same-ms runs to the id tie-break)
  let clock = 0
  const workflows = new WorkflowEngine({ projects, runs, history, env: { now: () => ++clock, call: async () => null, startSession: () => 's', sessionStatus: (_p, id) => { const status = sessionStatus(id); return status === undefined ? undefined : { status, running: true } }, shell: async () => ({}) } })
  const base = { hub, projects, history, workflows, workflowRuns: runs, sessions: { agentRegistry: { checkOn() {} } }, ...(plugins ? { plugins } : {}), ...(workflowTriggers ? { workflowTriggers } : {}) }
  const call = (method, params, attribution) => dispatchV2(method, { projectId: 'p1', ...params }, { ...base, ...(attribution ? { attribution } : {}) })
  const callFrom = (clientKind, method, params) => dispatchV2(method, { projectId: 'p1', ...params }, { ...base, clientKind })
  const kinds = () => history.feed('p1', { types: ['workflow'] }).events.map((e) => e.kind)
  return { call, callFrom, projects, workflows, runs, kinds, history }
}

test('welcome lists workflows', () => {
  assert.ok(welcomeCapabilities(false).includes('workflows'))
})

test('save, run, list, get, delete', async () => {
  const s = setup()
  const saved = await s.call('workflow.save', { workflow: draft() })
  assert.deepEqual([saved.ok, saved.result.version, saved.result.problems], [true, 1, []])
  const id = saved.result.id
  assert.equal(s.projects.require('p1').workflows[0].name, 'Ship')
  const ran = await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1' })
  assert.equal(ran.ok, true)
  await s.workflows.settled('p1', ran.result.runId)
  const listed = await s.call('workflowRun.list', { workflowId: id })
  assert.deepEqual(listed.result.runs.map((r) => [r.id, r.status, r.subject]), [[ran.result.runId, 'succeeded', { repositoryId: 'r1', worktreeId: 'wt1' }]])
  const got = await s.call('workflowRun.get', { runId: ran.result.runId })
  assert.deepEqual(got.result.run.steps.map((x) => x.nodeId), ['t', 'end'])
  assert.equal((await s.call('workflowRun.cancel', { runId: ran.result.runId })).error.code, 'BAD_REQUEST')
  assert.deepEqual(await s.call('workflow.delete', { workflowId: id }), { ok: true, result: null })
  assert.equal(s.projects.require('p1').workflows, undefined)
  assert.deepEqual((await s.call('workflowRun.list', {})).result.runs, [])
})

test('errors: bad input, unknown ids, broken workflow saved disabled and refused to run', async () => {
  const s = setup()
  assert.equal((await s.call('workflow.save', { workflow: draft({ name: '' }) })).error.code, 'BAD_REQUEST')
  const broken = await s.call('workflow.save', { workflow: draft({ edges: [] }) })
  assert.deepEqual(broken.result.problems.filter((x) => x.severity === 'error').map((x) => x.nodeId), ['t'])
  assert.equal(s.projects.require('p1').workflows[0].enabled, false)
  assert.equal((await s.call('workflow.run', { workflowId: broken.result.id, worktreeId: 'wt1' })).error.code, 'BAD_REQUEST')
  assert.equal((await s.call('workflow.run', { workflowId: broken.result.id, worktreeId: 'nope' })).error.code, 'NOT_FOUND')
  assert.equal((await s.call('workflowRun.get', { runId: 'nope' })).error.code, 'NOT_FOUND')
  assert.equal((await s.call('workflow.delete', { workflowId: 'nope' })).error.code, 'NOT_FOUND')
})

test('without an engine the methods that run anything are TOOL_ERROR', async () => {
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [{ id: 'p1', name: 'D', settings: {}, globalSessions: [], repositories: [] }])
  const outcome = await dispatchV2('workflow.run', { projectId: 'p1', workflowId: 'w' }, { hub, projects })
  assert.equal(outcome.error.code, 'TOOL_ERROR')
})

const MCP = { actor: { kind: 'mcp', terminalId: 'tm1', sessionTitle: 'Claude' } }

test('save history: created, edited, unchanged and position-only saves record nothing, enabled/disabled', async () => {
  const s = setup()
  const { id } = (await s.call('workflow.save', { workflow: draft() })).result
  assert.deepEqual(s.kinds(), ['workflow.created'])
  await s.call('workflow.save', { workflow: draft({ id, name: 'Ship it' }) })
  assert.deepEqual(s.kinds(), ['workflow.edited', 'workflow.created'])
  await s.call('workflow.save', { workflow: draft({ id, name: 'Ship it' }) })
  assert.equal(s.kinds().length, 2, 'an unchanged save records nothing')
  const moved = draft({ id, name: 'Ship it' })
  moved.nodes[1].position = { x: 300, y: 120 }
  await s.call('workflow.save', { workflow: moved })
  assert.equal(s.kinds().length, 2, 'moving a node is layout, not an edit')
  await s.call('workflow.save', { workflow: draft({ id, name: 'Ship it', enabled: false }) })
  assert.deepEqual(s.kinds().slice(0, 1), ['workflow.disabled'])
  await s.call('workflow.save', { workflow: draft({ id, name: 'Ship it', enabled: true }) })
  assert.deepEqual(s.kinds().slice(0, 1), ['workflow.enabled'])
  assert.equal(s.kinds().length, 4)
})

test('save history: a broken save the server stores disabled is an edit, not a disable', async () => {
  const s = setup()
  const { id } = (await s.call('workflow.save', { workflow: draft() })).result
  await s.call('workflow.save', { workflow: draft({ id, edges: [] }) })
  assert.equal(s.projects.require('p1').workflows[0].enabled, false)
  assert.deepEqual(s.kinds(), ['workflow.edited', 'workflow.created'])
  // Fixed again: stored enabled. The stored workflow was disabled and the caller asks enabled, so it is
  // recorded as enabled (the store cannot tell the server's disable from the user's); the edit folds.
  await s.call('workflow.save', { workflow: draft({ id }) })
  assert.equal(s.projects.require('p1').workflows[0].enabled, true)
  assert.deepEqual(s.kinds(), ['workflow.enabled', 'workflow.edited', 'workflow.created'])
})

test('save history: autosaves of a broken workflow record no enabled; the fixing save records one; a user disable still records', async () => {
  const s = setup()
  const { id } = (await s.call('workflow.save', { workflow: draft({ edges: [] }) })).result
  await s.call('workflow.save', { workflow: draft({ id, edges: [] }) })
  await s.call('workflow.save', { workflow: draft({ id, name: 'Ship 2', edges: [] }) })
  assert.ok(!s.kinds().includes('workflow.enabled'), s.kinds().join())
  await s.call('workflow.save', { workflow: draft({ id, name: 'Ship 2' }) })
  assert.equal(s.kinds().filter((k) => k === 'workflow.enabled').length, 1)
  await s.call('workflow.save', { workflow: draft({ id, name: 'Ship 2', enabled: false }) })
  assert.equal(s.kinds()[0], 'workflow.disabled')
})

test('delete is refused while a run is going; afterwards its stored runs go with it', async () => {
  let status = 'working'
  const s = setup({ sessionStatus: () => status })
  const agent = draft({
    nodes: [node('t', 'trigger.manual'), node('a', 'action.startAgent', { prompt: 'go', wait: true, timeoutMinutes: 1 }), node('end', 'logic.end')],
    edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'a' } }, { id: 'e2', from: { node: 'a', port: 'next' }, to: { node: 'end' } }]
  })
  const saved = (await s.call('workflow.save', { workflow: agent })).result
  assert.deepEqual(saved.problems.filter((p) => p.severity === 'error'), [])
  const { runId } = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result
  assert.equal((await s.workflows.settled('p1', runId)).status, 'waiting')
  assert.equal((await s.call('workflow.delete', { workflowId: saved.id })).error.code, 'CONFLICT')
  assert.equal((await s.call('workflowRun.cancel', { runId })).ok, true)
  assert.equal(s.runs.list('p1', saved.id).length, 1)
  assert.equal((await s.call('workflow.delete', { workflowId: saved.id })).ok, true)
  assert.deepEqual(s.runs.list('p1', saved.id), [])
  status = 'done'
  s.workflows.stop()
})

test('workflowRun.list: limit bounds and the default of 50', async () => {
  const s = setup()
  for (const limit of [0, 201, 1.5, '5']) assert.equal((await s.call('workflowRun.list', { limit })).error.code, 'BAD_REQUEST', String(limit))
  const { id } = (await s.call('workflow.save', { workflow: draft({ settings: { concurrency: 'parallel' } }) })).result
  for (let i = 0; i < 52; i++) {
    const { runId } = (await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1' })).result
    await s.workflows.settled('p1', runId)
  }
  // The store keeps the newest 50 ended runs per workflow anyway; the default limit is 50 too
  assert.equal((await s.call('workflowRun.list', {})).result.runs.length, 50)
  assert.equal((await s.call('workflowRun.list', { limit: 3 })).result.runs.length, 3)
  assert.equal((await s.call('workflowRun.list', { limit: 200 })).ok, true)
})

test('a run started over MCP is triggered by mcp', async () => {
  const s = setup()
  const { id } = (await s.call('workflow.save', { workflow: draft() })).result
  const { runId } = (await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1' }, MCP)).result
  await s.workflows.settled('p1', runId)
  assert.deepEqual((await s.call('workflowRun.get', { runId })).result.run.trigger, { kind: 'manual', by: 'mcp', test: false })
})

test('workflow.save: expectedVersion matches, is stale (CONFLICT), or is left out; an identical save keeps the version', async () => {
  const s = setup()
  const { id } = (await s.call('workflow.save', { workflow: draft() })).result
  const matched = await s.call('workflow.save', { workflow: draft({ id, name: 'Ship it' }), expectedVersion: 1 })
  assert.deepEqual([matched.ok, matched.result.version], [true, 2])
  const stale = await s.call('workflow.save', { workflow: draft({ id, name: 'Other' }), expectedVersion: 1 })
  assert.deepEqual([stale.error.code, stale.error.message], ['CONFLICT', 'the workflow was changed elsewhere (version 2, expected 1): reload it'])
  assert.equal(s.projects.require('p1').workflows[0].name, 'Ship it')
  assert.equal((await s.call('workflow.save', { workflow: draft({ id: 'gone' }), expectedVersion: 1 })).error.code, 'CONFLICT')
  for (const expectedVersion of [0, 1.5, '1', null]) {
    assert.equal((await s.call('workflow.save', { workflow: draft({ id }), expectedVersion })).error.code, 'BAD_REQUEST', String(expectedVersion))
    assert.equal((await s.call('workflow.save', { workflow: draft(), expectedVersion })).error.code, 'BAD_REQUEST', String(expectedVersion))
  }
  const created = await s.call('workflow.save', { workflow: draft({ name: 'New' }), expectedVersion: 7 })
  assert.deepEqual([created.ok, created.result.version], [true, 1])
  const omitted = await s.call('workflow.save', { workflow: draft({ id, name: 'Ship 3' }) })
  assert.equal(omitted.result.version, 3)
  const before = structuredClone(s.projects.require('p1').workflows.find((w) => w.id === id))
  const kinds = s.kinds().length
  const same = await s.call('workflow.save', { workflow: draft({ id, name: 'Ship 3' }), expectedVersion: 3 })
  assert.deepEqual(same.result, { id, version: 3, problems: [] })
  assert.deepEqual(s.projects.require('p1').workflows.find((w) => w.id === id), before)
  assert.equal(s.kinds().length, kinds)
})

test('workflowRun.list summaries carry who started the run', async () => {
  const s = setup()
  const { id } = (await s.call('workflow.save', { workflow: draft({ settings: { concurrency: 'parallel' } }) })).result
  const byUser = (await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1' })).result.runId
  await s.workflows.settled('p1', byUser)
  const byMcp = (await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1' }, MCP)).result.runId
  await s.workflows.settled('p1', byMcp)
  const runs = (await s.call('workflowRun.list', { workflowId: id })).result.runs
  assert.deepEqual(Object.fromEntries(runs.map((r) => [r.id, r.by])), { [byUser]: 'user', [byMcp]: 'mcp' })
  assert.equal(s.projects.require('p1').workflows[0].lastRun.by, 'mcp')
})

test('a string run input over 10000 characters is refused', async () => {
  const s = setup()
  const { id } = (await s.call('workflow.save', { workflow: draft({ inputs: [{ key: 'note', label: 'Note', type: 'string', required: false }] }) })).result
  const out = await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1', inputs: { note: 'x'.repeat(10_001) } })
  assert.deepEqual([out.error.code, out.error.message], ['BAD_REQUEST', 'input "note" is too long (at most 10000 characters)'])
  assert.equal((await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1', inputs: { note: 'x'.repeat(10_000) } })).ok, true)
})

test('workflow.run refuses a worktree with no branch checked out (detached HEAD)', async () => {
  const s = setup()
  const { id } = (await s.call('workflow.save', { workflow: draft() })).result
  s.projects.apply('p1', (d) => { delete d.repositories[0].worktrees[0].branch })
  const out = await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1' })
  assert.deepEqual([out.error?.code, out.error?.message], ['BAD_REQUEST', 'the worktree has no branch checked out'])
})

test('workflow.decideStatus: what Decide steps can use in the project; an unknown project is NOT_FOUND', async () => {
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const agentRegistry = { all: () => [{ id: 'claude', decide: {} }, { id: 'codex' }], isOn: () => true, has: () => true }
  const plugins = { decisionProvider: () => ({ id: 'typesafe', available: () => true }) }
  const store = { llmDefault: () => ({ provider: 'claude' }) }
  const call = (params) => dispatchV2('workflow.decideStatus', params, { hub, projects, plugins, store, sessions: { agentRegistry } })
  assert.deepEqual((await call({ projectId: 'p1' })).result, { jev: true, agents: ['claude'], defaultAgent: 'claude' })
  assert.equal((await call({ projectId: 'zz' })).error.code, 'NOT_FOUND')
})

test('welcome lists workflowDecide', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowDecide'))
})

test('workflow.ticketStatuses (W3b): the statuses a Set ticket status step can pick, or why none; NOT_FOUND, BAD_REQUEST', async () => {
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const statuses = [{ name: 'In Review', kind: 'started', color: '#f2c94c', teams: ['ENG', 'OPS'] }]
  const linear = { id: 'linear', hint: 'a Linear issue', owns: () => true, parse: () => null, label: (t) => t, url: () => null }
  const plugins = (writers, providers = [linear]) => ({ ticketProviders: () => providers, ticketWriters: () => writers, prProviders: () => [], pluginName: (id) => (id === 'linear' ? 'Linear' : undefined) })
  const call = (params, writers, providers) => dispatchV2('workflow.ticketStatuses', params, { hub, projects, plugins: plugins(writers, providers) })
  assert.deepEqual((await call({ projectId: 'p1' }, [{ id: 'linear', listStatuses: async () => statuses }])).result, { provider: 'Linear', statuses })
  assert.deepEqual((await call({ projectId: 'p1' }, [])).result, { unsupported: "Linear can't set statuses yet" })
  assert.deepEqual((await call({ projectId: 'p1' }, [], [])).result, { unsupported: 'no ticket provider is on' })
  const noKey = 'Linear has no API key: add it in Settings → Plugins → Linear'
  const keyless = [{ id: 'linear', listStatuses: async () => { throw Object.assign(new Error(noKey), { code: 'NOT_CONFIGURED' }) } }]
  assert.deepEqual((await call({ projectId: 'p1' }, keyless)).result, { unsupported: noKey })
  assert.equal((await call({ projectId: 'zz' }, [])).error.code, 'NOT_FOUND')
  assert.deepEqual([(await call({}, [])).error.code, (await call({}, [])).error.message], ['BAD_REQUEST', 'projectId is required'])
})

test('welcome lists workflowExtras (W7c)', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowExtras'))
})

/** W7c: a plugin registry with Linear (can search) and Azure DevOps (can't) on */
const searchPlugins = () => ({
  ticketProviders: () => [{ id: 'linear' }, { id: 'azure-devops' }],
  ticketWriters: () => [{ id: 'linear', search: async () => [] }, { id: 'azure-devops' }],
  prProviders: () => [],
  pluginName: (id) => ({ linear: 'Linear', 'azure-devops': 'Azure DevOps' })[id]
})

test('W7c: workflow.ticketSearchProviders lists the providers on in the project and whether each can search', async () => {
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const call = (params, plugins) => dispatchV2('workflow.ticketSearchProviders', params, { hub, projects, ...(plugins ? { plugins } : {}) })
  assert.deepEqual((await call({ projectId: 'p1' }, searchPlugins())).result, {
    providers: [{ id: 'linear', name: 'Linear', canSearch: true }, { id: 'azure-devops', name: 'Azure DevOps', canSearch: false }]
  })
  // A provider the registry has no name for is named by its id
  const unnamed = { ...searchPlugins(), pluginName: () => undefined }
  assert.deepEqual((await call({ projectId: 'p1' }, unnamed)).result.providers.map((p) => p.name), ['linear', 'azure-devops'])
  // No plugin registry: none
  assert.deepEqual((await call({ projectId: 'p1' })).result, { providers: [] })
  assert.equal((await call({ projectId: 'zz' }, searchPlugins())).error.code, 'NOT_FOUND')
  assert.deepEqual([(await call({})).error.code, (await call({})).error.message], ['BAD_REQUEST', 'projectId is required'])
})

test("W7c: workflow.save refuses an any-ticket trigger whose provider can't search; a linked trigger's test event checks the worktree's ticket, an any-ticket's needs no worktree", async () => {
  const s = setup({ plugins: searchPlugins() })
  const any = (provider) => draft({ nodes: [node('t', 'trigger.ticket', { scope: 'any', provider, statuses: ['Todo'] }), node('end', 'logic.end')] })
  const azure = await s.call('workflow.save', { workflow: any('azure-devops') })
  assert.equal(azure.ok, true, JSON.stringify(azure))
  assert.deepEqual(azure.result.problems, [{ severity: 'error', nodeId: 't', field: 'provider', message: "Azure DevOps can't search tickets yet" }])
  assert.equal(s.projects.require('p1').workflows.find((w) => w.id === azure.result.id).enabled, false)
  // A provider that isn't on is a warning: it saves on
  const off = await s.call('workflow.save', { workflow: any('jira') })
  assert.deepEqual(off.result.problems, [{ severity: 'warning', nodeId: 't', field: 'provider', message: "that ticket provider isn't on in this project" }])
  assert.equal(s.projects.require('p1').workflows.find((w) => w.id === off.result.id).enabled, true)
  const linear = await s.call('workflow.save', { workflow: any('linear') })
  assert.deepEqual(linear.result.problems, [])
  assert.equal(s.projects.require('p1').workflows.find((w) => w.id === linear.result.id).enabled, true)
  const event = { ticket: { id: 'ENG-1', status: 'Todo' } }
  // No worktree
  const ran = await s.call('workflow.run', { workflowId: linear.result.id, worktreeId: null, trigger: event })
  assert.equal(ran.ok, true, JSON.stringify(ran))
  const run = await s.workflows.settled('p1', ran.result.runId)
  assert.deepEqual([run.status, run.subject, run.trigger.scope, run.trigger.ticket.id], ['succeeded', null, 'any', 'ENG-1'])
  // A subject worktree that links no ticket isn't refused: the trigger isn't about linked tickets
  const onWorktree = await s.call('workflow.run', { workflowId: linear.result.id, worktreeId: 'wt1', trigger: event })
  assert.equal(onWorktree.ok, true, JSON.stringify(onWorktree))
  assert.equal((await s.workflows.settled('p1', onWorktree.result.runId)).status, 'succeeded')
  // A linked trigger's test event on wt1 (no linked ticket) is still refused
  const linked = await s.call('workflow.save', { workflow: draft({ nodes: [node('t', 'trigger.ticket', { to: ['In Review'], from: [] }), node('end', 'logic.end')] }) })
  const refused = await s.call('workflow.run', { workflowId: linked.result.id, worktreeId: 'wt1', trigger: { from: 'In Progress', to: 'In Review', byWorkflow: false } })
  assert.deepEqual([refused.error?.code, refused.error?.message], ['BAD_REQUEST', 'this worktree has no linked ticket'])
  // Without a plugin registry the provider isn't checked
  const bare = setup()
  assert.deepEqual((await bare.call('workflow.save', { workflow: any('azure-devops') })).result.problems, [])
})

test('welcome lists workflowWrites (W3b)', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowWrites'))
})

const requestDraft = () => draft({
  nodes: [
    node('t', 'trigger.manual'),
    node('ask', 'decide.request', { question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold' }] }),
    node('end', 'logic.end')
  ],
  edges: [
    { id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'ask' } },
    { id: 'e2', from: { node: 'ask', port: 'ship' }, to: { node: 'end' } },
    { id: 'e3', from: { node: 'ask', port: 'hold' }, to: { node: 'end' } }
  ]
})

test('workflowRun.answer: the first answer wins, answeredBy is the client kind', async () => {
  const s = setup()
  const saved = (await s.call('workflow.save', { workflow: requestDraft() })).result
  assert.deepEqual(saved.problems, [])
  const { runId } = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result
  assert.equal((await s.workflows.settled('p1', runId)).status, 'waiting')
  assert.deepEqual(s.projects.require('p1').pendingDecisions.map((d) => [d.runId, d.nodeId, d.step, d.question]), [[runId, 'ask', 1, 'Ship it?']])
  assert.equal((await s.callFrom('phone', 'workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'nope' })).error.code, 'BAD_REQUEST')
  assert.equal((await s.callFrom('phone', 'workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'ship' })).ok, true)
  assert.equal((await s.callFrom('web', 'workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'hold' })).error.code, 'CONFLICT')
  const run = await s.workflows.settled('p1', runId)
  assert.deepEqual([run.status, run.steps[1].outputs], ['succeeded', { answer: 'ship', answeredBy: 'phone' }])
  assert.equal(s.projects.require('p1').pendingDecisions, undefined)
})

test('workflowRun.answer: a desktop window sends no client kind; bad params; unknown run; another step or node', async () => {
  const s = setup()
  const saved = (await s.call('workflow.save', { workflow: requestDraft() })).result
  const { runId } = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result
  await s.workflows.settled('p1', runId)
  const bad = [
    { nodeId: 'ask', step: 1, key: 'ship' }, { runId, step: 1, key: 'ship' }, { runId, nodeId: 'ask', step: 1 }, { runId, nodeId: 'ask', step: 1, key: 7 },
    { runId, nodeId: 'ask', key: 'ship' }, { runId, nodeId: 'ask', step: -1, key: 'ship' }, { runId, nodeId: 'ask', step: 1.5, key: 'ship' }, { runId, nodeId: 'ask', step: '1', key: 'ship' },
    { runId, nodeId: 'ask', step: null, key: 'ship' }, { runId, nodeId: '', step: 1, key: 'ship' }, { runId, nodeId: 'ask', step: 1, key: '' },
    { runId, nodeId: 'ask', step: 1, key: 'k'.repeat(31) }
  ]
  for (const params of bad) {
    assert.equal((await s.call('workflowRun.answer', params)).error.code, 'BAD_REQUEST', JSON.stringify(params))
  }
  assert.equal((await s.call('workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'k'.repeat(31) })).error.message, 'key is longer than 30 characters')
  assert.equal((await s.call('workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'k'.repeat(30) })).error.message, `${'k'.repeat(30)} isn't one of the options`)
  assert.equal((await s.call('workflowRun.answer', { runId: 'zz', nodeId: 'ask', step: 1, key: 'ship' })).error.code, 'NOT_FOUND')
  assert.equal((await s.call('workflowRun.answer', { projectId: 'zz', runId, nodeId: 'ask', step: 1, key: 'ship' })).error.code, 'NOT_FOUND')
  assert.equal((await s.call('workflowRun.answer', { runId, nodeId: 't', step: 1, key: 'ship' })).error.code, 'CONFLICT')
  assert.equal((await s.call('workflowRun.answer', { runId, nodeId: 'ask', step: 0, key: 'ship' })).error.code, 'CONFLICT')
  assert.equal((await s.call('workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'hold' })).ok, true)
  assert.deepEqual((await s.workflows.settled('p1', runId)).steps[1].outputs, { answer: 'hold', answeredBy: 'desktop' })
})

test('workflowRun.answer after a cancel is CONFLICT', async () => {
  const s = setup()
  const saved = (await s.call('workflow.save', { workflow: requestDraft() })).result
  const { runId } = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result
  await s.workflows.settled('p1', runId)
  assert.equal((await s.call('workflowRun.cancel', { runId })).ok, true)
  const answered = await s.call('workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'ship' })
  assert.deepEqual([answered.error.code, answered.error.message], ['CONFLICT', 'the run already cancelled'])
})

test('welcome lists workflowRequest', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowRequest'))
})

test('welcome lists workflowTriggers', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowTriggers'))
})

test("workflow.run (W3a): a hand run of an event trigger takes a test event, checked against the trigger", async () => {
  const s = setup()
  const pr = draft({ nodes: [node('t', 'trigger.pr', { events: ['checksFailed'] }), node('end', 'logic.end')] })
  const { id } = (await s.call('workflow.save', { workflow: pr })).result
  const ran = await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1', trigger: { event: 'checksFailed', checks: ['build'] } })
  assert.equal(ran.ok, true, JSON.stringify(ran))
  await s.workflows.settled('p1', ran.result.runId)
  assert.deepEqual((await s.call('workflowRun.get', { runId: ran.result.runId })).result.run.trigger, { kind: 'pr', by: 'user', test: true, event: 'checksFailed', checks: ['build'], comments: 0 })
  assert.equal(s.projects.require('p1').workflows[0].lastRun.test, true)
  const refused = async (workflowId, params) => {
    const r = await s.call('workflow.run', { workflowId, worktreeId: 'wt1', ...params })
    return [r.error?.code, r.error?.message]
  }
  assert.deepEqual(await refused(id, {}), ['BAD_REQUEST', "this workflow's trigger needs a test event"])
  assert.deepEqual(await refused(id, { trigger: { event: 'merged' } }), ['BAD_REQUEST', "event must be one of this trigger's events: checksFailed"])
  assert.deepEqual(await refused(id, { trigger: { event: 'checksFailed', slot: 1 } }), ['BAD_REQUEST', 'no test event field named slot'])
  const hand = (await s.call('workflow.save', { workflow: draft({ name: 'Hand' }) })).result.id
  assert.deepEqual(await refused(hand, { trigger: { slot: 1 } }), ['BAD_REQUEST', 'no test event field named slot'])
  const fine = await s.call('workflow.run', { workflowId: hand, worktreeId: 'wt1', trigger: {} })
  assert.equal(fine.ok, true, 'Run by hand takes an empty test event')
})

test('welcome lists workflowTicketTrigger (W3c)', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowTicketTrigger'))
})

test('welcome lists workflowData (W5)', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowData'))
})

test('welcome lists workflowTrekSteps (W6a)', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowTrekSteps'))
})

test('welcome lists workflowPrimary (W6b)', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowPrimary'))
})

test('welcome lists workflowAgents (W7a)', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowAgents'))
})

test('welcome lists workflowFindings (W7b)', () => {
  assert.ok(welcomeCapabilities(false).includes('workflowFindings'))
})

test('workflow.run (W3c): a ticket trigger runs on a from/to test event, on a worktree that links a ticket', async () => {
  const s = setup()
  const ticket = draft({ nodes: [node('t', 'trigger.ticket', { to: ['In Review'], from: [] }), node('end', 'logic.end')] })
  const saved = await s.call('workflow.save', { workflow: ticket })
  assert.deepEqual(saved.result.problems.filter((p) => p.severity === 'error'), [])
  const id = saved.result.id
  const event = { from: 'In Progress', to: 'In Review', byWorkflow: false }
  const refused = async (params) => {
    const r = await s.call('workflow.run', { workflowId: id, ...params })
    return [r.error?.code, r.error?.message]
  }
  assert.deepEqual(await refused({ worktreeId: 'wt1', trigger: event }), ['BAD_REQUEST', 'this worktree has no linked ticket'])
  s.projects.apply('p1', (d) => { d.repositories[0].branchData.x = { ticket: 'ENG-7' } })
  const ran = await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1', trigger: event })
  assert.equal(ran.ok, true, JSON.stringify(ran))
  await s.workflows.settled('p1', ran.result.runId)
  const run = (await s.call('workflowRun.get', { runId: ran.result.runId })).result.run
  assert.deepEqual([run.status, run.trigger], ['succeeded', { kind: 'ticket', by: 'user', test: true, from: 'In Progress', to: 'In Review', byWorkflow: false }])
  assert.equal(s.projects.require('p1').workflows[0].lastRun.test, true)
  // The trigger's own checks (Part A) and the engine's come first or still apply
  assert.deepEqual(await refused({ worktreeId: 'wt1' }), ['BAD_REQUEST', "this workflow's trigger needs a test event"])
  assert.deepEqual(await refused({ worktreeId: 'wt1', trigger: { ...event, event: 'merged' } }), ['BAD_REQUEST', 'no test event field named event'])
  assert.deepEqual(await refused({ trigger: event }), ['BAD_REQUEST', 'choose a worktree'])
  // A worktree with no branch checked out is the engine's refusal, not "no linked ticket"
  s.projects.apply('p1', (d) => { delete d.repositories[0].worktrees[0].branch })
  assert.deepEqual(await refused({ worktreeId: 'wt1', trigger: event }), ['BAD_REQUEST', 'the worktree has no branch checked out'])
})

test('attention: a waiting Request decision is republished on the topic as it comes and goes, and drops with its project', async () => {
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  // As server.ts wires them: the engine's onDecisionsChange and a deleted project's sessions both republish attention
  const published = []
  const refreshAttention = () => published.push(attentionEntries(projects.all(), new Map(), () => 0))
  let clock = 0
  const runs = new WorkflowRunStore(tempDir())
  const history = new HistoryStore(tempDir())
  const workflows = new WorkflowEngine({ projects, runs, history, onDecisionsChange: refreshAttention, env: { now: () => ++clock, call: async () => null, startSession: () => 's', sessionStatus: () => undefined, shell: async () => ({}) } })
  const ctx = { hub, projects, history, workflows, workflowRuns: runs, sessions: { agentRegistry: { checkOn() {} }, forgetProject: refreshAttention } }
  const call = (method, params) => dispatchV2(method, { projectId: 'p1', ...params }, ctx)
  const saved = (await call('workflow.save', { workflow: requestDraft() })).result
  const { runId } = (await call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result
  await workflows.settled('p1', runId)
  const last = () => published.at(-1)
  assert.deepEqual(last().map((e) => [e.sessionId, e.worktreeId, e.title, e.status, e.workflowDecision]), [['', 'wt1', 'Ship', 'attention', { runId, workflowId: saved.id, workflowName: 'Ship', nodeId: 'ask', step: 1, question: 'Ship it?' }]])
  assert.equal(last()[0].since, projects.require('p1').pendingDecisions[0].since)
  assert.equal((await call('workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'ship' })).ok, true)
  assert.deepEqual(last(), [])
  // The answered run ends before the next starts (concurrency skip)
  assert.equal((await workflows.settled('p1', runId)).status, 'succeeded')
  // Another waiting run, then the project is deleted: its entry goes with it
  const second = (await call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result.runId
  await workflows.settled('p1', second)
  assert.equal(last().length, 1)
  assert.equal((await call('project.delete', {})).ok, true)
  assert.deepEqual(last(), [])
})

// W4a: what an MCP call (attribution kind mcp) records on the run: who started, answered or cancelled it, and why
const AGENT = { actor: { kind: 'mcp', terminalId: 'tm1', sessionTitle: 'Release check' }, reason: 'the build is green' }

test('W4a: a run started over MCP keeps startedBy; its answer over MCP keeps answeredBy; history names the session and reason', async () => {
  const s = setup()
  const saved = (await s.call('workflow.save', { workflow: requestDraft() })).result
  const { runId } = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' }, AGENT)).result
  await s.workflows.settled('p1', runId)
  const waiting = (await s.call('workflowRun.get', { runId })).result.run
  assert.deepEqual([waiting.trigger.by, waiting.startedBy], ['mcp', { terminalId: 'tm1', sessionTitle: 'Release check', reason: 'the build is green' }])
  assert.equal((await s.call('workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'ship' }, AGENT)).ok, true)
  const run = await s.workflows.settled('p1', runId)
  assert.deepEqual([run.status, run.steps[1].outputs, run.steps[1].answeredBy], [
    'succeeded', { answer: 'ship', answeredBy: 'mcp' }, { kind: 'mcp', terminalId: 'tm1', sessionTitle: 'Release check', reason: 'the build is green' }
  ])
  assert.equal(run.cancelledBy, undefined)
  // The engine's clock is a counter: the run's entry sorts before the save's, so it is found by kind
  const entry = s.history.feed('p1', { types: ['workflow'] }).events.find((e) => e.kind === 'workflow.run')
  assert.deepEqual([entry.kind, entry.actor, entry.reason, entry.to.text], ['workflow.run', { kind: 'mcp', terminalId: 'tm1', sessionTitle: 'Release check' }, 'the build is green', 'succeeded'])
})

test('W4a: an MCP call without a session or reason still records an agent; a window records none of it', async () => {
  const s = setup()
  const saved = (await s.call('workflow.save', { workflow: requestDraft() })).result
  const bare = { actor: { kind: 'mcp' } }
  const agentRun = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' }, bare)).result.runId
  await s.workflows.settled('p1', agentRun)
  assert.equal((await s.call('workflowRun.answer', { runId: agentRun, nodeId: 'ask', step: 1, key: 'hold' }, bare)).ok, true)
  const answered = await s.workflows.settled('p1', agentRun)
  assert.deepEqual([answered.startedBy, answered.steps[1].answeredBy], [{}, { kind: 'mcp' }])
  // The engine's clock is a counter: the run's entry sorts before the save's, so it is found by kind
  const entry = s.history.feed('p1', { types: ['workflow'] }).events.find((e) => e.kind === 'workflow.run')
  assert.deepEqual([entry.actor, entry.reason], [{ kind: 'mcp' }, undefined])
  const windowRun = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result.runId
  await s.workflows.settled('p1', windowRun)
  assert.equal((await s.callFrom('phone', 'workflowRun.answer', { runId: windowRun, nodeId: 'ask', step: 1, key: 'ship' })).ok, true)
  const byPhone = await s.workflows.settled('p1', windowRun)
  assert.deepEqual([byPhone.startedBy, byPhone.steps[1].outputs.answeredBy, byPhone.steps[1].answeredBy], [undefined, 'phone', undefined])
})

test('W4a: a cancel over MCP keeps cancelledBy; a window cancel keeps none', async () => {
  const s = setup()
  const saved = (await s.call('workflow.save', { workflow: requestDraft() })).result
  const first = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result.runId
  await s.workflows.settled('p1', first)
  assert.equal((await s.call('workflowRun.cancel', { runId: first }, AGENT)).ok, true)
  const cancelled = (await s.call('workflowRun.get', { runId: first })).result.run
  assert.deepEqual([cancelled.status, cancelled.startedBy, cancelled.cancelledBy], ['cancelled', undefined, { terminalId: 'tm1', sessionTitle: 'Release check', reason: 'the build is green' }])
  const second = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result.runId
  await s.workflows.settled('p1', second)
  assert.equal((await s.call('workflowRun.cancel', { runId: second })).ok, true)
  const mine = (await s.call('workflowRun.get', { runId: second })).result.run
  assert.deepEqual([mine.status, mine.cancelledBy], ['cancelled', undefined])
})

test('W4a: a run cancelled over MCP names the canceller and its reason in history; a person cancelling an MCP run keeps the starter but not the starter\'s reason', async () => {
  const s = setup()
  const saved = (await s.call('workflow.save', { workflow: requestDraft() })).result
  const canceller = { actor: { kind: 'mcp', terminalId: 'tm2', sessionTitle: 'Cleanup' }, reason: 'not needed any more' }
  const byWindow = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result.runId
  await s.workflows.settled('p1', byWindow)
  assert.equal((await s.call('workflowRun.cancel', { runId: byWindow }, canceller)).ok, true)
  const byAgent = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' }, AGENT)).result.runId
  await s.workflows.settled('p1', byAgent)
  assert.equal((await s.call('workflowRun.cancel', { runId: byAgent })).ok, true)
  const entries = s.history.feed('p1', { types: ['workflow'] }).events.filter((e) => e.kind === 'workflow.run')
  const of = (runId) => entries.find((e) => e.id === `workflow-run:${runId}`)
  assert.deepEqual([of(byWindow).actor, of(byWindow).reason, of(byWindow).to.text], [{ kind: 'mcp', terminalId: 'tm2', sessionTitle: 'Cleanup' }, 'not needed any more', 'cancelled'])
  assert.deepEqual([of(byAgent).actor, of(byAgent).reason, of(byAgent).to.text], [{ kind: 'mcp', terminalId: 'tm1', sessionTitle: 'Release check' }, undefined, 'cancelled'])
  assert.equal(s.runs.get('p1', byAgent).startedBy.reason, 'the build is green', 'the run keeps it')
})

test('W4a: an MCP caller\'s session id and title and its reason are bounded as history\'s fields are', async () => {
  const s = setup()
  const saved = (await s.call('workflow.save', { workflow: requestDraft() })).result
  const long = { actor: { kind: 'mcp', terminalId: 't'.repeat(300), sessionTitle: 'T'.repeat(300) }, reason: 'r'.repeat(900) }
  const runId = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' }, long)).result.runId
  await s.workflows.settled('p1', runId)
  assert.equal((await s.call('workflowRun.answer', { runId, nodeId: 'ask', step: 1, key: 'ship' }, long)).ok, true)
  const run = await s.workflows.settled('p1', runId)
  const bounded = { terminalId: 't'.repeat(200), sessionTitle: 'T'.repeat(200), reason: 'r'.repeat(500) }
  assert.deepEqual([run.startedBy, run.steps[1].answeredBy], [bounded, { kind: 'mcp', ...bounded }])
  const second = (await s.call('workflow.run', { workflowId: saved.id, worktreeId: 'wt1' })).result.runId
  await s.workflows.settled('p1', second)
  assert.equal((await s.call('workflowRun.cancel', { runId: second }, long)).ok, true)
  assert.deepEqual((await s.call('workflowRun.get', { runId: second })).result.run.cancelledBy, bounded)
})

test('workflow.save (W6a): a typed Start agent with Wait needs a first message; a quick button in a Global step\'s tab is a Global one', async () => {
  const s = setup()
  s.projects.apply('p1', (d) => {
    d.settings.terminalButtons = [{ id: 'qb1', label: 'Fix', text: 'Fix it' }]
    d.settings.globalTerminalButtons = [{ id: 'gb1', label: 'Ask', text: 'Ask it' }]
    d.settings.sessionTypes = [{ id: 'st1', name: 'Review', systemPrompt: '' }, { id: 'st2', name: 'Greet', systemPrompt: '', initialMessage: 'Hello' }]
  })
  const flow = (steps) => draft({
    nodes: [node('t', 'trigger.manual'), ...steps, node('end', 'logic.end')],
    edges: [['t', steps[0].id], ...steps.map((st, i) => [st.id, steps[i + 1]?.id ?? 'end'])].map(([from, to], i) => ({ id: `e${i}`, from: { node: from, port: 'next' }, to: { node: to } }))
  })
  const save = async (steps) => (await s.call('workflow.save', { workflow: flow(steps) })).result
  const silent = await save([node('a', 'action.startAgent', { prompt: '', sessionTypeId: 'st1', wait: true })])
  assert.deepEqual(silent.problems, [{ severity: 'error', nodeId: 'a', field: 'prompt', message: 'Review has no first message: give a Prompt, or turn off Wait' }])
  assert.equal(s.projects.require('p1').workflows.find((w) => w.id === silent.id).enabled, false)
  assert.deepEqual((await save([node('a', 'action.startAgent', { prompt: '', sessionTypeId: 'st2', wait: true })])).problems, [])
  const inGlobal = (buttonId) => save([node('a', 'action.startAgent', { prompt: 'go', where: 'global' }), node('q', 'action.quickButton', { buttonId, where: 'step', from: 'a' })])
  assert.deepEqual((await inGlobal('gb1')).problems, [])
  assert.deepEqual((await inGlobal('qb1')).problems, [{ severity: 'error', nodeId: 'q', field: 'buttonId', message: "that quick button isn't in this project" }])
})

test('workflow.save (W6a): a step naming a quick button, session type or custom tag the project lacks is a problem; a run starts anyway and the step fails', async () => {
  const s = setup()
  s.projects.apply('p1', (d) => {
    d.settings.terminalButtons = [{ id: 'qb1', label: 'Fix', text: 'Fix {TICKET}' }]
    d.settings.sessionTypes = [{ id: 'st1', name: 'Review', systemPrompt: '' }]
    d.settings.customTags = [{ id: 'ct1', name: 'Hot', color: '#ff0000' }]
  })
  const flow = (config) => draft({
    nodes: [node('t', 'trigger.manual'), node('q', 'action.quickButton', { where: 'new', ...config }), node('end', 'logic.end')],
    edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'q' } }, { id: 'e2', from: { node: 'q', port: 'next' }, to: { node: 'end' } }]
  })
  const gone = await s.call('workflow.save', { workflow: flow({ buttonId: 'gone' }) })
  assert.deepEqual(gone.result.problems, [{ severity: 'error', nodeId: 'q', field: 'buttonId', message: "that quick button isn't in this project" }])
  assert.equal(s.projects.require('p1').workflows.find((w) => w.id === gone.result.id).enabled, false)
  const unfilled = await s.call('workflow.save', { workflow: flow({ buttonId: 'qb1' }) })
  assert.deepEqual(unfilled.result.problems.map((p) => [p.severity, p.field]), [['error', 'inputs.TICKET']])
  const ok = await s.call('workflow.save', { workflow: flow({ buttonId: 'qb1', inputs: { TICKET: 'ENG-1' } }) })
  assert.deepEqual(ok.result.problems, [])
  assert.equal(s.projects.require('p1').workflows.find((w) => w.id === ok.result.id).enabled, true)
  // A worktree button's id under where 'global' names the Global list, which lacks it
  const globalWhere = await s.call('workflow.save', { workflow: flow({ buttonId: 'qb1', where: 'global', inputs: { TICKET: 'ENG-1' } }) })
  assert.deepEqual(globalWhere.result.problems, [{ severity: 'error', nodeId: 'q', field: 'buttonId', message: "that quick button isn't in this project" }])
  // Session type and custom tags
  const typed = await s.call('workflow.save', { workflow: draft({
    nodes: [node('t', 'trigger.manual'), node('a', 'action.startAgent', { prompt: 'hi', sessionTypeId: 'nope' }), node('c', 'action.customTags', { add: ['ct1', 'zz'], remove: [] }), node('end', 'logic.end')],
    edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'a' } }, { id: 'e2', from: { node: 'a', port: 'next' }, to: { node: 'c' } }, { id: 'e3', from: { node: 'c', port: 'next' }, to: { node: 'end' } }]
  }) })
  assert.deepEqual(typed.result.problems.map((p) => [p.severity, p.nodeId, p.field, p.message]), [
    ['error', 'a', 'sessionTypeId', "that session type isn't in this project"],
    ['warning', 'c', 'add', "a tag isn't in this project any more (zz)"]
  ])
  // The button deleted after the save: a run by hand starts, and the step fails
  s.projects.apply('p1', (d) => { d.settings.terminalButtons = [] })
  const ran = await s.call('workflow.run', { workflowId: ok.result.id, worktreeId: 'wt1' })
  assert.equal(ran.ok, true, JSON.stringify(ran))
  const run = await s.workflows.settled('p1', ran.result.runId)
  assert.equal(run.status, 'failed')
  const step = run.steps.find((x) => x.nodeId === 'q')
  assert.deepEqual([step.status, step.error], ['failed', "the quick button qb1 isn't in this project any more"])
})

test('save history: a save that changes only notes or frames records nothing; one that leaves them out keeps them', async () => {
  const s = setup()
  const { id } = (await s.call('workflow.save', { workflow: draft() })).result
  const notes = [{ id: 'n1', position: { x: 0, y: 0 }, size: { w: 200, h: 120 }, text: 'x', color: 'yellow' }]
  const frames = [{ id: 'f1', position: { x: 0, y: 0 }, size: { w: 300, h: 200 }, label: 'L', color: 'grey' }]
  const boarded = await s.call('workflow.save', { workflow: draft({ id, notes, frames }) })
  assert.equal(boarded.result.version, 2)
  assert.deepEqual(s.kinds(), ['workflow.created'])
  await s.call('workflow.save', { workflow: draft({ id, name: 'Ship it' }) })
  const stored = s.projects.require('p1').workflows[0]
  assert.deepEqual([stored.notes, stored.frames], [notes, frames])
  assert.deepEqual(s.kinds(), ['workflow.edited', 'workflow.created'])
})

test('2c-2a: a workflow saved or deleted prunes the project\'s held trigger events at once; a refused one does not', async () => {
  const pruned = []
  const s = setup({ workflowTriggers: { pruneHeld: (projectId) => pruned.push(projectId) } })
  const saved = await s.call('workflow.save', { workflow: draft() })
  assert.deepEqual(pruned, ['p1'])
  await s.call('workflow.save', { workflow: { ...draft({ enabled: false }), id: saved.result.id }, expectedVersion: 1 })
  assert.deepEqual(pruned, ['p1', 'p1'])
  assert.equal((await s.call('workflow.save', { workflow: draft({ name: '' }) })).error.code, 'BAD_REQUEST')
  assert.equal((await s.call('workflow.delete', { workflowId: 'nope' })).error.code, 'NOT_FOUND')
  assert.deepEqual(pruned, ['p1', 'p1'], 'refused: no prune')
  assert.equal((await s.call('workflow.delete', { workflowId: saved.result.id })).ok, true)
  assert.deepEqual(pruned, ['p1', 'p1', 'p1'])
})
