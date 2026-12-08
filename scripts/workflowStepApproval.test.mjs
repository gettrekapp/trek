// scripts/workflowStepApproval.test.mjs — Approve each step: the gate helper, the engine's gate, the capability
import test from 'node:test'
import assert from 'node:assert/strict'
import { GATE_OPTIONS, isGated, gateWait, isGateWait } from '../src/shared/workflows/stepGate.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'
import { withSettings } from '../src/renderer/src/workflows.ts'
import { CAPABILITY } from '../src/shared/protocolV2.ts'
import { STATIC_CAPABILITIES } from '../server/src/capabilities.ts'
import { FEATURE_NAMES } from '../src/renderer/src/backendFeatures.ts'

test('stepGate: which kinds pause, and the wait they get', () => {
  assert.equal(isGated('trigger.manual'), false)
  assert.equal(isGated('trigger.schedule'), false)
  assert.equal(isGated('logic.end'), false)
  assert.equal(isGated('decide.request'), false, 'it already waits for a person')
  for (const k of ['logic.if', 'logic.wait', 'action.shell', 'action.startAgent', 'decide.ask']) assert.equal(isGated(k), true, k)
  assert.deepEqual(GATE_OPTIONS.map((o) => o.key), ['run', 'rest', 'stop'])
  const w = gateWait('build', 'Run command')
  assert.deepEqual(w, { kind: 'decision', gate: true, question: 'Run step build (Run command)?', options: [{ key: 'run', label: 'Run step' }, { key: 'rest', label: 'Run the rest' }, { key: 'stop', label: 'Stop run' }] })
  w.options[0].label = 'changed'
  assert.equal(GATE_OPTIONS[0].label, 'Run step', 'gateWait copies the options')
  assert.equal(isGateWait(w), true)
  assert.equal(isGateWait({ kind: 'decision', question: 'q', options: [] }), false)
  assert.equal(isGateWait(undefined), false)
})

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfgate-')); dirs.push(d); return d }
const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const SUBJECT = { repositoryId: 'r1', worktreeId: 'wt1' }
/** t → a → b → end, both shell steps (faked) */
const gated = (settings = { concurrency: 'parallel', stepApproval: true }) => ({
  id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], createdAt: 0, updatedAt: 0, settings,
  nodes: [node('t', 'trigger.manual'), node('a', 'action.shell', { command: 'one' }), node('b', 'action.shell', { command: 'two' }), node('end', 'logic.end')],
  edges: [edge('t', 'next', 'a'), edge('a', 'next', 'b'), edge('b', 'next', 'end')]
})

function setup(workflows, runsDir = tempDir(), projectsIn, extraHandlers = {}) {
  const ran = []
  const projects = projectsIn ?? new ProjectState({ hub: new TopicHub(), store: { save() {}, remove() {} }, onSummariesChange() {} }, [{
    id: 'p1', name: 'Demo', settings: {}, globalSessions: [], workflows,
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }]
  }])
  const runs = new WorkflowRunStore(runsDir)
  let clock = 1_000
  const env = { now: () => ++clock, branchState: async () => 'none', call: async () => null, startSession: () => 's1', sessionStatus: () => undefined, shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) }
  let ids = 0
  const handlers = { ...NODE_HANDLERS, 'action.shell': { run: async (ctx) => { ran.push(ctx.node.id); return { port: 'next', outputs: { exitCode: 0 } } } }, ...extraHandlers }
  const engine = new WorkflowEngine({ projects, runs, env, handlers, newId: () => `run${++ids}`, timers: { set: () => ({}), clear() {} } })
  return { engine, projects, runs, ran, runsDir, project: () => projects.require('p1') }
}
const start = (s, extra = {}) => s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user', ...extra }).id)
const gateAt = (run) => [run.status, run.steps.at(-1).nodeId, run.steps.at(-1).status, run.wait?.gate ?? null]

test('engine: a run with step approval waits before each step but the trigger and End', async () => {
  const s = setup([gated()])
  let r = await start(s)
  assert.equal(r.stepApproval, true)
  assert.deepEqual(gateAt(r), ['waiting', 'a', 'waiting', true])
  assert.equal(r.wait.question, 'Run step a (Run command)?')
  assert.equal(r.steps.at(-1).inputs, undefined, 'nothing rendered before it runs')
  assert.deepEqual(s.ran, [])
  assert.deepEqual(s.project().pendingDecisions.map((d) => [d.nodeId, d.step, d.options.map((o) => o.key)]), [['a', 1, ['run', 'rest', 'stop']]])
  s.engine.answer('p1', r.id, 'a', 1, 'run', 'desktop')
  r = await s.engine.settled('p1', r.id)
  assert.deepEqual(s.ran, ['a'])
  assert.deepEqual(gateAt(r), ['waiting', 'b', 'waiting', true])
  assert.equal(r.steps[1].status, 'succeeded')
  assert.deepEqual([r.steps[1].approval.key, r.steps[1].approval.by], ['run', 'desktop'])
  assert.equal(r.steps.length, 3, 'the approved step ran in its own record')
  s.engine.answer('p1', r.id, 'b', 2, 'run', 'phone')
  r = await s.engine.settled('p1', r.id)
  assert.deepEqual([r.status, r.steps.map((x) => x.nodeId), s.ran], ['succeeded', ['t', 'a', 'b', 'end'], ['a', 'b']])
  assert.equal(s.project().pendingDecisions, undefined)
})

test('engine: Run the rest stops pausing; Stop run cancels', async () => {
  const s = setup([gated()])
  let r = await start(s)
  s.engine.answer('p1', r.id, 'a', 1, 'rest', 'desktop')
  r = await s.engine.settled('p1', r.id)
  assert.deepEqual([r.status, r.stepApproval, s.ran], ['succeeded', undefined, ['a', 'b']])
  assert.equal(r.steps[1].approval.key, 'rest')
  r = await start(s)
  s.engine.answer('p1', r.id, 'a', 1, 'stop', 'mcp', { kind: 'mcp', terminalId: 'term9', reason: 'not now' })
  r = await s.engine.settled('p1', r.id)
  assert.deepEqual([r.status, r.steps.at(-1).nodeId, r.steps.at(-1).status], ['cancelled', 'a', 'cancelled'])
  assert.deepEqual(r.cancelledBy, { terminalId: 'term9', reason: 'not now' })
  assert.deepEqual(s.ran, ['a', 'b'], 'the stopped run ran nothing')
  assert.throws(() => s.engine.answer('p1', r.id, 'a', 1, 'run', 'desktop'), (e) => e.code === 'CONFLICT')
})

test('engine: the hand run overrides the setting; no setting, no gate', async () => {
  let s = setup([gated()])
  let r = await start(s, { stepApproval: false })
  assert.deepEqual([r.status, r.stepApproval], ['succeeded', undefined])
  s = setup([gated({ concurrency: 'parallel' })])
  r = await start(s)
  assert.equal(r.status, 'succeeded')
  r = await start(s, { stepApproval: true })
  assert.deepEqual(gateAt(r), ['waiting', 'a', 'waiting', true])
})

test('engine: a cancel at the gate; the gate survives a restart', async () => {
  const s = setup([gated()])
  const first = await start(s)
  const c = s.engine.cancel('p1', first.id)
  assert.deepEqual([c.status, c.steps.at(-1).status], ['cancelled', 'cancelled'])
  const r = await start(s)
  s.engine.stop()
  const fresh = setup([gated()], s.runsDir, s.projects)
  fresh.engine.recover()
  assert.deepEqual(gateAt(fresh.runs.get('p1', r.id)), ['waiting', 'a', 'waiting', true])
  fresh.engine.answer('p1', r.id, 'a', 1, 'rest', 'desktop')
  const done = await fresh.engine.settled('p1', r.id)
  assert.deepEqual([done.status, fresh.ran], ['succeeded', ['a', 'b']])
})

test('engine: a Request decision step is not gated: the run waits on its own question', async () => {
  const w = gated()
  w.nodes[1] = node('a', 'decide.request', { question: 'Ship?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] })
  w.nodes.push(node('stop2', 'logic.end'))
  w.edges = [edge('t', 'next', 'a'), edge('a', 'yes', 'b'), edge('a', 'no', 'stop2'), edge('b', 'next', 'end')]
  const s = setup([w])
  let r = await start(s)
  assert.deepEqual([r.status, r.wait.gate, r.wait.question, r.steps.length, r.steps[1].approval], ['waiting', undefined, 'Ship?', 2, undefined])
  s.engine.answer('p1', r.id, 'a', 1, 'yes', 'desktop')
  r = await s.engine.settled('p1', r.id)
  assert.deepEqual(gateAt(r), ['waiting', 'b', 'waiting', true])
  assert.equal(r.steps[1].port, 'yes')
})

test('engine: after Run the rest the stored run has no stepApproval', async () => {
  const s = setup([gated()])
  const r = await start(s)
  s.engine.answer('p1', r.id, 'a', 1, 'rest', 'desktop')
  await s.engine.settled('p1', r.id)
  assert.equal('stepApproval' in s.runs.get('p1', r.id), false)
})

/** A stored run whose gate at `a` was approved but whose step hadn't run when the server stopped */
async function approvedThenStopped(w) {
  const s = setup([w])
  const r = await start(s)
  s.engine.stop()
  const stored = s.runs.get('p1', r.id)
  stored.status = 'running'
  delete stored.wait
  Object.assign(stored.steps.at(-1), { status: 'running', approval: { key: 'run', by: 'desktop', at: 5 } })
  s.runs.save(stored)
  const fresh = setup([w], s.runsDir, s.projects)
  fresh.engine.recover()
  return { fresh, id: r.id }
}

test('engine: restart after an approval: a pure step waits at its gate again, a side effect is interrupted', async () => {
  const pure = gated()
  pure.nodes[1] = node('a', 'logic.if', { condition: 'true == true' })
  pure.edges = [edge('t', 'next', 'a'), edge('a', 'true', 'b'), edge('a', 'false', 'end'), edge('b', 'next', 'end')]
  let { fresh, id } = await approvedThenStopped(pure)
  let r = await fresh.engine.settled('p1', id)
  assert.deepEqual(gateAt(r), ['waiting', 'a', 'waiting', true])
  assert.deepEqual([r.steps.length, r.steps[1].approval], [2, undefined], 'a fresh record')
  ;({ fresh, id } = await approvedThenStopped(gated()))
  r = await fresh.engine.settled('p1', id)
  assert.deepEqual([r.status, r.steps.at(-1).status, r.error, fresh.ran], ['failed', 'interrupted', 'a: the server stopped during this step', []])
})

test('engine: a record that runs again is not gated again', async () => {
  const w = gated()
  w.nodes[1] = node('a', 'logic.if', { condition: 'true == true' })
  w.edges = [edge('t', 'next', 'a'), edge('a', 'true', 'b'), edge('a', 'false', 'end'), edge('b', 'next', 'end')]
  let calls = 0
  const s = setup([w], undefined, undefined, { 'logic.if': { run: async () => (++calls === 1 ? { again: true, progress: { done: [] } } : { port: 'true' }) } })
  let r = await start(s)
  s.engine.answer('p1', r.id, 'a', 1, 'run', 'desktop')
  r = await s.engine.settled('p1', r.id)
  assert.equal(calls, 2)
  assert.deepEqual(gateAt(r), ['waiting', 'b', 'waiting', true])
  assert.deepEqual(r.steps.map((x) => [x.nodeId, x.status]), [['t', 'succeeded'], ['a', 'succeeded'], ['b', 'waiting']], 'one record, one gate for a')
})

test('the workflowStepApproval capability is offered and is a client feature', () => {
  assert.equal(CAPABILITY.workflowStepApproval, 'workflowStepApproval')
  assert.ok(STATIC_CAPABILITIES.includes('workflowStepApproval'))
  assert.ok(FEATURE_NAMES.includes('workflowStepApproval'))
})

test('withSettings: stepApproval on and off', () => {
  const w = { ...gated({ concurrency: 'skip' }), description: undefined }
  assert.equal(withSettings(w, { stepApproval: true }).settings.stepApproval, true)
  assert.equal(withSettings({ ...w, settings: { concurrency: 'skip', stepApproval: true } }, { stepApproval: false }).settings.stepApproval, false)
  assert.equal(withSettings(w, { name: 'x' }).settings.stepApproval, undefined)
})
