// scripts/serverAutomationWorkflows.test.mjs — automations that run a workflow (automationWorkflows): the input
// checks and save (model.ts), the scheduler's workflow runs against a fake engine (scheduler.ts), the v2 methods
// (automationHandlers.ts) and the MCP tools' shapes (mcp/automations.ts). Nothing here starts an agent or a run.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkInput, checkWorkflowChoice, saveAutomation } from '../server/src/automations/model.ts'
import { AutomationScheduler } from '../server/src/automations/scheduler.ts'
import { automationInput, describeAutomation, workflowChoiceInput } from '../server/src/mcp/automations.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { welcomeCapabilities } from '../server/src/capabilities.ts'
import { startedByText } from '../src/shared/workflows/runs.ts'
import { builtinAgents } from './agentsHarness.mjs'

const AGENTS = builtinAgents()
const T0 = Date.UTC(2026, 0, 5, 8, 59)
const code = (fn) => {
  try {
    fn()
    return 'ok'
  } catch (err) {
    return `${err.code}: ${err.message}`
  }
}

const workflow = (over = {}) => ({
  id: 'w1',
  name: 'Nightly checks',
  enabled: true,
  version: 1,
  inputs: [{ key: 'target', label: 'Target', type: 'string', required: true }, { key: 'deep', label: 'Deep', type: 'boolean', required: false }],
  nodes: [{ id: 'start', kind: 'trigger.manual', position: { x: 0, y: 0 }, config: {} }],
  edges: [],
  settings: {},
  createdAt: T0,
  updatedAt: T0,
  ...over
})
const scheduled = workflow({ id: 'w2', name: 'Cron one', inputs: [], nodes: [{ id: 'start', kind: 'trigger.schedule', position: { x: 0, y: 0 }, config: { cron: '0 9 * * *', timeZone: 'UTC' } }] })
const noWorktree = workflow({ id: 'w3', name: 'Anywhere', inputs: [], nodes: [{ id: 'start', kind: 'trigger.manual', position: { x: 0, y: 0 }, config: { allowNoWorktree: true } }] })
const choice = (over = {}) => ({ workflowId: 'w1', worktree: { repoId: 'r1', branch: 'main' }, inputs: { target: 'api' }, ...over })
const input = (over = {}) => ({ name: 'Nightly', prompt: '', schedule: { cron: '*/5 * * * *', tz: 'UTC' }, enabled: true, workflow: choice(), ...over })
const auto = (over = {}) => ({ id: 'a', name: 'Nightly', prompt: '', schedule: { cron: '*/5 * * * *', tz: 'UTC' }, enabled: true, createdAt: T0, lastSlot: T0, history: [], workflow: choice(), ...over })
const project = (automations = []) => ({
  id: 'p1',
  name: 'Demo',
  settings: {},
  globalSessions: [],
  repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', path: '/repo', branch: 'main', isMain: true }] }],
  workflows: [workflow(), scheduled, noWorktree],
  automations
})

// ---- model.ts -----------------------------------------------------------------------------------

test('checkInput: a workflow automation needs no prompt and has no agent', () => {
  const out = checkInput({ ...input({ llm: { provider: 'claude' } }), prompt: undefined }, T0, AGENTS)
  assert.deepEqual([out.prompt, out.llm, out.workflow], ['', undefined, choice()])
  assert.match(code(() => checkInput(input({ workflow: null }), T0, AGENTS)), /automation.prompt must not be empty/)
  assert.match(code(() => checkInput(input({ workflow: { workflowId: '' } }), T0, AGENTS)), /workflowId must be a non-empty string/)
  assert.match(code(() => checkInput(input({ workflow: choice({ worktree: { repoId: 'r1' } }) }), T0, AGENTS)), /worktree must be \{ repoId, branch \}/)
  assert.match(code(() => checkInput(input({ workflow: choice({ inputs: [] }) }), T0, AGENTS)), /inputs must be an object/)
})

test('checkInput: no workflow field on an update of a workflow automation keeps it, and its prompt may stay empty', () => {
  const { workflow: _w, ...older } = input({ id: 'a' })
  const out = checkInput(older, T0, AGENTS, () => undefined, () => choice())
  assert.deepEqual([out.workflow, out.prompt], [undefined, ''])
})

test('saveAutomation: workflow absent keeps it, null clears it; a workflow automation drops its llm', () => {
  const created = saveAutomation([], checkInput(input(), T0, AGENTS), T0, () => 'a')
  assert.deepEqual(created.list[0].workflow, choice())
  const kept = saveAutomation(created.list, { ...checkInput(input({ id: 'a', name: 'Renamed' }), T0, AGENTS), workflow: undefined }, T0, () => 'x')
  assert.deepEqual([kept.list[0].name, kept.list[0].workflow], ['Renamed', choice()])
  const cleared = saveAutomation(kept.list, checkInput(input({ id: 'a', prompt: 'Triage', workflow: null, llm: { provider: 'claude' } }), T0, AGENTS), T0, () => 'x')
  assert.deepEqual([cleared.list[0].workflow, cleared.list[0].prompt, cleared.list[0].llm?.provider], [undefined, 'Triage', 'claude'])
  const back = saveAutomation(cleared.list, checkInput(input({ id: 'a' }), T0, AGENTS), T0, () => 'x')
  assert.deepEqual([back.list[0].workflow, back.list[0].llm], [choice(), undefined])
})

test('checkWorkflowChoice: the project\'s Run by hand workflow, a worktree when it needs one, inputs it takes', () => {
  const p = project()
  assert.deepEqual(checkWorkflowChoice(p, choice({ inputs: { target: 'api', deep: null } })), choice())
  assert.deepEqual(checkWorkflowChoice(p, { workflowId: 'w3' }), { workflowId: 'w3' })
  assert.match(code(() => checkWorkflowChoice(p, choice({ workflowId: 'gone' }))), /BAD_REQUEST: .*no workflow with id "gone"/)
  assert.match(code(() => checkWorkflowChoice(p, { workflowId: 'w2' })), /Cron one is not a Run by hand workflow/)
  assert.match(code(() => checkWorkflowChoice(p, choice({ worktree: undefined }))), /runs on a worktree; choose one/)
  assert.match(code(() => checkWorkflowChoice(p, choice({ worktree: { repoId: 'nope', branch: 'main' } }))), /no repository with id "nope"/)
  assert.match(code(() => checkWorkflowChoice(p, choice({ inputs: {} }))), /automation.workflow.inputs: input target is required/)
  assert.match(code(() => checkWorkflowChoice(p, choice({ inputs: { target: 'x', other: 1 } }))), /no input named other/)
})

// ---- scheduler.ts -------------------------------------------------------------------------------

function setup(automations, { refuse } = {}) {
  const projects = new ProjectState({ hub: new TopicHub(), store: { save() {}, remove() {} }, onSummariesChange() {} }, [project(automations)])
  const sessionsStarted = []
  const sessions = { start: (p) => { sessionsStarted.push(p); return { sessionId: 's1', ptyId: 'pty1' } }, renew: () => ({ ptyId: 'pty2' }) }
  const runs = []
  const engine = {
    start: (projectId, workflowId, req) => {
      if (refuse) throw refuse
      runs.push({ projectId, workflowId, ...req })
      return { id: `run${runs.length}` }
    }
  }
  let clock = T0
  const scheduler = new AutomationScheduler({ projects, sessions, now: () => clock })
  scheduler.setWorkflows(engine)
  const call = (method, params, attribution) => dispatchV2(method, { projectId: 'p1', ...params }, { hub: new TopicHub(), projects, automations: scheduler, sessions: { agentRegistry: AGENTS }, ...(attribution ? { attribution } : {}) })
  return { projects, scheduler, runs, sessionsStarted, call, setClock: (t) => (clock = t), list: () => projects.require('p1').automations }
}

test('check(): an on-time slot starts a run of the workflow on its branch\'s worktree, by the automation; no session', () => {
  const s = setup([auto()])
  s.setClock(Date.UTC(2026, 0, 5, 9, 0, 30))
  s.scheduler.check()
  assert.deepEqual(s.runs, [{ projectId: 'p1', workflowId: 'w1', subject: { repositoryId: 'r1', worktreeId: 'wt1' }, inputs: { target: 'api' }, by: 'automation' }])
  assert.equal(s.sessionsStarted.length, 0)
  assert.deepEqual(s.list()[0].history, [{ at: Date.UTC(2026, 0, 5, 9, 0, 30), slot: Date.UTC(2026, 0, 5, 9), trigger: 'schedule', outcome: 'ran', workflowRunId: 'run1' }])
})

test('run(): a workflow that allows no worktree runs with none; the engine\'s refusal is recorded as failed', () => {
  const s = setup([auto({ workflow: { workflowId: 'w3' } })])
  s.scheduler.run('p1', 'a', 'missed')
  assert.deepEqual([s.runs[0].subject, s.runs[0].inputs, s.runs[0].by], [null, {}, 'automation'])
  const busy = Object.assign(new Error('Anywhere is already running on this project'), { code: 'CONFLICT' })
  const r = setup([auto()], { refuse: busy })
  const { run, error } = r.scheduler.run('p1', 'a', 'manual')
  assert.deepEqual([run.outcome, run.error, error.code], ['failed', 'Anywhere is already running on this project', 'CONFLICT'])
  assert.equal(r.list()[0].history[0].outcome, 'failed')
})

test('run(): no worktree on the branch, or no engine, fails the run', () => {
  const s = setup([auto({ workflow: choice({ worktree: { repoId: 'r1', branch: 'gone' } }) })])
  const { run } = s.scheduler.run('p1', 'a', 'schedule', T0)
  assert.deepEqual([run.outcome, run.error, s.runs.length], ['failed', 'no worktree has gone checked out', 0])
  const n = setup([auto()])
  n.scheduler.setWorkflows(undefined)
  assert.equal(n.scheduler.run('p1', 'a', 'manual').run.error, 'this server runs no workflows')
})

// ---- v2 methods ---------------------------------------------------------------------------------

test('welcome lists automationWorkflows', () => {
  assert.ok(welcomeCapabilities(false).includes('automationWorkflows'))
})

test('automation.save checks the workflow against the project; a phone\'s save without the field keeps it', () => {
  const s = setup()
  const created = s.call('automation.save', { automation: input({ workflow: choice({ inputs: { target: 'api', deep: false } }) }) })
  assert.equal(created.ok, true)
  assert.deepEqual(s.list()[0].workflow, choice({ inputs: { target: 'api', deep: false } }))
  assert.equal(s.call('automation.save', { automation: input({ workflow: { workflowId: 'w2' } }) }).error.code, 'BAD_REQUEST')
  // An older phone renames it: every field it knows, no workflow
  const { workflow: _w, ...older } = input({ id: created.result.id, name: 'Renamed' })
  assert.equal(s.call('automation.save', { automation: older }).ok, true)
  assert.deepEqual([s.list()[0].name, s.list()[0].workflow?.workflowId], ['Renamed', 'w1'])
})

test('automation.runNow returns the workflow run; an MCP caller is kept on the run', () => {
  const s = setup([auto({ enabled: false })])
  assert.deepEqual(s.call('automation.runNow', { automationId: 'a' }), { ok: true, result: { workflowRunId: 'run1' } })
  assert.equal(s.runs[0].by, 'user')
  s.call('automation.runNow', { automationId: 'a' }, { actor: { kind: 'mcp', terminalId: 't9', sessionTitle: 'Helper' }, reason: 'check' })
  assert.deepEqual([s.runs[1].by, s.runs[1].startedBy], ['mcp', { terminalId: 't9', sessionTitle: 'Helper', reason: 'check' }])
  const missed = setup([auto({ missed: { since: T0, count: 2 } })])
  assert.deepEqual(missed.call('automation.resolveMissed', { run: ['a'], dismiss: [] }).result, { started: [{ automationId: 'a', workflowRunId: 'run1' }] })
})

// ---- MCP shapes ---------------------------------------------------------------------------------

test('workflowChoiceInput: given fields over the stored choice of the same workflow; null clears; nothing given keeps', () => {
  const stored = choice()
  assert.equal(workflowChoiceInput(stored, {}), undefined)
  assert.equal(workflowChoiceInput(stored, { workflowId: null }), null)
  assert.deepEqual(workflowChoiceInput(stored, { inputs: { target: 'web' } }), choice({ inputs: { target: 'web' } }))
  assert.deepEqual(workflowChoiceInput(stored, { workflowId: 'w3' }), { workflowId: 'w3' })
  assert.deepEqual(workflowChoiceInput(stored, { worktree: null }), { workflowId: 'w1', inputs: { target: 'api' } })
  assert.match(code(() => workflowChoiceInput(undefined, { inputs: {} })), /pass workflow too/)
})

test('automationInput: a workflow automation is created without a prompt; describeAutomation shows the workflow', () => {
  const made = automationInput(undefined, { name: 'N', cron: '0 9 * * *', workflow: choice() }, 'UTC')
  assert.deepEqual([made.prompt, made.workflow], ['', choice()])
  assert.match(code(() => automationInput(undefined, { name: 'N', cron: '0 9 * * *' }, 'UTC')), /prompt is required/)
  const p = project([auto({ history: [{ at: T0, trigger: 'schedule', outcome: 'ran', workflowRunId: 'run1' }] })])
  const d = describeAutomation(p, p.automations[0], T0)
  assert.equal(d.prompt, undefined)
  assert.deepEqual(d.workflow, { id: 'w1', name: 'Nightly checks', worktree: { branch: 'main' }, inputs: { target: 'api' } })
  assert.equal(d.history[0].workflowRunId, 'run1')
})

test('a run an automation started says so', () => {
  assert.equal(startedByText({ by: 'automation', test: false }), 'Started by an automation')
})

test("automation.save: an automation turned into a workflow one lets its run tab go, as a normal Global session", () => {
  const s = setup([{ ...auto({ prompt: 'Triage' }), workflow: undefined }])
  s.projects.apply('p1', (d) => { d.globalSessions.push({ id: 's1', title: 'Nightly · 09:00', llm: { provider: 'claude' }, queue: [], status: 'idle', context: { kind: 'automation', automationId: 'a' } }) })
  assert.equal(s.call('automation.save', { automation: input({ id: 'a' }) }).ok, true)
  assert.equal(s.projects.require('p1').globalSessions[0].context, undefined)
})
