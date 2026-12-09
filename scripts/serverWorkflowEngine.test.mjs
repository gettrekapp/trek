// scripts/serverWorkflowEngine.test.mjs — the workflow run engine (server/src/workflows/engine.ts) with fake handlers and env.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine, pendingDecisionsOf } from '../server/src/workflows/engine.ts'
import { NODE_HANDLERS, speakHandler } from '../server/src/workflows/nodes.ts'
import { HistoryStore } from '../server/src/history/store.ts'
import { describeEvent } from '../src/shared/historyText.ts'
import { historyLevel, HISTORY_FEED_TYPES } from '../src/shared/historyLevel.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfeng-')); dirs.push(d); return d }

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const workflow = (nodes, edges, over = {}) => ({ id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0, ...over })

function setup(workflows, { handlers = {}, sessionStatus = () => 'working', call = async () => null, onDecisionsChange, env: more = {} } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', settings: {}, globalSessions: [], workflows,
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const runs = new WorkflowRunStore(tempDir())
  let clock = 1_000
  const timers = []
  const env = { now: () => clock, branchState: async () => 'none', call, startSession: () => 's1', sessionStatus: (_p, id) => live(sessionStatus(id)), shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }), ...more }
  let ids = 0
  const engine = new WorkflowEngine({
    projects, runs, env, handlers: { ...NODE_HANDLERS, ...handlers }, newId: () => `run${++ids}`,
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } },
    ...(onDecisionsChange ? { onDecisionsChange } : {})
  })
  const tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } }
  return { engine, projects, runs, timers, tick, project: () => projects.require('p1') }
}

const SUBJECT = { repositoryId: 'r1', worktreeId: 'wt1' }
/** A session an agent runs, in this status (undefined: gone) */
const live = (status) => (status === undefined ? undefined : { status, running: true })
const straight = workflow([node('t', 'trigger.manual'), node('if', 'logic.if', { condition: 'inputs.go' }), node('ok', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })], [edge('t', 'next', 'if'), edge('if', 'true', 'ok'), edge('if', 'false', 'no')], { inputs: [{ key: 'go', label: 'Go', type: 'boolean', required: true }] })

test('a run follows the ports and ends; summaries and store follow', async () => {
  const s = setup([straight])
  const started = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: { go: true }, by: 'user' })
  const run = await s.engine.settled('p1', started.id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(run.steps.map((x) => [x.nodeId, x.status, x.port]), [['t', 'succeeded', 'next'], ['if', 'succeeded', 'true'], ['ok', 'succeeded', '']])
  assert.equal(s.project().workflows[0].lastRun.status, 'succeeded')
  assert.equal(s.project().workflows[0].lastRun.by, 'user')
  assert.equal(s.project().workflowRuns, undefined)
  assert.equal(s.runs.get('p1', run.id).status, 'succeeded')
  const failed = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: { go: false }, by: 'user' }).id)
  assert.equal(failed.status, 'failed')
})

test('start refuses: problems, disabled, subject, inputs', () => {
  const code = (fn) => { try { fn(); return 'ok' } catch (err) { return `${err.code}: ${err.message}` } }
  const s = setup([straight, workflow([node('t', 'trigger.manual')], [], { id: 'w2' }), { ...straight, id: 'w3', enabled: false }])
  assert.equal(code(() => s.engine.start('p1', 'w2', { subject: SUBJECT, inputs: {}, by: 'user' })), "BAD_REQUEST: the workflow has problems: next isn't connected: connect it to the next step or to End")
  assert.equal(code(() => s.engine.start('p1', 'w3', { subject: SUBJECT, inputs: { go: true }, by: 'user' })), 'BAD_REQUEST: the workflow is disabled')
  assert.equal(code(() => s.engine.start('p1', 'w1', { subject: null, inputs: { go: true }, by: 'user' })), 'BAD_REQUEST: choose a worktree')
  assert.equal(code(() => s.engine.start('p1', 'w1', { subject: { repositoryId: 'r1', worktreeId: 'zz' }, inputs: { go: true }, by: 'user' })), 'NOT_FOUND: No worktree with id "zz"')
  assert.equal(code(() => s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' })), 'BAD_REQUEST: input go is required')
  assert.equal(code(() => s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: { go: 'yes' }, by: 'user' })), 'BAD_REQUEST: input go must be true or false')
  assert.equal(code(() => s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: { go: true, extra: 1 }, by: 'user' })), 'BAD_REQUEST: no input named extra')
  assert.equal(code(() => s.engine.start('p1', 'nope', { subject: SUBJECT, inputs: {}, by: 'user' })), 'NOT_FOUND: No workflow with id "nope"')
})

const failing = (onError) => workflow(
  [node('t', 'trigger.manual'), node('sh', 'action.shell', { command: 'x' }, onError ? { onError } : {}), node('ok', 'logic.end'), node('err', 'logic.end', { outcome: 'failed' })],
  [edge('t', 'next', 'sh'), edge('sh', 'next', 'ok'), ...(onError === 'route' ? [edge('sh', 'error', 'err')] : [])]
)
const boom = { 'action.shell': { run: async () => { throw Object.assign(new Error('the command exited with 2'), { outputs: { exitCode: 2 } }) } } }

test('onError: fail, continue, route', async () => {
  for (const [onError, status, last] of [[undefined, 'failed', 'sh'], ['continue', 'succeeded', 'ok'], ['route', 'failed', 'err']]) {
    const s = setup([failing(onError)], { handlers: boom })
    const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
    assert.deepEqual([run.status, run.steps.at(-1).nodeId], [status, last], String(onError))
    assert.deepEqual([run.steps[1].status, run.steps[1].error, run.steps[1].outputs], ['failed', 'the command exited with 2', { exitCode: 2 }])
    if (!onError) assert.equal(run.error, 'sh: the command exited with 2')
  }
})

const agentFlow = (over = {}) => workflow(
  [node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'go', wait: true, timeoutMinutes: 1 }), node('end', 'logic.end')],
  [edge('t', 'next', 'ag'), edge('ag', 'next', 'end')], over
)

test('waits for the agent, resumes on its status', async () => {
  const s = setup([agentFlow()])
  const r = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([r.status, r.wait, r.steps[1].status, r.steps[1].sessionId], ['waiting', { kind: 'session', sessionId: 's1', timeoutAt: 1_000 + 60_000 }, 'waiting', 's1'])
  // Waiting on its own agent is still running, as lists show it (waiting is for a decision or the main checkout)
  assert.deepEqual(s.project().workflowRuns.map((x) => [x.id, x.status, x.nodeId]), [[r.id, 'running', 'ag']])
  s.engine.onSessionStatus('p1', 's1', 'attention')
  assert.equal(s.runs.get('p1', r.id).status, 'waiting', 'attention is not settled')
  const done = s.engine.settled('p1', r.id)
  s.engine.onSessionStatus('p1', 's1', 'done')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs], ['succeeded', { sessionId: 's1', status: 'done' }])
  assert.equal(s.timers[0].cleared, true)
  await done
})

test('an agent that never settles times out', async () => {
  const s = setup([agentFlow()])
  const r = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  await s.tick(60_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.error], ['failed', 'ag: the agent did not finish within 1 minutes'])
})

test('recover: re-arms waits, retries pure steps, fails interrupted side effects', async () => {
  const s = setup([agentFlow(), { ...straight, id: 'w2' }])
  const waiting = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  s.engine.stop()
  // A pure step (if) and a side-effect step (ag) left running by a crash
  const pure = { ...waiting, id: 'crash1', workflowId: 'w2', snapshot: s.runs.get('p1', waiting.id).snapshot, status: 'running', steps: [{ nodeId: 't', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1 }] }
  pure.snapshot = { inputs: straight.inputs, nodes: straight.nodes, edges: straight.edges }
  pure.inputs = { go: true }
  s.runs.save(pure)
  s.runs.save({ ...waiting, id: 'crash2', status: 'running', wait: undefined, steps: [waiting.steps[0], { nodeId: 'ag', kind: 'action.startAgent', status: 'running', startedAt: 1 }] })
  const fresh = new WorkflowEngine({ projects: s.projects, runs: s.runs, env: { now: () => 2_000, call: async () => null, startSession: () => 's2', sessionStatus: () => live('done'), shell: async () => ({}) }, timers: { set: () => ({}), clear() {} } })
  fresh.recover()
  assert.equal((await fresh.settled('p1', waiting.id)).status, 'succeeded', 'its session settled while the server was down')
  assert.equal((await fresh.settled('p1', 'crash1')).status, 'succeeded')
  const c2 = await fresh.settled('p1', 'crash2')
  assert.deepEqual([c2.status, c2.steps[1].status, c2.error], ['failed', 'interrupted', 'ag: the server stopped during this step'])
})

test('cancel; skip and queue concurrency', async () => {
  const s = setup([agentFlow(), agentFlow({ id: 'w2', settings: { concurrency: 'queue' } })])
  const a = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.throws(() => s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }), (err) => err.code === 'CONFLICT')
  const cancelled = s.engine.cancel('p1', a.id)
  assert.deepEqual([cancelled.status, cancelled.steps.at(-1).status], ['cancelled', 'cancelled'])
  assert.throws(() => s.engine.cancel('p1', a.id), /already cancelled/)
  const q1 = await s.engine.settled('p1', s.engine.start('p1', 'w2', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  const q2 = s.engine.start('p1', 'w2', { subject: SUBJECT, inputs: {}, by: 'user' })
  assert.equal(q2.status, 'queued')
  s.engine.cancel('p1', q1.id)
  assert.equal((await s.engine.settled('p1', q2.id)).status, 'waiting', 'the queued run started when the first ended')
})

test('step limit', async () => {
  const loop = workflow(
    [node('t', 'trigger.manual'), node('w', 'logic.wait', { minutes: 1 }), node('if', 'logic.if', { condition: 'true == true' }), node('end', 'logic.end')],
    [edge('t', 'next', 'w'), edge('w', 'next', 'if'), edge('if', 'true', 'w'), edge('if', 'false', 'end')]
  )
  const s = setup([loop], { handlers: { 'logic.wait': { run: async () => ({ port: 'next' }) } } })
  const r = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([r.status, r.error, r.steps.length], ['failed', 'step limit reached (200)', 200])
})

const promptFlow = () => workflow(
  [node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'go', wait: true, timeoutMinutes: 1 }), node('sp', 'action.sendPrompt', { from: 'ag', prompt: 'more', wait: true, timeoutMinutes: 5 }), node('end', 'logic.end')],
  [edge('t', 'next', 'ag'), edge('ag', 'next', 'sp'), edge('sp', 'next', 'end')]
)

/** A run waiting at Send prompt on a session that was already done before the prompt */
async function atSendPrompt() {
  let status = 'working'
  const s = setup([promptFlow()], { sessionStatus: () => status })
  const r = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  status = 'done'
  s.engine.onSessionStatus('p1', 's1', 'done')
  const atSp = await s.engine.settled('p1', r.id)
  return { s, id: r.id, atSp, setStatus: (v) => { status = v } }
}

test('Send prompt: a session already done does not resume the wait until it has been busy', async () => {
  const { s, id, atSp, setStatus } = await atSendPrompt()
  assert.deepEqual([atSp.status, atSp.steps.at(-1).nodeId, atSp.wait.needsBusy, atSp.wait.busySeen], ['waiting', 'sp', true, undefined], 'arm saw done but no busy yet')
  s.engine.onSessionStatus('p1', 's1', 'done')
  assert.equal(s.runs.get('p1', id).status, 'waiting', 'done before any busy is the old turn')
  setStatus('working')
  s.engine.onSessionStatus('p1', 's1', 'working')
  assert.deepEqual([s.runs.get('p1', id).status, s.runs.get('p1', id).wait.busySeen], ['waiting', true], 'busy is remembered')
  setStatus('done')
  s.engine.onSessionStatus('p1', 's1', 'done')
  const ended = await s.engine.settled('p1', id)
  assert.deepEqual([ended.status, ended.steps.at(-1).nodeId, ended.steps[2].outputs], ['succeeded', 'end', { status: 'done' }])
})

test('Send prompt: recovery resumes a settled session only once it has been busy; a gone session always', async () => {
  const fresh = (s, sessionStatus) => new WorkflowEngine({
    projects: s.projects, runs: s.runs, timers: { set: () => ({}), clear() {} },
    env: { now: () => 2_000, call: async () => null, startSession: () => 's9', sessionStatus: (p, id) => live(sessionStatus(p, id)), shell: async () => ({}) }
  })
  {
    const { s, id } = await atSendPrompt()
    s.engine.stop()
    const e = fresh(s, () => 'done')
    e.recover()
    assert.equal((await e.settled('p1', id)).status, 'waiting', 'no busy seen before the restart')
    e.onSessionStatus('p1', 's1', 'attention')
    e.onSessionStatus('p1', 's1', 'done')
    assert.equal((await e.settled('p1', id)).status, 'succeeded')
  }
  {
    const { s, id } = await atSendPrompt()
    s.engine.onSessionStatus('p1', 's1', 'working')
    s.engine.stop()
    assert.equal(s.runs.get('p1', id).wait.busySeen, true)
    const e = fresh(s, () => 'done')
    e.recover()
    assert.equal((await e.settled('p1', id)).status, 'succeeded', 'busy, then done while the server was down')
  }
  {
    const { s, id } = await atSendPrompt()
    s.engine.stop()
    const e = fresh(s, () => undefined)
    e.recover()
    const r = await e.settled('p1', id)
    assert.deepEqual([r.status, r.steps[2].outputs], ['succeeded', { status: 'exited' }], 'the session is gone')
  }
})

test('a session gone when its wait begins resumes at once', async () => {
  const s = setup([agentFlow()], { sessionStatus: () => undefined })
  const r = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([r.status, r.steps[1].outputs], ['succeeded', { sessionId: 's1', status: 'exited' }])
})

test('cancel while a step runs: the step result does not revive the run', async () => {
  let release
  const slow = { 'action.shell': { run: () => new Promise((resolve) => { release = () => resolve({ port: 'next', outputs: { exitCode: 0 } }) }) } }
  const s = setup([failing(undefined)], { handlers: slow })
  const r = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' })
  await new Promise((resolve) => setImmediate(resolve))
  const settled = s.engine.settled('p1', r.id)
  s.engine.cancel('p1', r.id)
  assert.equal((await settled).status, 'cancelled')
  release()
  await new Promise((resolve) => setImmediate(resolve))
  const after = s.runs.get('p1', r.id)
  assert.deepEqual([after.status, after.steps.at(-1).nodeId, after.steps.at(-1).status], ['cancelled', 'sh', 'cancelled'])
})

test('Send prompt: a session already busy when the wait begins resumes on its next settle', async () => {
  let status = 'working'
  const s = setup([promptFlow()], { sessionStatus: () => status })
  const r = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  s.engine.onSessionStatus('p1', 's1', 'done')
  const atSp = await s.engine.settled('p1', r.id)
  assert.deepEqual([atSp.status, atSp.steps.at(-1).nodeId, atSp.wait.busySeen], ['waiting', 'sp', true], 'its working event came before the wait')
  s.engine.onSessionStatus('p1', 's1', 'done')
  assert.equal((await s.engine.settled('p1', r.id)).status, 'succeeded')
})

const createCall = async (_p, method) => (method === 'worktree.create' ? { worktreeId: 'wt2' } : null)
const createFlow = (nodes, edges, concurrency) => workflow(
  [node('t', 'trigger.manual', { allowNoWorktree: true }), node('w', 'logic.wait', { minutes: 1 }), node('cw', 'action.createWorktree', { repositoryId: 'r1', branch: 'b' }), node('end', 'logic.end'), ...nodes],
  edges, { settings: { concurrency } }
)

test('concurrency is keyed on the subject at start: a run that creates a worktree still releases its queue', async () => {
  const s = setup([createFlow([], [edge('t', 'next', 'w'), edge('w', 'next', 'cw'), edge('cw', 'next', 'end')], 'queue')], { call: createCall })
  const a = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: null, inputs: {}, by: 'user' }).id)
  const b = s.engine.start('p1', 'w1', { subject: null, inputs: {}, by: 'user' })
  assert.deepEqual([a.status, a.concurrencyKey, b.status, b.concurrencyKey], ['waiting', null, 'queued', null])
  await s.tick(60_000)
  const ended = await s.engine.settled('p1', a.id)
  assert.deepEqual([ended.status, ended.subject?.worktreeId, ended.concurrencyKey], ['succeeded', 'wt2', null])
  assert.equal((await s.engine.settled('p1', b.id)).status, 'waiting', 'the queued run started')
})

test('concurrency: a run that moved to a new worktree still blocks its start key', async () => {
  const s = setup([createFlow([], [edge('t', 'next', 'cw'), edge('cw', 'next', 'w'), edge('w', 'next', 'end')], 'skip')], { call: createCall })
  const a = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: null, inputs: {}, by: 'user' }).id)
  assert.deepEqual([a.status, a.subject?.worktreeId], ['waiting', 'wt2'])
  assert.throws(() => s.engine.start('p1', 'w1', { subject: null, inputs: {}, by: 'user' }), (err) => err.code === 'CONFLICT')
})

test('stop: a step finishing after stop arms no timer; start is refused; settled does not hang', async () => {
  let release
  const slow = { 'logic.wait': { run: () => new Promise((resolve) => { release = () => resolve({ wait: { kind: 'time', at: 61_000 } }) }) } }
  const s = setup([agentFlow(), workflow([node('t', 'trigger.manual'), node('w', 'logic.wait', { minutes: 1 }), node('end', 'logic.end')], [edge('t', 'next', 'w'), edge('w', 'next', 'end')], { id: 'w2' })], { handlers: slow })
  const r = s.engine.start('p1', 'w2', { subject: SUBJECT, inputs: {}, by: 'user' })
  await new Promise((resolve) => setImmediate(resolve))
  s.engine.stop()
  release()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(s.timers.length, 0, 'no timer armed after stop')
  assert.equal(s.runs.get('p1', r.id).status, 'waiting', 'recover arms it on the next start')
  assert.throws(() => s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }), (err) => err.code === 'TOOL_ERROR' && err.message === 'the workflow engine is stopped')
})

test('settled resolves at once for a running run no loop is moving (before recover)', async () => {
  const s = setup([straight])
  const done = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: { go: true }, by: 'user' }).id)
  s.runs.save({ ...done, id: 'orphan', status: 'running', endedAt: undefined, steps: done.steps.slice(0, 1) })
  const fresh = new WorkflowEngine({ projects: s.projects, runs: s.runs, env: { now: () => 2_000 }, timers: { set: () => ({}), clear() {} } })
  assert.equal((await fresh.settled('p1', 'orphan')).status, 'running')
})

test('a timer for a run gone from the store disarms', async () => {
  const s = setup([agentFlow()])
  await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(s.engine.armed.size, 1)
  s.runs.removeWorkflow('p1', 'w1')
  await s.tick(60_000)
  assert.equal(s.engine.armed.size, 0)
})

test('lastRun: an older run with the same start time does not take it back', async () => {
  const s = setup([agentFlow({ settings: { concurrency: 'parallel' } })])
  const a = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  const b = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(a.startedAt, b.startedAt)
  assert.equal(s.project().workflows[0].lastRun.id, b.id)
  s.engine.cancel('p1', a.id)
  assert.equal(s.project().workflows[0].lastRun.id, b.id)
})

test('recover: a running run on a waiting step, or a waiting run with no wait, fails as interrupted', async () => {
  const s = setup([agentFlow({ settings: { concurrency: 'parallel' } })])
  const w = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  s.engine.stop()
  s.runs.save({ ...w, id: 'odd1', status: 'running', wait: undefined })
  s.runs.save({ ...w, id: 'odd2', status: 'waiting', wait: undefined })
  const fresh = new WorkflowEngine({ projects: s.projects, runs: s.runs, env: { now: () => 2_000, sessionStatus: () => live('working') }, timers: { set: () => ({}), clear() {} } })
  fresh.recover()
  for (const id of ['odd1', 'odd2']) {
    const r = await fresh.settled('p1', id)
    assert.deepEqual([r.status, r.steps[1].status, r.error], ['failed', 'interrupted', 'ag: the server stopped during this step'], id)
  }
})

test('a run that ends is in the project history', async () => {
  const dir = tempDir()
  const history = new HistoryStore(dir)
  const s = setup([straight])
  const engine = new WorkflowEngine({ projects: s.projects, runs: s.runs, history, env: { now: () => 5, call: async () => null, startSession: () => 's', sessionStatus: () => live('done'), shell: async () => ({}) } })
  const r = await engine.settled('p1', engine.start('p1', 'w1', { subject: SUBJECT, inputs: { go: false }, by: 'user' }).id)
  const [e] = history.feed('p1', { types: ['workflow'] }).events
  assert.deepEqual([e.kind, e.subject, e.to.text, e.actor], ['workflow.run', { type: 'workflow', id: 'w1', name: 'Ship' }, 'failed', { kind: 'user' }])
  assert.equal(describeEvent(e), 'Workflow run failed')
  assert.equal(historyLevel(e), 1)
  assert.ok(HISTORY_FEED_TYPES.includes('workflow'))
  assert.equal(e.id, `workflow-run:${r.id}`)
})

test('recover leaves runs this engine is moving or has armed alone', async () => {
  let release
  const slow = { 'action.shell': { run: () => new Promise((resolve) => { release = () => resolve({ port: 'next', outputs: { exitCode: 0 } }) }) } }
  const s = setup([failing(undefined), { ...agentFlow(), id: 'w2' }], { handlers: slow })
  const waiting = await s.engine.settled('p1', s.engine.start('p1', 'w2', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(waiting.status, 'waiting')
  const r = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(s.runs.get('p1', r.id).steps.at(-1).status, 'running', 'mid-step')
  const timersBefore = s.timers.length
  s.engine.recover()
  assert.equal(s.runs.get('p1', r.id).status, 'running', 'not interrupted')
  assert.equal(s.timers.length, timersBefore, 'the armed wait is not re-armed')
  release()
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps.at(-1).nodeId], ['succeeded', 'ok'])
  assert.equal(s.runs.get('p1', waiting.id).status, 'waiting')
})

test('a wait on a session that exited resumes even before it was busy (Send prompt)', async () => {
  {
    const { s, id } = await atSendPrompt()
    s.engine.onSessionStatus('p1', 's1', 'exited')
    const r = await s.engine.settled('p1', id)
    assert.deepEqual([r.status, r.steps[2].outputs], ['succeeded', { status: 'exited' }], 'stopped while the server is up')
  }
  {
    const { s, id } = await atSendPrompt()
    s.engine.stop()
    const e = new WorkflowEngine({ projects: s.projects, runs: s.runs, timers: { set: () => ({}), clear() {} }, env: { now: () => 2_000, sessionStatus: () => ({ status: 'idle', running: false }) } })
    e.recover()
    const r = await e.settled('p1', id)
    assert.deepEqual([r.status, r.steps[2].outputs], ['succeeded', { status: 'exited' }], 'not running after a restart')
  }
})

test('recover rebuilds workflowRuns and lastRun from the store', async () => {
  const s = setup([agentFlow({ settings: { concurrency: 'parallel' } }), { ...straight, id: 'w2' }])
  const a = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  s.engine.stop()
  const phantom = { id: 'ghost', workflowId: 'w1', status: 'running', subject: null, startedAt: 9_999, updatedAt: 9_999 }
  s.projects.apply('p1', (d) => {
    d.workflowRuns = [...d.workflowRuns, phantom]
    d.workflows[0].lastRun = phantom
    d.workflows[1].lastRun = { ...phantom, id: 'ghost2', workflowId: 'w2' }
  })
  const fresh = new WorkflowEngine({ projects: s.projects, runs: s.runs, timers: { set: () => ({}), clear() {} }, env: { now: () => 2_000, sessionStatus: () => live('working') } })
  fresh.recover()
  const p = s.projects.require('p1')
  assert.deepEqual(p.workflowRuns.map((x) => [x.id, x.status]), [[a.id, 'running']], 'waiting on its agent shows as running')
  assert.equal(p.workflows[0].lastRun.id, a.id)
  assert.equal(p.workflows[1].lastRun, undefined, 'no run of it in the store')
  s.runs.removeWorkflow('p1', 'w1')
  fresh.recover()
  assert.equal(s.projects.require('p1').workflowRuns, undefined)
  assert.equal(s.projects.require('p1').workflows[0].lastRun, undefined)
})

test('start refuses a subject worktree with no branch', () => {
  const s = setup([straight])
  s.projects.apply('p1', (d) => { delete d.repositories[0].worktrees[0].branch })
  assert.throws(() => s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: { go: true }, by: 'user' }), (err) => err.code === 'BAD_REQUEST' && err.message === 'the worktree has no branch checked out')
})

test('recovery: a session no agent runs resumes as exited; a complete one keeps complete unless the wait needs it busy', async () => {
  const fresh = (s, state) => new WorkflowEngine({ projects: s.projects, runs: s.runs, timers: { set: () => ({}), clear() {} }, env: { now: () => 2_000, sessionStatus: () => state } })
  for (const [state, want] of [[{ status: 'idle', running: false }, 'exited'], [{ status: 'complete', running: false }, 'complete'], [{ status: 'complete', running: true }, 'complete']]) {
    const s = setup([agentFlow()])
    const r = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
    s.engine.stop()
    const e = fresh(s, state)
    e.recover()
    const ended = await e.settled('p1', r.id)
    assert.deepEqual([ended.status, ended.steps[1].outputs?.status], ['succeeded', want], JSON.stringify(state))
  }
  {
    const { s, id } = await atSendPrompt()
    s.engine.stop()
    const e = fresh(s, { status: 'complete', running: false })
    e.recover()
    const r = await e.settled('p1', id)
    assert.deepEqual([r.status, r.steps[2].outputs], ['succeeded', { status: 'exited' }], 'complete, stopped, never busy with the prompt')
  }
  {
    const { s, id } = await atSendPrompt()
    s.engine.stop()
    const e = fresh(s, { status: 'complete', running: true })
    e.recover()
    assert.equal((await e.settled('p1', id)).status, 'waiting', 'a running complete session may still take the prompt')
  }
})

test('a step\'s decision is kept on its record, on success and on failure (W2a)', async () => {
  const decision = { provider: 'jev', lowConfidence: false, state: { a: 1 }, probabilities: { yes: 0.9, no: 0.1 } }
  const { StepError } = await import('../server/src/workflows/nodes.ts')
  const nodes = [node('t', 'trigger.manual'), node('d', 'decide.ask', { mode: 'yesno', question: 'Q', options: [], state: [], threshold: 0.6, provider: 'auto' }), node('ok', 'logic.end'), node('no', 'logic.end')]
  const edges = [edge('t', 'next', 'd'), edge('d', 'yes', 'ok'), edge('d', 'no', 'no')]
  const s = setup([workflow(nodes, edges)], { handlers: { 'decide.ask': { run: async () => ({ port: 'yes', outputs: { answer: 'yes', confidence: 0.9, reason: '', provider: 'jev' }, decision }) } } })
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'd').decision, decision)
  const f = setup([workflow(nodes, edges)], { handlers: { 'decide.ask': { run: async () => { throw new StepError('Jev: down', undefined, decision) } } } })
  const failed = await f.engine.settled('p1', f.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.steps.find((x) => x.nodeId === 'd').decision, decision)
})

// ——— Request decision (W2b) ———

const requestFlow = (config = {}, over = {}) => {
  const timed = config.timeoutMinutes !== undefined
  return workflow(
    [
      node('t', 'trigger.manual'),
      node('ask', 'decide.request', { question: 'Ship {{ worktree.branch }}?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold' }], ...config }),
      node('ok', 'logic.end'),
      node('no', 'logic.end', { outcome: 'failed' }),
      ...(timed ? [node('late', 'logic.end', { outcome: 'failed' })] : [])
    ],
    [edge('t', 'next', 'ask'), edge('ask', 'ship', 'ok'), edge('ask', 'hold', 'no'), ...(timed ? [edge('ask', 'timeout', 'late')] : [])],
    over
  )
}
const startOn = (s, workflowId = 'w1') => s.engine.settled('p1', s.engine.start('p1', workflowId, { subject: SUBJECT, inputs: {}, by: 'user' }).id)

test('Request decision: waits with no timer, lists itself in pendingDecisions, goes the way of the answer', async () => {
  const s = setup([requestFlow()])
  const r = await startOn(s)
  assert.deepEqual([r.status, r.wait], ['waiting', { kind: 'decision', question: 'Ship x?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold' }] }])
  assert.equal(s.timers.length, 0, 'no timeout: no timer')
  assert.deepEqual(s.project().pendingDecisions, [
    { runId: r.id, workflowId: 'w1', workflowName: 'Ship', nodeId: 'ask', step: 1, question: 'Ship x?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold' }], worktreeId: 'wt1', since: 1_000 }
  ])
  s.engine.answer('p1', r.id, 'ask', 1, 'ship', 'desktop')
  const ended = await s.engine.settled('p1', r.id)
  assert.equal(ended.status, 'succeeded')
  assert.deepEqual([ended.steps[1].status, ended.steps[1].port, ended.steps[1].outputs], ['succeeded', 'ship', { answer: 'ship', answeredBy: 'desktop' }])
  assert.equal(s.project().pendingDecisions, undefined, 'none left: no field')
})

test('Request decision: the first answer wins; the wrong step, key, run or an ended run are refused', async () => {
  const s = setup([requestFlow()])
  const r = await startOn(s)
  assert.throws(() => s.engine.answer('p1', 'nope', 'ask', 1, 'ship', 'desktop'), (e) => e.code === 'NOT_FOUND')
  assert.throws(() => s.engine.answer('p2', r.id, 'ask', 1, 'ship', 'desktop'), (e) => e.code === 'NOT_FOUND')
  assert.throws(() => s.engine.answer('p1', r.id, 't', 1, 'ship', 'desktop'), (e) => e.code === 'CONFLICT' && e.message === 'already answered')
  assert.throws(() => s.engine.answer('p1', r.id, 'ask', 0, 'ship', 'desktop'), (e) => e.code === 'CONFLICT' && e.message === 'already answered')
  assert.throws(() => s.engine.answer('p1', r.id, 'ask', 2, 'ship', 'desktop'), (e) => e.code === 'CONFLICT' && e.message === 'already answered')
  assert.throws(() => s.engine.answer('p1', r.id, 'ask', 1, 'maybe', 'desktop'), (e) => e.code === 'BAD_REQUEST' && e.message === "maybe isn't one of the options")
  s.engine.answer('p1', r.id, 'ask', 1, 'hold', 'phone')
  // Same tick, before the run's loop moves on: the run is no longer waiting
  assert.throws(() => s.engine.answer('p1', r.id, 'ask', 1, 'ship', 'desktop'), (e) => e.code === 'CONFLICT' && e.message === 'already answered')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs], ['failed', { answer: 'hold', answeredBy: 'phone' }])
  assert.throws(() => s.engine.answer('p1', r.id, 'ask', 1, 'ship', 'desktop'), (e) => e.code === 'CONFLICT' && e.message === 'the run already failed')
})

test('Request decision: an answer once the engine is stopped is refused', async () => {
  const s = setup([requestFlow()])
  const r = await startOn(s)
  s.engine.stop()
  assert.throws(() => s.engine.answer('p1', r.id, 'ask', 1, 'ship', 'desktop'), (e) => e.code === 'TOOL_ERROR' && e.message === 'the workflow engine is stopped')
  assert.equal(s.runs.get('p1', r.id).status, 'waiting')
})

test('Request decision: a run waiting on something else refuses an answer', async () => {
  const s = setup([agentFlow()])
  const r = await startOn(s)
  assert.throws(() => s.engine.answer('p1', r.id, 'ag', 1, 'ship', 'desktop'), (e) => e.code === 'CONFLICT' && e.message === 'already answered')
  s.engine.stop()
})

test('Request decision: in a loop, an answer naming an earlier visit is refused; the new visit takes its own', async () => {
  const loop = workflow(
    [node('t', 'trigger.manual'), node('ask', 'decide.request', { question: 'Again?', options: [{ key: 'again', label: 'Again' }, { key: 'done', label: 'Done' }] }), node('ok', 'logic.end')],
    [edge('t', 'next', 'ask'), edge('ask', 'again', 'ask'), edge('ask', 'done', 'ok')]
  )
  const s = setup([loop])
  const r = await startOn(s)
  s.engine.answer('p1', r.id, 'ask', 1, 'again', 'desktop')
  const second = await s.engine.settled('p1', r.id)
  assert.deepEqual([second.status, second.steps.length, second.steps[2].status], ['waiting', 3, 'waiting'])
  assert.deepEqual(s.project().pendingDecisions.map((d) => [d.nodeId, d.step]), [['ask', 2]])
  // A late click meant for the first visit
  assert.throws(() => s.engine.answer('p1', r.id, 'ask', 1, 'done', 'phone'), (e) => e.code === 'CONFLICT' && e.message === 'already answered')
  assert.equal(s.runs.get('p1', r.id).status, 'waiting')
  s.engine.answer('p1', r.id, 'ask', 2, 'done', 'desktop')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps.map((x) => x.port)], ['succeeded', ['next', 'again', 'done', '']])
})

test('Request decision: the timeout leaves by timeout', async () => {
  const s = setup([requestFlow({ timeoutMinutes: 5 })])
  const r = await startOn(s)
  assert.equal(r.wait.timeoutAt, 1_000 + 5 * 60_000)
  await s.tick(5 * 60_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].port, ended.steps[1].outputs, ended.error], ['failed', 'timeout', { answer: 'timeout', answeredBy: '' }, 'late: ended as failed'])
  assert.equal(s.project().pendingDecisions, undefined)
})

test('Request decision: an answer before the timeout clears its timer', async () => {
  const s = setup([requestFlow({ timeoutMinutes: 5 })])
  const r = await startOn(s)
  s.engine.answer('p1', r.id, 'ask', 1, 'ship', 'web')
  await s.engine.settled('p1', r.id)
  assert.equal(s.timers[0].cleared, true)
})

test('Request decision: cancelling clears it from pendingDecisions', async () => {
  const changes = []
  const s = setup([requestFlow()], { onDecisionsChange: () => changes.push(s.project().pendingDecisions?.length ?? 0) })
  const r = await startOn(s)
  s.engine.cancel('p1', r.id)
  assert.equal(s.project().pendingDecisions, undefined)
  assert.deepEqual(changes, [1, 0])
  assert.throws(() => s.engine.answer('p1', r.id, 'ask', 1, 'ship', 'desktop'), (e) => e.code === 'CONFLICT' && e.message === 'the run already cancelled')
})

test('pendingDecisions: oldest first, one per waiting run; onDecisionsChange only when they change', async () => {
  let changes = 0
  const s = setup([requestFlow(), requestFlow({}, { id: 'w2', name: 'Hold' }), { ...straight, id: 'w3' }], { onDecisionsChange: () => changes++ })
  const first = await startOn(s, 'w1')
  await s.tick(10)
  const second = await startOn(s, 'w2')
  assert.deepEqual(s.project().pendingDecisions.map((d) => [d.runId, d.workflowName, d.since]), [[first.id, 'Ship', 1_000], [second.id, 'Hold', 1_010]])
  assert.equal(changes, 2)
  await s.engine.settled('p1', s.engine.start('p1', 'w3', { subject: SUBJECT, inputs: { go: true }, by: 'user' }).id)
  assert.equal(changes, 2, 'a run without a decision changes nothing')
  s.engine.answer('p1', first.id, 'ask', 1, 'ship', 'desktop')
  await s.engine.settled('p1', first.id)
  assert.deepEqual(s.project().pendingDecisions.map((d) => d.runId), [second.id])
  assert.equal(changes, 3)
})

test('recover: a decision without a timeout waits on (no timer); summaries and pendingDecisions are rebuilt', async () => {
  const s = setup([requestFlow()])
  const r = await startOn(s)
  s.engine.stop()
  s.projects.apply('p1', (d) => { delete d.pendingDecisions })
  const delays = []
  let changes = 0
  const fresh = new WorkflowEngine({ projects: s.projects, runs: s.runs, env: { now: () => 2_000, call: async () => null, startSession: () => 's2', sessionStatus: () => undefined, shell: async () => ({}) }, timers: { set: (fn, ms) => { delays.push(ms); return {} }, clear() {} }, onDecisionsChange: () => changes++ })
  fresh.recover()
  assert.equal((await fresh.settled('p1', r.id)).status, 'waiting')
  assert.deepEqual(delays, [])
  assert.deepEqual(s.project().pendingDecisions.map((d) => d.runId), [r.id])
  assert.equal(changes, 1, 'the rebuild told attention')
  fresh.recover()
  assert.equal(changes, 1, 'a rebuild that changes nothing tells no one')
  fresh.answer('p1', r.id, 'ask', 1, 'ship', 'desktop')
  assert.equal((await fresh.settled('p1', r.id)).status, 'succeeded')
  assert.equal(changes, 2)
})

test('recover: a decision timeout is re-armed for the time left, or fires at once when it has passed', async () => {
  const s = setup([requestFlow({ timeoutMinutes: 5 })])
  const r = await startOn(s)
  s.engine.stop()
  const later = (now) => {
    const delays = []
    const engine = new WorkflowEngine({ projects: s.projects, runs: s.runs, env: { now: () => now, call: async () => null, startSession: () => 's2', sessionStatus: () => undefined, shell: async () => ({}) }, timers: { set: (fn, ms) => { delays.push(ms); if (ms <= 0) queueMicrotask(fn); return {} }, clear() {} } })
    engine.recover()
    return { engine, delays }
  }
  const early = later(1_000 + 60_000)
  assert.deepEqual(early.delays, [4 * 60_000])
  early.engine.stop()
  const late = later(1_000 + 10 * 60_000)
  assert.deepEqual(late.delays, [0])
  await new Promise((resolve) => setImmediate(resolve))
  const ended = await late.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].port], ['failed', 'timeout'])
})

test('Request decision: an answer after the timeout fired is refused', async () => {
  const s = setup([requestFlow({ timeoutMinutes: 5 })])
  const r = await startOn(s)
  await s.tick(5 * 60_000)
  await s.engine.settled('p1', r.id)
  assert.throws(() => s.engine.answer('p1', r.id, 'ask', 1, 'ship', 'desktop'), (e) => e.code === 'CONFLICT' && e.message === 'the run already failed')
})

test('pendingDecisions: a stored run whose last step is not waiting is not listed (answer() refuses it too)', async () => {
  const s = setup([requestFlow()])
  const r = await startOn(s)
  s.engine.stop()
  const stored = s.runs.get('p1', r.id)
  assert.deepEqual(pendingDecisionsOf([stored]).map((d) => d.step), [1])
  const corrupt = structuredClone(stored)
  corrupt.steps[1].status = 'succeeded'
  assert.deepEqual(pendingDecisionsOf([corrupt]), [])
  s.runs.save(corrupt)
  const fresh = new WorkflowEngine({ projects: s.projects, runs: s.runs, env: { now: () => 2_000, call: async () => null, startSession: () => 's2', sessionStatus: () => undefined, shell: async () => ({}) }, timers: { set: () => ({}), clear() {} } })
  fresh.recover()
  assert.equal(s.project().pendingDecisions, undefined)
  assert.throws(() => fresh.answer('p1', r.id, 'ask', 1, 'ship', 'desktop'), (e) => e.code === 'CONFLICT' && e.message === 'already answered')
})

const eventFlow = (trigger, over = {}) => workflow([trigger, node('end', 'logic.end')], [edge('t', 'next', 'end')], over)
const SCHEDULE = { cron: '0 9 * * *', timeZone: 'UTC' }
const TASK = { id: 'k1', title: 'Fix it', description: '', branch: 'x' }

test('start (W3a): the trigger fields become run.trigger with by; a test event shows on the summary', async () => {
  const s = setup([eventFlow(node('t', 'trigger.pr', { events: ['checksFailed'] }))])
  const r = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user', trigger: { kind: 'pr', test: true, event: 'checksFailed', checks: ['build'], comments: 0 } })
  const run = await s.engine.settled('p1', r.id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(run.trigger, { kind: 'pr', by: 'user', test: true, event: 'checksFailed', checks: ['build'], comments: 0 })
  assert.deepEqual([s.project().workflows[0].lastRun.by, s.project().workflows[0].lastRun.test], ['user', true])
  const e = setup([eventFlow(node('t', 'trigger.schedule', SCHEDULE))])
  const ev = await e.engine.settled('p1', e.engine.start('p1', 'w1', { subject: null, inputs: {}, by: 'schedule', trigger: { kind: 'schedule', test: false, slot: 7 } }).id)
  assert.deepEqual(ev.trigger, { kind: 'schedule', by: 'schedule', test: false, slot: 7 })
  assert.equal('test' in e.project().workflows[0].lastRun, false)
  const m = setup([straight])
  const mr = await m.engine.settled('p1', m.engine.start('p1', 'w1', { subject: SUBJECT, inputs: { go: true }, by: 'mcp' }).id)
  assert.deepEqual(mr.trigger, { kind: 'manual', by: 'mcp', test: false })
})

test("start (W3a) refuses a trigger that is not the workflow's, and no subject where the trigger needs one", () => {
  const code = (fn) => { try { fn(); return 'ok' } catch (err) { return `${err.code}: ${err.message}` } }
  const s = setup([
    eventFlow(node('t', 'trigger.schedule', SCHEDULE)),
    { ...straight, id: 'w2' },
    eventFlow(node('t', 'trigger.task'), { id: 'w3' }),
    eventFlow(node('t', 'trigger.schedule', { ...SCHEDULE, worktree: { repoId: 'r1', branch: 'x' } }), { id: 'w4' })
  ])
  assert.equal(code(() => s.engine.start('p1', 'w1', { subject: null, inputs: {}, by: 'user' })), "BAD_REQUEST: this workflow's trigger needs a test event")
  assert.equal(code(() => s.engine.start('p1', 'w2', { subject: SUBJECT, inputs: { go: true }, by: 'schedule', trigger: { kind: 'schedule', test: false, slot: 1 } })), 'BAD_REQUEST: this workflow\'s trigger is "Run by hand"')
  assert.equal(code(() => s.engine.start('p1', 'w3', { subject: null, inputs: {}, by: 'task', trigger: { kind: 'task', test: false, task: TASK } })), 'BAD_REQUEST: choose a worktree')
  assert.equal(code(() => s.engine.start('p1', 'w4', { subject: null, inputs: {}, by: 'schedule', trigger: { kind: 'schedule', test: false, slot: 1 } })), 'BAD_REQUEST: choose a worktree')
  assert.equal(code(() => s.engine.start('p1', 'w1', { subject: null, inputs: {}, by: 'schedule', trigger: { kind: 'schedule', test: false, slot: 1 } })), 'ok')
})

test('noteTriggerProblem keeps the latest on the workflow (300 characters at most) without a new version; clearTriggerProblem removes it', () => {
  const logged = []
  const s = setup([straight])
  s.engine.noteTriggerProblem('p1', 'w1', 'first')
  s.engine.noteTriggerProblem('p1', 'w1', 'x'.repeat(400))
  const w = s.project().workflows[0]
  assert.deepEqual([w.lastTriggerProblem.at, w.lastTriggerProblem.text.length, w.version], [1_000, 300, 1])
  s.engine.clearTriggerProblem('p1', 'w1')
  assert.equal('lastTriggerProblem' in s.project().workflows[0], false)
  s.engine.noteTriggerProblem('p1', 'nope', 'x')
  assert.equal(s.project().workflows.some((x) => 'lastTriggerProblem' in x), false, 'an unknown workflow: nothing')
  const quiet = new WorkflowEngine({ projects: s.projects, runs: s.runs, env: { now: () => 1 }, log: (m) => logged.push(m), timers: { set: () => ({}), clear() {} } })
  quiet.noteTriggerProblem('gone', 'w1', 'x')
  assert.match(logged[0], /could not record/, 'an unknown project is logged, not thrown')
})

// ---- W3b: the writes ----

const writesFlow = () => workflow(
  [node('t', 'trigger.manual'), node('status1', 'action.setTicketStatus', { status: 'In Review' }), node('comment1', 'action.commentOnPr', { body: 'Moved to {{ steps.status1.status }}' }), node('end', 'logic.end')],
  [edge('t', 'next', 'status1'), edge('status1', 'next', 'comment1'), edge('comment1', 'next', 'end')]
)
const linkBranch = (s) => s.projects.apply('p1', (d) => { d.repositories[0].branchData = { x: { ticket: 'TOW-1', pr: 'https://github.com/o/r/pull/3' } } })

test('W3b: Set ticket status, then Comment on PR reading its status; each change is a history line', async () => {
  const seen = []
  const env = {
    tickets: { statuses: async () => ({ unsupported: '' }), setStatus: async (_p, ticketId, status) => { seen.push(['setStatus', ticketId, status]); return { previous: 'Todo', status, changed: true } } },
    prs: { comment: async (_p, url, body) => { seen.push(['comment', url, body]); return {} } },
    recordWorktree: (_p, entry) => seen.push(['history', entry.kind])
  }
  const s = setup([writesFlow()], { env })
  linkBranch(s)
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(seen, [['setStatus', 'TOW-1', 'In Review'], ['history', 'ticket.status'], ['comment', 'https://github.com/o/r/pull/3', 'Moved to In Review'], ['history', 'pr.comment']])
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'status1').outputs, { status: 'In Review', previous: 'Todo', changed: true })
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'comment1').inputs, { pr: 'https://github.com/o/r/pull/3', bodyLength: 18 })
  assert.equal(JSON.stringify(s.runs.get('p1', run.id)).includes('Moved to In Review'), false, 'the stored run keeps the comment\'s length, not its text')
})

test('W3b: a failed write fails the run once (no retry); On error decides', async () => {
  let tries = 0
  const env = {
    tickets: { statuses: async () => ({ unsupported: '' }), setStatus: async () => { tries++; throw new Error('ENG has no status named In Review') } },
    prs: { comment: async () => ({}) },
    recordWorktree: () => {}
  }
  const s = setup([writesFlow()], { env })
  linkBranch(s)
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([run.status, run.error, tries], ['failed', 'status1: ENG has no status named In Review', 1])
})

test('W3b: a write step running when the server stopped is interrupted on recovery, never repeated', async () => {
  let comments = 0
  const env = {
    tickets: { statuses: async () => ({ unsupported: '' }), setStatus: () => new Promise(() => {}) },
    prs: { comment: async () => { comments++; return {} } },
    recordWorktree: () => {}
  }
  const s = setup([writesFlow()], { env })
  linkBranch(s)
  const started = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(s.runs.get('p1', started.id).steps.at(-1).status, 'running')
  s.engine.stop()
  const fresh = new WorkflowEngine({ projects: s.projects, runs: s.runs, env: { now: () => 2_000, call: async () => null, startSession: () => 's2', sessionStatus: () => undefined, shell: async () => ({}), ...env }, timers: { set: () => ({}), clear() {} } })
  fresh.recover()
  const run = await fresh.settled('p1', started.id)
  assert.deepEqual([run.status, run.steps.at(-1).nodeId, run.steps.at(-1).status, run.error], ['failed', 'status1', 'interrupted', 'status1: the server stopped during this step'])
  assert.equal(comments, 0)
})

// ---- W5: reading the ticket and PR before a step ----

const TICKET = { title: 'Fix login', description: '', status: 'In Review', statusKind: 'started', assignee: 'Sam', assignedToMe: true, labels: ['bug'], priority: 'high' }
const PR = { number: 3, state: 'open', mergeable: 'mergeable', checks: 'passing', failedChecks: [], review: 'approved' }
const dataFlow = ({ route = false } = {}) => workflow(
  [node('t', 'trigger.manual'), node('if1', 'logic.if', { condition: 'pr.checks == "passing" && ticket.assignedToMe' }, route ? { onError: 'route' } : {}), node('if2', 'logic.if', { condition: 'ticket.priority == "high"' }), node('plain', 'logic.if', { condition: 'ticket.id == "TOW-1"' }), node('ok', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })],
  [edge('t', 'next', 'if1'), edge('if1', 'true', 'if2'), edge('if1', 'false', 'no'), edge('if2', 'true', 'plain'), edge('if2', 'false', 'no'), edge('plain', 'true', 'ok'), edge('plain', 'false', 'no'), ...(route ? [edge('if1', 'error', 'ok')] : [])]
)
const readsEnv = (log, { ticket = async () => TICKET, pr = async () => PR } = {}) => ({
  reads: { ticket: async (_p, id, s) => { log.push(['ticket', id]); return ticket(id, s) }, pr: async (_p, url, s) => { log.push(['pr', url]); return pr(url, s) } }
})

test('W5: a step reads its ticket and PR just before it runs, once within 30 s; steps that need neither read nothing', async () => {
  const log = []
  const s = setup([dataFlow()], { env: readsEnv(log) })
  linkBranch(s)
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(log, [['ticket', 'TOW-1'], ['pr', 'https://github.com/o/r/pull/3']], 'if2 used the cached ticket; plain read nothing')
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'if1').reads, { ticket: 1_000, pr: 1_000 })
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'if2').reads, { ticket: 1_000 })
  assert.equal(run.steps.find((x) => x.nodeId === 'plain').reads, undefined)
})

test('W5: after 30 s the next step reads again, and records the new time', async () => {
  const log = []
  const flow = workflow(
    [node('t', 'trigger.manual'), node('a', 'logic.if', { condition: 'ticket.status == "In Review"' }), node('w', 'logic.wait', { minutes: 1 }), node('b', 'logic.if', { condition: 'ticket.status == "In Review"' }), node('ok', 'logic.end')],
    [edge('t', 'next', 'a'), edge('a', 'true', 'w'), edge('a', 'false', 'ok'), edge('w', 'next', 'b'), edge('b', 'true', 'ok'), edge('b', 'false', 'ok')]
  )
  const s = setup([flow], { env: readsEnv(log) })
  linkBranch(s)
  const id = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  assert.equal((await s.engine.settled('p1', id)).status, 'waiting')
  await s.tick(60_000)
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(log.map((l) => l[0]), ['ticket', 'ticket'])
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'b').reads, { ticket: 61_000 })
})

test('W5: a step whose condition only checks pr != null reads nothing', async () => {
  const log = []
  const flow = workflow(
    [node('t', 'trigger.manual'), node('has', 'logic.if', { condition: 'pr != null' }), node('ok', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })],
    [edge('t', 'next', 'has'), edge('has', 'true', 'ok'), edge('has', 'false', 'no')]
  )
  const s = setup([flow], { env: readsEnv(log) })
  linkBranch(s)
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(log, [])
  assert.equal(run.steps.find((x) => x.nodeId === 'has').reads, undefined)
})

test('W5: no ticket linked: no read, ticket is empty; a failed read fails the step and On error applies', async () => {
  const log = []
  const s = setup([dataFlow()], { env: readsEnv(log) })
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual(log, [])
  assert.equal(run.status, 'failed', 'pr.checks on an empty pr is not "passing": the run ends at no')
  assert.equal(run.steps.at(-1).nodeId, 'no')
  assert.equal(run.steps.find((x) => x.nodeId === 'if1').reads, undefined)

  const failing = setup([dataFlow()], { env: readsEnv([], { ticket: async () => { throw new Error("Couldn't read TOW-1: Linear: Rate limited") } }) })
  linkBranch(failing)
  const r2 = await failing.engine.settled('p1', failing.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([r2.status, r2.error], ['failed', "if1: Couldn't read TOW-1: Linear: Rate limited"])

  const routed = setup([dataFlow({ route: true })], { env: readsEnv([], { pr: async () => { throw new Error("Couldn't read PR #3: timed out") } }) })
  linkBranch(routed)
  const r3 = await routed.engine.settled('p1', routed.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  const if1 = r3.steps.find((x) => x.nodeId === 'if1')
  assert.deepEqual([r3.status, if1.status, if1.port, if1.error, r3.steps.at(-1).nodeId], ['succeeded', 'failed', 'error', "Couldn't read PR #3: timed out", 'ok'])
})

test('W5: an env without reads fails a step that needs one', async () => {
  const s = setup([dataFlow()])
  linkBranch(s)
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([run.status, run.error], ['failed', "if1: this server can't read tickets or pull requests"])
})

/** A read whose first call waits for release() (or its signal's abort, unless ignoreAbort); later calls answer at once */
function pendingRead(value, { ignoreAbort = false } = {}) {
  let started, release
  let calls = 0
  const called = new Promise((r) => { started = r })
  const read = (_id, signal) => ++calls > 1 ? Promise.resolve(value) : new Promise((resolve, reject) => {
    release = () => resolve(value)
    if (!ignoreAbort) signal?.addEventListener('abort', () => reject(new Error('cancelled')))
    started()
  })
  return { read, called, release: () => release() }
}
/** logic.if that records the values it saw and goes true */
const seeingIf = (seen, also = () => {}) => ({ 'logic.if': { run: async (ctx) => { seen.push({ node: ctx.node.id, ticket: ctx.values.ticket, pr: ctx.values.pr }); also(ctx); return { port: 'true' } } } })
const twoReads = () => workflow(
  [node('t', 'trigger.manual'), node('a', 'logic.if', { condition: 'ticket.status == "In Review"' }), node('b', 'logic.if', { condition: 'ticket.status == "In Review"' }), node('ok', 'logic.end')],
  [edge('t', 'next', 'a'), edge('a', 'true', 'b'), edge('a', 'false', 'ok'), edge('b', 'true', 'ok'), edge('b', 'false', 'ok')]
)

test('W5: a cancel during a pending read cancels the run; a read that ignores its signal never lets the step run', async () => {
  for (const ignoreAbort of [false, true]) {
    const seen = []
    const p = pendingRead(TICKET, { ignoreAbort })
    const s = setup([twoReads()], { env: readsEnv([], { ticket: p.read }), handlers: seeingIf(seen) })
    linkBranch(s)
    const id = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
    await p.called
    s.engine.cancel('p1', id)
    if (ignoreAbort) p.release()
    await new Promise((r) => setImmediate(r))
    const run = s.runs.get('p1', id)
    assert.deepEqual([run.status, run.error, run.steps.at(-1).nodeId, run.steps.at(-1).status], ['cancelled', undefined, 'a', 'cancelled'], String(ignoreAbort))
    assert.deepEqual(seen, [], 'the handler never ran')
  }
})

const readTicketFlow = () => workflow(
  [node('t', 'trigger.manual'), node('r1', 'action.readTicket', { ticket: 'ENG-1' }), node('r2', 'action.readTicket', { ticket: 'ENG-1' }), node('if', 'logic.if', { condition: 'steps.r2.pr != null' }), node('ok', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })],
  [edge('t', 'next', 'r1'), edge('r1', 'next', 'r2'), edge('r2', 'next', 'if'), edge('if', 'true', 'ok'), edge('if', 'false', 'no')]
)
const readEnv = (log, ticket) => ({ parseTicket: (_p, t) => t, ...readsEnv(log, { ticket }) })

test('Read ticket: two steps with no subject both read (no 30 s cache); steps.<id>.pr feeds a later If', async () => {
  const log = []
  const s = setup([readTicketFlow()], { env: readEnv(log, async () => ({ ...TICKET, url: 'u', branchName: '', pullRequests: [{ url: 'https://github.com/o/r/pull/3', state: 'open' }], prCount: 1, pr: 'https://github.com/o/r/pull/3' })) })
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(log, [['ticket', 'ENG-1'], ['ticket', 'ENG-1']])
  assert.equal(run.steps.at(-1).nodeId, 'ok')
})

test('Read ticket: a cancel while the read is pending ends the run cancelled, not failed', async () => {
  const p = pendingRead(TICKET)
  const s = setup([readTicketFlow()], { env: readEnv([], p.read) })
  const id = s.engine.start('p1', 'w1', { inputs: {}, by: 'user' }).id
  await p.called
  s.engine.cancel('p1', id)
  await new Promise((r) => setImmediate(r))
  const run = s.runs.get('p1', id)
  assert.deepEqual([run.status, run.error, run.steps.at(-1).nodeId], ['cancelled', undefined, 'r1'])
})

test('W5: the ticket relinked between two steps within 30 s: the second step reads the new ticket', async () => {
  const log = []
  const seen = []
  const relink = (ctx) => { if (ctx.node.id === 'a') ctx.env.relink() }
  const s = setup([twoReads()], { env: { ...readsEnv(log, { ticket: async (id) => ({ ...TICKET, title: `Title of ${id}` }) }), relink: () => s.projects.apply('p1', (d) => { d.repositories[0].branchData.x.ticket = 'TOW-2' }) }, handlers: seeingIf(seen, relink) })
  linkBranch(s)
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(log, [['ticket', 'TOW-1'], ['ticket', 'TOW-2']])
  assert.deepEqual(seen.map((x) => [x.node, x.ticket.id, x.ticket.title]), [['a', 'TOW-1', 'Title of TOW-1'], ['b', 'TOW-2', 'Title of TOW-2']])
})

test('W5: relinked while the read is pending: the step fails, its handler never runs, that read is not recorded', async () => {
  const seen = []
  const p = pendingRead(TICKET)
  const s = setup([twoReads()], { env: readsEnv([], { ticket: p.read }), handlers: seeingIf(seen) })
  linkBranch(s)
  const id = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  await p.called
  s.projects.apply('p1', (d) => { d.repositories[0].branchData.x.ticket = 'TOW-2' })
  p.release()
  const run = await s.engine.settled('p1', id)
  assert.deepEqual([run.status, run.error, run.steps.at(-1).nodeId, run.steps.at(-1).status, run.steps.at(-1).reads], ['failed', 'a: the ticket changed while it was being read', 'a', 'failed', undefined])
  assert.deepEqual(seen, [])
  // Ticket and PR together, the ticket relinked: the PR's read is still recorded
  const t2 = pendingRead(TICKET)
  const both = setup([dataFlow()], { env: readsEnv([], { ticket: t2.read }) })
  linkBranch(both)
  const id2 = both.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  await t2.called
  both.projects.apply('p1', (d) => { d.repositories[0].branchData.x.ticket = 'TOW-2' })
  t2.release()
  const r2 = await both.engine.settled('p1', id2)
  assert.deepEqual([r2.status, r2.error, r2.steps[1].reads], ['failed', 'if1: the ticket changed while it was being read', { pr: 1_000 }])
})

test('W5: a Request decision renders its question from the ticket read', async () => {
  const flow = workflow(
    [node('t', 'trigger.manual'), node('ask', 'decide.request', { question: '{{ ticket.title }}?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }), node('ok', 'logic.end')],
    [edge('t', 'next', 'ask'), edge('ask', 'yes', 'ok'), edge('ask', 'no', 'ok')]
  )
  const s = setup([flow], { env: readsEnv([]) })
  linkBranch(s)
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([run.status, run.wait.question, run.steps[1].inputs], ['waiting', 'Fix login?', { question: 'Fix login?' }])
})

test('W5: the cache is per run: a second run within 30 s reads again', async () => {
  const log = []
  const s = setup([dataFlow()], { env: readsEnv(log) })
  linkBranch(s)
  for (let i = 0; i < 2; i++) assert.equal((await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)).status, 'succeeded')
  assert.deepEqual(log.map((l) => l[0]), ['ticket', 'pr', 'ticket', 'pr'])
})

test('W5: ticket and PR are read together; a read that worked is recorded even when the other fails', async () => {
  const p = pendingRead(PR)
  const order = []
  const s = setup([dataFlow()], { env: readsEnv(order, { ticket: async () => { throw new Error("Couldn't read TOW-1: gone") }, pr: p.read }) })
  linkBranch(s)
  const id = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  await p.called
  assert.deepEqual(order.map((l) => l[0]), ['ticket', 'pr'], 'the PR read started before the ticket read settled the step')
  p.release()
  const run = await s.engine.settled('p1', id)
  assert.deepEqual([run.status, run.error, run.steps[1].reads], ['failed', "if1: Couldn't read TOW-1: gone", { pr: 1_000 }])
})

test('W5: forgetProject drops its runs\' read cache', async () => {
  const s = setup([dataFlow()], { env: readsEnv([]) })
  linkBranch(s)
  const id = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  await s.engine.settled('p1', id)
  // An ended run has no cache; a waiting one keeps it until forgetProject
  const flow = workflow([node('t', 'trigger.manual'), node('a', 'logic.if', { condition: 'ticket.status == "x"' }), node('w', 'logic.wait', { minutes: 1 }), node('ok', 'logic.end')], [edge('t', 'next', 'a'), edge('a', 'true', 'w'), edge('a', 'false', 'w'), edge('w', 'next', 'ok')], { id: 'w2' })
  s.projects.apply('p1', (d) => { d.workflows.push(flow) })
  const waiting = await s.engine.settled('p1', s.engine.start('p1', 'w2', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(waiting.status, 'waiting')
  assert.equal(s.engine.readCache.size, 1)
  s.engine.forgetProject('p1')
  assert.equal(s.engine.readCache.size, 0)
})

test('W5: Set ticket status drops the run\'s ticket read: the next step within 30 s reads it again and sees the new status', async () => {
  const log = []
  let status = 'Todo'
  const flow = workflow(
    [node('t', 'trigger.manual'), node('a', 'logic.if', { condition: 'ticket.statusKind == "unstarted"' }), node('set', 'action.setTicketStatus', { status: 'In Review' }), node('b', 'logic.if', { condition: 'ticket.status == "In Review"' }), node('ok', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })],
    [edge('t', 'next', 'a'), edge('a', 'true', 'set'), edge('a', 'false', 'no'), edge('set', 'next', 'b'), edge('b', 'true', 'ok'), edge('b', 'false', 'no')]
  )
  const env = {
    ...readsEnv(log, { ticket: async () => ({ ...TICKET, status, statusKind: status === 'Todo' ? 'unstarted' : 'started' }) }),
    tickets: { statuses: async () => ({ unsupported: '' }), setStatus: async (_p, _id, to) => { const previous = status; status = to; return { previous, status: to, changed: true } } },
    recordWorktree: () => {}
  }
  const s = setup([flow], { env })
  linkBranch(s)
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([run.status, run.steps.at(-1).nodeId], ['succeeded', 'ok'])
  assert.deepEqual(log, [['ticket', 'TOW-1'], ['ticket', 'TOW-1']])
})

test('Set ticket assignee drops the run\'s ticket read too: the next step reads the ticket again and sees who has it', async () => {
  const log = []
  let assignee = null
  const flow = workflow(
    [node('t', 'trigger.manual'), node('a', 'logic.if', { condition: '!ticket.assignedToMe' }), node('set', 'action.setTicketAssignee', { assignee: 'me' }), node('b', 'logic.if', { condition: 'ticket.assignedToMe' }), node('ok', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })],
    [edge('t', 'next', 'a'), edge('a', 'true', 'set'), edge('a', 'false', 'no'), edge('set', 'next', 'b'), edge('b', 'true', 'ok'), edge('b', 'false', 'no')]
  )
  const history = []
  const env = {
    ...readsEnv(log, { ticket: async () => ({ ...TICKET, assignee, assignedToMe: assignee === 'Me' }) }),
    tickets: { statuses: async () => ({ unsupported: '' }), setStatus: async () => { throw new Error('unused') }, setAssignee: async (_p, _id, to) => { const previous = assignee ?? ''; assignee = to.to === 'me' ? 'Me' : null; return { previous, assignee: assignee ?? '', changed: true } } },
    recordWorktree: (_p, entry) => history.push(entry.kind)
  }
  const s = setup([flow], { env })
  linkBranch(s)
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.deepEqual([run.status, run.steps.at(-1).nodeId], ['succeeded', 'ok'])
  assert.deepEqual(log, [['ticket', 'TOW-1'], ['ticket', 'TOW-1']])
  assert.deepEqual(history, ['ticket.assignee'])
})

// W6a: Trek steps
const settingsW6 = () => ({
  terminalButtons: [{ id: 'qb1', label: 'Linear Plan', text: 'Plan {TICKET} on [branch]' }],
  globalTerminalButtons: [{ id: 'gb1', label: 'Request Changes', text: 'Request changes ([agent])' }],
  sessionTypes: [{ id: 'st1', name: 'Doctor Chopper', systemPrompt: 'You are a doctor', initialMessage: 'Check it' }],
  customTags: [{ id: 'ct1', name: 'My Pr', color: '#fff' }, { id: 'ct2', name: 'Review', color: '#fff' }]
})
const w6 = (steps, over = {}) => workflow(
  [node('t', 'trigger.manual'), ...steps, node('end', 'logic.end')],
  [edge('t', 'next', steps[0].id), ...steps.slice(1).map((st, i) => edge(steps[i].id, 'next', st.id)), edge(steps.at(-1).id, 'next', 'end')],
  over
)
/** A setup whose startSession records its calls and adds the session to the project (where a later step finds it) */
function setupW6(workflows, { call, env = {}, handlers } = {}) {
  const started = []
  const calls = []
  let s
  s = setup(workflows, {
    ...(handlers ? { handlers } : {}),
    call: call ?? (async (_p, method, params) => {
      calls.push({ method, params })
      if (method !== 'worktree.create') return null
      // A Create worktree: the new worktree appears in the project
      s.projects.apply('p1', (d) => { d.repositories[0].worktrees.push({ id: 'wt2', name: params.branch, path: `/${params.branch}`, branch: params.branch, isMain: false, loaded: true, sessions: [] }) })
      return { worktreeId: 'wt2' }
    }),
    env: {
      startSession: (p) => {
        started.push(p)
        const id = `s${started.length}`
        const session = { id, title: p.title ?? 'Doctor Chopper', llm: p.llm ?? { provider: 'claude' }, status: 'idle', queue: [], agentSessionId: `agent-${id}` }
        s.projects.apply('p1', (d) => { if (p.worktreeId === null) d.globalSessions.push(session); else d.repositories[0].worktrees.find((w) => w.id === p.worktreeId).sessions.push(session) })
        return id
      },
      ...env
    }
  })
  s.projects.apply('p1', (d) => { d.settings = settingsW6() })
  const run = async () => s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  return { ...s, started, calls, run }
}

test('Run quick button (W6a): a new tab in the worktree with the filled text; a new Global tab; an earlier step\'s tab', async () => {
  const s = setupW6([w6([
    node('q1', 'action.quickButton', { buttonId: 'qb1', where: 'new', inputs: { TICKET: 'ENG-{{ worktree.name }}' } }),
    node('q2', 'action.quickButton', { buttonId: 'gb1', where: 'global', llm: { provider: 'codex' }, title: 'Review {{ worktree.name }}' }),
    node('q3', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'q1', inputs: { TICKET: 'again' } })
  ])], { env: { agentLabel: (_p, a) => (a.provider ?? a.llm?.provider ?? 'claude') === 'codex' ? 'Codex' : 'Claude' } })
  const run = await s.run()
  assert.equal(run.status, 'succeeded', run.error)
  assert.equal(s.started.length, 2)
  assert.equal(s.started[0].worktreeId, 'wt1')
  assert.equal(s.started[0].prompt, 'Plan ENG-x on x')
  assert.equal(s.started[0].title, 'Linear Plan')
  assert.deepEqual(s.started[0].context, { kind: 'workflow', workflowId: 'w1', runId: run.id, nodeId: 'q1' })
  assert.equal(s.started[0].llm, undefined)
  assert.equal(s.started[1].worktreeId, null)
  assert.equal(s.started[1].prompt, 'Request changes (Codex)')
  assert.equal(s.started[1].title, 'Review x')
  assert.deepEqual(s.started[1].llm, { provider: 'codex' })
  assert.deepEqual(s.calls.filter((c) => c.method === 'session.sendPrompt').map((c) => c.params), [{ sessionId: 's1', text: 'Plan again on x' }])
  assert.deepEqual(run.steps.slice(1, 4).map((x) => [x.nodeId, x.sessionId, x.outputs]), [
    ['q1', 's1', { sessionId: 's1', status: 'started' }],
    ['q2', 's2', { sessionId: 's2', status: 'started' }],
    ['q3', 's1', { sessionId: 's1', status: 'started' }]
  ])
  assert.deepEqual(run.steps[1].inputs, { button: 'Linear Plan', text: 'Plan ENG-x on x', where: 'new' })
})

test('Run quick button (W6a): follows the button\'s edits; a deleted button fails the step with its id', async () => {
  const flow = w6([node('q1', 'action.quickButton', { buttonId: 'qb1', where: 'new', inputs: { TICKET: 'X' } })])
  const edited = setupW6([flow])
  edited.projects.apply('p1', (d) => { d.settings.terminalButtons[0].text = 'Edited {TICKET}' })
  const ok = await edited.run()
  assert.equal(ok.status, 'succeeded', ok.error)
  assert.equal(edited.started[0].prompt, 'Edited X')

  const removed = setupW6([flow])
  removed.projects.apply('p1', (d) => { d.settings.terminalButtons = [] })
  const failed = await removed.run()
  assert.deepEqual([failed.status, failed.steps[1].status, failed.steps[1].error], ['failed', 'failed', "the quick button qb1 isn't in this project any more"])
  assert.equal(removed.started.length, 0)
})

test('Run quick button (W6a): waits on its session; in a step\'s tab it needs the agent to get busy; times out', async () => {
  const s = setupW6([w6([
    node('a', 'action.startAgent', { prompt: 'go' }),
    node('q', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'a', inputs: { TICKET: 'T' }, wait: true, timeoutMinutes: 2 })
  ])])
  const r = await s.run()
  assert.deepEqual([r.status, r.wait], ['waiting', { kind: 'session', sessionId: 's1', timeoutAt: 1_000 + 120_000, needsBusy: true, busySeen: true }], 'the fake session is working already')
  await s.tick(120_000)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.error, ended.steps.at(-1).outputs], ['failed', 'q: the agent did not finish within 2 minutes', { status: 'timeout', sessionId: 's1' }])

  const fresh = setupW6([w6([node('q', 'action.quickButton', { buttonId: 'qb1', where: 'new', inputs: { TICKET: 'T' }, wait: true })])])
  const waiting = await fresh.run()
  assert.deepEqual(waiting.wait, { kind: 'session', sessionId: 's1', timeoutAt: 1_000 + 60 * 60_000 })
  fresh.engine.onSessionStatus('p1', 's1', 'done')
  const done = await fresh.engine.settled('p1', waiting.id)
  assert.deepEqual([done.status, done.steps[1].outputs], ['succeeded', { sessionId: 's1', status: 'done' }])
})

test('Run quick button (W6a): a gone worktree fails a new tab; a Global target tab doesn\'t fill the worktree tab builtins', async () => {
  const gone = setupW6([w6([node('q', 'action.quickButton', { buttonId: 'qb1', where: 'new', inputs: { TICKET: 'T' } })])])
  const id = gone.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  gone.projects.apply('p1', (d) => { d.repositories[0].worktrees = [] })
  const r = await gone.engine.settled('p1', id)
  assert.equal(r.steps.at(-1).error, "this run's worktree is gone")

  const g = setupW6([w6([
    node('a', 'action.startAgent', { prompt: 'go', where: 'global' }),
    node('q', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'a' })
  ])])
  g.projects.apply('p1', (d) => { d.settings.globalTerminalButtons[0].text = '[branch]|[terminal_id]|[session_id]|[worktree_terminal_id]' })
  const run = await g.run()
  assert.equal(run.status, 'succeeded', run.error)
  assert.equal(g.started[0].worktreeId, null)
  assert.deepEqual(g.calls.find((c) => c.method === 'session.sendPrompt').params, { sessionId: 's1', text: 'x|s1|agent-s1|' })
})

test('Run quick button (W6a): in an earlier step\'s tab, the button comes from the list under that tab (Global or worktree)', async () => {
  // A Global tab: the Global panel's buttons; a worktree button's id isn't one of them
  const global = (buttonId) => setupW6([w6([
    node('a', 'action.startAgent', { prompt: 'go', where: 'global' }),
    node('q', 'action.quickButton', { buttonId, where: 'step', from: 'a', inputs: { TICKET: 'T' } })
  ])])
  const g = global('gb1')
  const ok = await g.run()
  assert.equal(ok.status, 'succeeded', ok.error)
  assert.deepEqual(g.calls.find((c) => c.method === 'session.sendPrompt').params, { sessionId: 's1', text: 'Request changes ()' })
  assert.deepEqual(ok.steps[2].inputs, { button: 'Request Changes', text: 'Request changes ()', where: 'step' })
  const wrong = await global('qb1').run()
  assert.deepEqual([wrong.status, wrong.steps.at(-1).error], ['failed', "the quick button qb1 isn't in this project any more"])

  // Decided by the tab itself: a Start agent with the default place in a run without a worktree starts a Global tab
  const anywhere = w6([node('a', 'action.startAgent', { prompt: 'go' }), node('q', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'a' })])
  anywhere.nodes[0].config = { allowNoWorktree: true }
  const noWorktree = setupW6([anywhere])
  const r = await noWorktree.engine.settled('p1', noWorktree.engine.start('p1', 'w1', { subject: null, inputs: {}, by: 'user' }).id)
  assert.equal(noWorktree.started[0].worktreeId, null)
  assert.equal(r.status, 'succeeded', r.error)

  // A worktree tab: the worktree buttons
  const w = setupW6([w6([
    node('a', 'action.startAgent', { prompt: 'go' }),
    node('q', 'action.quickButton', { buttonId: 'gb1', where: 'step', from: 'a' })
  ])])
  const failed = await w.run()
  assert.deepEqual([failed.status, failed.steps.at(-1).error], ['failed', "the quick button gb1 isn't in this project any more"])
})

test('Start agent (W6a): a session type with no prompt sends the type\'s message; a prompt replaces it; Global; a gone type fails', async () => {
  const s = setupW6([w6([
    node('a', 'action.startAgent', { prompt: '', sessionTypeId: 'st1' }),
    node('b', 'action.startAgent', { prompt: 'Look at {{ worktree.branch }}', sessionTypeId: 'st1', where: 'global', llm: { provider: 'codex' } }),
    node('c', 'action.startAgent', { prompt: 'plain' })
  ])])
  const run = await s.run()
  assert.equal(run.status, 'succeeded', run.error)
  const [a, b, c] = s.started
  assert.deepEqual([a.sessionTypeId, a.worktreeId, 'prompt' in a, 'title' in a], ['st1', 'wt1', false, false])
  assert.deepEqual([b.sessionTypeId, b.worktreeId, b.prompt, 'title' in b, b.llm], ['st1', null, 'Look at x', false, { provider: 'codex' }])
  assert.deepEqual([c.sessionTypeId, c.worktreeId, c.prompt, c.title], [undefined, 'wt1', 'plain', 'Ship · c'])
  assert.deepEqual(run.steps[1].inputs, { prompt: 'Check it', title: 'Doctor Chopper', sessionTypeId: 'st1' }, "the type's first message and name, as the session got them")
  assert.deepEqual(run.steps[2].inputs, { prompt: 'Look at x', title: 'Doctor Chopper', sessionTypeId: 'st1', where: 'global' })
  assert.deepEqual(run.steps[3].inputs, { prompt: 'plain', title: 'Ship · c' })

  const gone = setupW6([w6([node('c', 'action.startAgent', { prompt: 'x', sessionTypeId: 'gone' })])])
  const failed = await gone.run()
  assert.deepEqual([failed.status, failed.steps[1].error], ['failed', "the session type gone isn't in this project any more"])
  assert.equal(gone.started.length, 0)
})

test('Start agent (W6a): Global runs without a worktree even when the run\'s is gone', async () => {
  const s = setupW6([w6([node('a', 'action.startAgent', { prompt: 'go', where: 'global' })])])
  const id = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
  s.projects.apply('p1', (d) => { d.repositories[0].worktrees = [] })
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.equal(s.started[0].worktreeId, null)
})

test('Custom tags (W6a): adds, removes, keeps order, skips a gone tag on add, no write when nothing changes', async () => {
  const tagsRun = async (before, config) => {
    const s = setupW6([w6([node('ct', 'action.customTags', config)])])
    s.projects.apply('p1', (d) => { d.repositories[0].branchData = before ? { x: { customTags: before } } : {} })
    const run = await s.run()
    assert.equal(run.status, 'succeeded', run.error)
    return { writes: s.calls.filter((c) => c.method === 'branch.setCustomTags').map((c) => c.params), step: run.steps[1] }
  }
  const added = await tagsRun(['ct2'], { add: ['ct1', 'gone', 'ct1'], remove: [] })
  assert.deepEqual(added.writes, [{ repoId: 'r1', branch: 'x', customTags: ['ct2', 'ct1'] }])
  assert.deepEqual(added.step.outputs, { tags: ['Review', 'My Pr'] })
  assert.deepEqual(added.step.inputs, { add: ['My Pr'], remove: [] })

  const removed = await tagsRun(['ct2'], { add: [], remove: ['ct2'] })
  assert.deepEqual(removed.writes, [{ repoId: 'r1', branch: 'x', customTags: null }])
  assert.deepEqual(removed.step.outputs, { tags: [] })

  const goneRemoved = await tagsRun(['old', 'ct1'], { remove: ['old'] })
  assert.deepEqual(goneRemoved.writes, [{ repoId: 'r1', branch: 'x', customTags: ['ct1'] }], 'a tag gone from the project is still removed')

  const same = await tagsRun(['ct2'], { add: ['ct2'] })
  assert.deepEqual(same.writes, [])
  assert.deepEqual(same.step.outputs, { tags: ['Review'] })

  const fresh = await tagsRun(undefined, { add: ['ct1'] })
  assert.deepEqual(fresh.writes, [{ repoId: 'r1', branch: 'x', customTags: ['ct1'] }])
})

test('Run quick button (W6a): in a worktree tab, the builtins describe that tab\'s worktree, not one a later Create worktree moved the run to', async () => {
  const s = setupW6([w6([
    node('a', 'action.startAgent', { prompt: 'go' }),
    node('cw', 'action.createWorktree', { repositoryId: 'r1', branch: 'next' }),
    node('q', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'a', inputs: { TICKET: 'T' } })
  ])])
  s.projects.apply('p1', (d) => { d.settings.terminalButtons[0].text = '[branch]|[worktree_path]|[worktree_terminal_id]' })
  const run = await s.run()
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(run.subject, { repositoryId: 'r1', worktreeId: 'wt2' })
  assert.deepEqual(s.calls.find((c) => c.method === 'session.sendPrompt').params, { sessionId: 's1', text: 'x|/x|s1' })
})

test('Send prompt (W6a): to the tab a Run quick button started', async () => {
  const s = setupW6([w6([
    node('q', 'action.quickButton', { buttonId: 'qb1', where: 'new', inputs: { TICKET: 'T' } }),
    node('p', 'action.sendPrompt', { from: 'q', prompt: 'and then' })
  ])])
  const run = await s.run()
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(s.calls.find((c) => c.method === 'session.sendPrompt').params, { sessionId: 's1', text: 'and then' })
})

test('Run quick button (W6a): a text that fills empty fails with the button\'s label; a closed tab fails where: step', async () => {
  const empty = setupW6([w6([node('q', 'action.quickButton', { buttonId: 'qb1', where: 'new' })])])
  empty.projects.apply('p1', (d) => { d.settings.terminalButtons[0].text = '  [pr_url]  ' })
  const failed = await empty.run()
  assert.deepEqual([failed.status, failed.steps[1].error], ['failed', 'the quick button Linear Plan has no text'])
  assert.equal(empty.started.length, 0)

  // The fake start adds no session: the tab is closed by the time the quick button runs
  const closed = setupW6([w6([
    node('a', 'action.startAgent', { prompt: 'go' }),
    node('q', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'a', inputs: { TICKET: 'T' } })
  ])], { env: { startSession: () => 'sx' } })
  const r = await closed.run()
  assert.deepEqual([r.status, r.steps.at(-1).error], ['failed', "step a's session is gone"])
  assert.deepEqual(closed.calls.filter((c) => c.method === 'session.sendPrompt'), [])
})

/** A Speak step's run with env.speak as given (absent: no plugin speaks); the speak calls it got */
async function speakRun(text, speak) {
  const said = []
  const env = speak === undefined ? {} : { speak: (...args) => { said.push(args.slice(0, 3)); return speak(...args) } }
  const s = setupW6([w6([node('sp', 'action.speak', { text })])], { env })
  const run = await s.run()
  return { run, step: run.steps[1], said }
}
const coded = (code, message) => Object.assign(new Error(message), { code })

test('Speak (W6a): renders the text, collapses its whitespace, and says it as the workflow', async () => {
  const { run, step, said } = await speakRun('Done  with\n{{ worktree.name }}', async () => ({ played: true, windows: 2 }))
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(said, [['p1', 'Done with x', 'Workflow: Ship']])
  assert.deepEqual(step.inputs, { text: 'Done with x' })
  assert.deepEqual(step.outputs, { played: true, windows: 2 })
})

test('Speak (W6a): nobody listening still succeeds, played false', async () => {
  const { run, step } = await speakRun('Done', async () => ({ played: false, windows: 0, reason: 'No Trek window has this project open, so nobody would hear it' }))
  assert.equal(run.status, 'succeeded', run.error)
  assert.equal(step.status, 'succeeded')
  assert.deepEqual(step.outputs, { played: false, windows: 0 })
})

test('Speak (W6a): a long text is cut to 400 characters', async () => {
  const { run, said } = await speakRun('a'.repeat(500), async () => ({ played: true, windows: 1 }))
  assert.equal(run.status, 'succeeded', run.error)
  assert.equal(said[0][1], 'a'.repeat(400))
})

test('Speak (W6a): a text that renders blank fails "nothing to say", nothing spoken', async () => {
  const said = []
  const s = setupW6([w6([node('sp', 'action.speak', { text: ' {{ worktree.note }}\n ' })])], { env: { speak: async (...args) => { said.push(args); return { played: true, windows: 1 } } } })
  s.projects.apply('p1', (d) => { d.repositories[0].branchData = { x: { note: ' \n\t ' } } })
  const run = await s.run()
  assert.deepEqual([run.status, run.steps[1].status, run.steps[1].error], ['failed', 'failed', 'nothing to say'])
  assert.deepEqual(said, [])
})

test('Speak (W6a): no plugin speaks in the project', async () => {
  const absent = await speakRun('Done', undefined)
  assert.deepEqual([absent.run.status, absent.step.error], ['failed', 'No plugin can speak in this project'])
  // The env has speak, but the project's plugins have no speaker
  const none = await speakRun('Done', () => undefined)
  assert.deepEqual([none.run.status, none.step.error], ['failed', 'No plugin can speak in this project'])
})

test('Speak (W6a): NOT_CONFIGURED fails "Voice isn\'t set up on this server"', async () => {
  const { run, step } = await speakRun('Done', async () => { throw coded('NOT_CONFIGURED', "Voice isn't set up on this server") })
  assert.deepEqual([run.status, step.error], ['failed', "Voice isn't set up on this server"])
})

test('Speak (W6a): UPSTREAM fails "Couldn\'t speak: <message>"; so does any other failure', async () => {
  const upstream = await speakRun('Done', async () => { throw coded('UPSTREAM', 'boom') })
  assert.deepEqual([upstream.run.status, upstream.step.error], ['failed', "Couldn't speak: boom"])
  const other = await speakRun('Done', async () => { throw new Error('odd') })
  assert.deepEqual([other.run.status, other.step.error], ['failed', "Couldn't speak: odd"])
})

test('Speak (W6a): a cancel while it speaks cancels the run (not "Couldn\'t speak"), even when the speaker ignores its signal', async () => {
  for (const ignoreAbort of [false, true]) {
    let called, release
    const speaking = new Promise((r) => { called = r })
    const s = setupW6([w6([node('sp', 'action.speak', { text: 'Done' })])], {
      env: {
        speak: (_p, _t, _s, signal) => new Promise((resolve, reject) => {
          release = () => resolve({ played: true, windows: 1 })
          if (!ignoreAbort) signal?.addEventListener('abort', () => reject(new Error('aborted')))
          called()
        })
      }
    })
    const id = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id
    await speaking
    s.engine.cancel('p1', id)
    if (ignoreAbort) release()
    await new Promise((r) => setImmediate(r))
    const run = s.runs.get('p1', id)
    assert.deepEqual([run.status, run.error, run.steps.at(-1).nodeId, run.steps.at(-1).status], ['cancelled', undefined, 'sp', 'cancelled'], String(ignoreAbort))
  }
})

test('Speak (W6a): emoji are cut whole, within 400 UTF-16 units (the voice plugin\'s limit)', async () => {
  const { run, said } = await speakRun('😀'.repeat(300), async () => ({ played: true, windows: 1 }))
  assert.equal(run.status, 'succeeded', run.error)
  assert.equal(said[0][1], '😀'.repeat(200))
  assert.ok(said[0][1].length <= 400)
})

test('Speak (W6a): a speaker that never answers times out: "Couldn\'t speak: timed out"', async () => {
  let aborted = false
  const s = setupW6([w6([node('sp', 'action.speak', { text: 'Done' })])], {
    handlers: { 'action.speak': speakHandler(20) },
    env: { speak: (_p, _t, _s, signal) => { signal?.addEventListener('abort', () => { aborted = true }); return new Promise(() => {}) } }
  })
  const run = await s.run()
  assert.deepEqual([run.status, run.steps[1].error], ['failed', "Couldn't speak: timed out"])
  assert.equal(aborted, true, 'the speaker\'s signal is aborted at the timeout')
})

/** W8: a run waiting at Start agent on s1, whose status is `state.s1` */
async function deciding(initial = { status: 'working', running: true }, flow = agentFlow()) {
  const state = { s1: initial }
  const s = setup([flow], { env: { sessionStatus: (_p, id) => state[id] } })
  const r = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  /** Sets s1's status (with or without an open decision) and sends its status event */
  const to = (status, decision) => { state.s1 = { status, running: true, ...(decision ? { decision: true } : {}) }; s.engine.onSessionStatus('p1', 's1', status) }
  /** Clears the decision (status unchanged) and sends the decision event */
  const clear = (how) => { const { decision: _d, ...rest } = state.s1; state.s1 = rest; s.engine.onSessionDecision('p1', 's1', how) }
  return { s, r, state, to, clear, stored: () => s.runs.get('p1', r.id) }
}

test('W8: done with a decision open is not settled; a dismiss settles it', async () => {
  const { s, r, to, clear, stored } = await deciding()
  to('done', true)
  assert.equal(stored().status, 'waiting', 'an open decision holds the step')
  clear('dismissed')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.status], ['succeeded', 'done'])
})

test('W8: an answer typed into a done session waits for the turn it starts (done stays done on input)', async () => {
  const { s, r, to, clear, stored } = await deciding()
  to('done', true)
  clear('answered')
  assert.equal(stored().status, 'waiting', 'answered while still done: the new turn has not run yet')
  assert.deepEqual([stored().wait.needsBusy, stored().wait.busySeen], [true, false])
  s.engine.onSessionStatus('p1', 's1', 'done')
  assert.equal(stored().status, 'waiting', 'a done before the new turn is the old one')
  to('working')
  assert.equal(stored().status, 'waiting')
  to('done')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.status], ['succeeded', 'done'])
})

test('W8: an answer to an agent in attention (status event first: already working) settles at the next done', async () => {
  const { s, r, to, clear, stored } = await deciding()
  to('attention', true)
  // attention → working on input: session.status comes before session.decision 'answered'
  to('working', true)
  clear('answered')
  assert.deepEqual([stored().status, stored().wait.needsBusy, stored().wait.busySeen], ['waiting', true, true])
  to('done')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.status], ['succeeded', 'done'])
})

test('W8: a decision held at done, then viewed (idle), then dismissed resumes with done', async () => {
  const { s, r, to, clear, stored } = await deciding()
  to('done', true)
  to('idle', true)
  assert.equal(stored().status, 'waiting', 'idle settles nothing')
  clear('dismissed')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.status], ['succeeded', 'done'])
})

test('W8: marked complete with a decision still open settles, as complete', async () => {
  const { s, r, to, stored } = await deciding()
  to('done', true)
  assert.equal(stored().status, 'waiting')
  to('complete', true)
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.status], ['succeeded', 'complete'])
})

test('W8: answered while done, then marked complete, resumes with complete (complete ignores the pending turn)', async () => {
  const { s, r, to, clear, stored } = await deciding()
  to('done', true)
  clear('answered')
  assert.deepEqual([stored().status, stored().wait.needsBusy, stored().wait.busySeen], ['waiting', true, false])
  to('complete')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.status], ['succeeded', 'complete'])
})

test('W8: answered while done, marked complete (no event seen), then dismissed resumes with complete', async () => {
  const { s, r, to, clear, state } = await deciding()
  to('done', true)
  clear('answered')
  state.s1 = { status: 'complete', running: true }
  s.engine.onSessionDecision('p1', 's1', 'dismissed')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.status], ['succeeded', 'complete'])
})

test('W8: a session already complete with a decision open when the wait begins settles at once', async () => {
  const { s, r } = await deciding({ status: 'complete', running: true, decision: true })
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.status], ['succeeded', 'complete'])
})

test('W8: a Send prompt wait (busy seen) held by a decision, then answered, waits for busy again', async () => {
  const { s, r, to, clear, stored } = await deciding(undefined, promptFlow())
  to('done')
  await s.engine.settled('p1', r.id)
  assert.deepEqual([stored().steps.at(-1).nodeId, stored().wait.needsBusy], ['sp', true])
  to('working')
  assert.equal(stored().wait.busySeen, true)
  to('done', true)
  assert.equal(stored().status, 'waiting', 'held by the decision')
  clear('answered')
  assert.deepEqual([stored().status, stored().wait.busySeen], ['waiting', false])
  s.engine.onSessionStatus('p1', 's1', 'done')
  assert.equal(stored().status, 'waiting', 'the answer\'s turn has not run yet')
  to('working')
  to('done')
  const ended = await s.engine.settled('p1', r.id)
  assert.deepEqual([ended.status, ended.steps[2].outputs], ['succeeded', { status: 'done' }])
})

test('W8: a session already done with a decision open when the wait begins holds it; exited always resumes', async () => {
  const state = { s1: { status: 'done', running: true, decision: true } }
  const s = setup([agentFlow()], { env: { sessionStatus: (_p, id) => state[id] } })
  const r = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' }).id)
  assert.equal(r.status, 'waiting')
  state.s1 = { status: 'exited', running: false, decision: true }
  s.engine.onSessionStatus('p1', 's1', 'exited')
  assert.equal((await s.engine.settled('p1', r.id)).status, 'succeeded')
})
