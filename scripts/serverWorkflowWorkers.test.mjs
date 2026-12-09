// scripts/serverWorkflowWorkers.test.mjs — 2c-1: runs on worker worktrees (engine, env, steps) against a combined view
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'
import { routeWorkerEvent } from '../server/src/workers/sessionWatch.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfwork-')); dirs.push(d); return d }
const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const workflow = (nodes, edges, over = {}) => ({ id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0, ...over })
const line = (nodes) => workflow(nodes, nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id)))

const MAC = { id: 'wk1', name: 'mac-mini' }
/** A worker row as WorkerHub.decoratedFor shows it: in home's repo, with `server` (and serverOffline while down) */
const workerRow = (over = {}) => ({ id: 'kw', name: 'feat-mac', path: '/mac/app-feat-mac', branch: 'feat/mac', isMain: false, loaded: true, sessions: [], server: MAC, ...over })

/**
 * Home's saved project has wt1; the view adds the worker row `kw` (and any sessions `workerSessions` lists).
 * `offline()` marks the worker down (as the overlay does: serverOffline, sessions without ptyId).
 */
function setup(workflows, { env: more = {}, handlers = {} } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', settings: {}, globalSessions: [], workflows,
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: { 'feat/mac': { tag: 'review' } }, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const worker = { offline: false, sessions: [] }
  const view = (id) => {
    const p = structuredClone(projects.require(id))
    const sessions = worker.sessions.map((s) => (worker.offline ? { ...s, ptyId: undefined } : s))
    p.repositories[0].worktrees.push(workerRow({ sessions, ...(worker.offline ? { serverOffline: true } : {}) }))
    return p
  }
  let clock = 1_000
  const timers = []
  const calls = []
  const env = {
    now: () => clock,
    branchState: async () => { throw new Error('home git must not be asked for a worker worktree') },
    call: async (_p, method, params) => { calls.push([method, params]); return null },
    startSession: (p) => { calls.push(['startSession', p]); return 's1' },
    sessionStatus: (projectId, id) => {
      const s = view(projectId).repositories[0].worktrees.flatMap((w) => w.sessions).find((x) => x.id === id)
      return s ? { status: s.status, running: s.ptyId !== undefined, decision: s.decision !== undefined } : undefined
    },
    workerState: (_p, workerId) => (workerId !== MAC.id ? 'gone' : worker.offline ? 'offline' : 'online'),
    shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
    ...more
  }
  let ids = 0
  const runsDir = tempDir()
  const runs = new WorkflowRunStore(runsDir)
  const engine = new WorkflowEngine({
    projects, runs, env, view, handlers: { ...NODE_HANDLERS, ...handlers }, newId: () => `run${++ids}`,
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  })
  const tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } }
  return { engine, projects, runs, runsDir, view, worker, calls, timers, tick, env }
}
const ON_WORKER = { repositoryId: 'r1', worktreeId: 'kw' }

test('a run can start on a worker row: start, values and the set_* steps read the combined view', async () => {
  const w = line([node('t', 'trigger.manual'), node('tag', 'action.setTag', { tag: 'done' }), node('end', 'logic.end')])
  const s = setup([w])
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(s.calls[0], ['branch.setTag', { repoId: 'r1', branch: 'feat/mac', tag: 'done' }])
  assert.equal(s.engine.view('p1').repositories[0].worktrees.some((x) => x.id === 'kw'), true)
})

test('without a view dependency the engine reads the saved project (a worker row is not found)', () => {
  const s = setup([line([node('t', 'trigger.manual'), node('end', 'logic.end')])])
  const plain = new WorkflowEngine({ projects: s.projects, runs: new WorkflowRunStore(tempDir()), env: s.env })
  assert.throws(() => plain.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }), (err) => err.code === 'NOT_FOUND')
})

/** The env's session.start on the worker row, as a forwarded start: the session appears in the worker's snapshot */
const startOnWorker = (s) => (p) => {
  s.calls.push(['startSession', p])
  const id = `k${s.calls.filter((c) => c[0] === 'startSession').length}`
  s.worker.sessions.push({ id, title: p.title ?? 'agent', status: 'idle', ptyId: `w1:${id}`, queue: [] })
  return Promise.resolve({ sessionId: id, server: MAC })
}

test('Start agent on a worker row: the step says where, the run keeps the session, and a reload keeps it', async () => {
  const w = line([node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'go' }), node('end', 'logic.end')])
  let s
  s = setup([w], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded', run.error)
  const step = run.steps.find((x) => x.nodeId === 'ag')
  assert.deepEqual([step.sessionId, step.server], ['k1', MAC])
  assert.equal(s.calls.find((c) => c[0] === 'startSession')[1].worktreeId, 'kw')
  assert.deepEqual(run.workerSessions, { k1: { nodeId: 'ag', workerId: 'wk1', name: 'mac-mini' } })
  assert.equal(s.engine.workerSessionContext('p1', 'k1'), undefined, 'an ended run: no context any more')
  const again = new WorkflowRunStore(s.runsDir).get('p1', run.id)
  assert.deepEqual(again.workerSessions, run.workerSessions, 'saved with the run')
})

test('Close sessions closes a worker session the run started, through env.call', async () => {
  const w = line([node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'go' }), node('cl', 'action.closeSessions', { from: ['ag'] }), node('end', 'logic.end')])
  let s
  s = setup([w], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.equal(run.steps.find((x) => x.nodeId === 'cl').outputs.closed, 1)
  assert.deepEqual(s.calls.find((c) => c[0] === 'session.close')[1], { sessionId: 'k1' })
})

test('workerSessionContext: an active run\'s worker session reads as its workflow context', async () => {
  const w = line([node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'go', wait: true, timeoutMinutes: 5 }), node('end', 'logic.end')])
  let s
  s = setup([w], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const started = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' })
  const run = await s.engine.settled('p1', started.id)
  assert.equal(run.status, 'waiting')
  assert.deepEqual(s.engine.workerSessionContext('p1', 'k1'), { workflowId: 'w1', runId: run.id, nodeId: 'ag' })
  assert.equal(s.engine.workerSessionContext('p1', 'nope'), undefined)
  assert.equal(s.engine.workerSessionContext('p2', 'k1'), undefined)
})

test('Start agents on a worker row records every session it started', async () => {
  const two = { agents: [{ key: 'a', prompt: 'one' }, { key: 'b', prompt: 'two' }] }
  const w = line([node('t', 'trigger.manual'), node('team', 'action.startAgents', two), node('end', 'logic.end')])
  let s
  s = setup([w], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(Object.keys(run.workerSessions).sort(), ['k1', 'k2'])
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'team').server, MAC)
})

test("Run quick button into a worker session's tab (where: step): the step says the worker it ran on", async () => {
  const w = line([node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'go' }), node('q', 'action.quickButton', { buttonId: 'qb1', where: 'step', from: 'ag' }), node('end', 'logic.end')])
  let s
  s = setup([w], { env: { startSession: (p) => startOnWorker(s)(p).then((r) => { s.worker.sessions.at(-1).llm = { provider: 'claude' }; return r }) } })
  s.projects.require('p1').settings.terminalButtons = [{ id: 'qb1', label: 'Plan', text: 'Plan [branch]' }]
  const run = await s.engine.settled('p1', s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(s.calls.find((c) => c[0] === 'session.sendPrompt'), ['session.sendPrompt', { sessionId: 'k1', text: 'Plan feat/mac' }])
  const step = run.steps.find((x) => x.nodeId === 'q')
  assert.deepEqual([step.sessionId, step.server], ['k1', MAC])
})

const waitOnWorker = line([node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'go', wait: true, timeoutMinutes: 30 }), node('end', 'logic.end')])
const setSession = (s, patch) => { const x = s.worker.sessions.find((k) => k.id === 'k1'); Object.assign(x, patch); for (const key of Object.keys(patch)) if (patch[key] === undefined) delete x[key] }

test('a wait on a worker session resolves from the watch\'s events (fed as the activity feed is)', async () => {
  let s
  s = setup([waitOnWorker], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const id = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id
  assert.equal((await s.engine.settled('p1', id)).status, 'waiting')
  setSession(s, { status: 'working' })
  s.engine.onSessionStatus('p1', 'k1', 'working')
  setSession(s, { status: 'done' })
  s.engine.onSessionStatus('p1', 'k1', 'done')
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.equal(run.steps.find((x) => x.nodeId === 'ag').outputs.status, 'done')
})

test('offline: the wait stays open (no exited on a re-arm or a decision event); the step says so; back online clears it', async () => {
  let s
  s = setup([waitOnWorker], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const id = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id
  await s.engine.settled('p1', id)
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  s.engine.onSessionDecision('p1', 'k1', 'dismissed')
  s.engine.recover()
  let run = s.runs.get('p1', id)
  assert.equal(run.status, 'waiting')
  assert.equal(run.steps.at(-1).offline, true)
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  run = s.runs.get('p1', id)
  assert.equal(run.status, 'waiting', 'still idle: not settled')
  assert.equal(run.steps.at(-1).offline, undefined)
})

test('reconnect: a session that ended while the worker was away resolves the wait once it is back', async () => {
  let s
  s = setup([waitOnWorker], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const id = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id
  await s.engine.settled('p1', id)
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  s.worker.sessions = []
  s.worker.offline = false
  s.engine.onSessionStatus('p1', 'k1', 'exited')
  s.engine.onWorkerState('p1', 'wk1', false)
  const run = await s.engine.settled('p1', id)
  assert.equal(run.steps.find((x) => x.nodeId === 'ag').outputs.status, 'exited')
})

test('reconnect with no session event: a gone session resolves the wait when onWorkerState says back online', async () => {
  let s
  s = setup([waitOnWorker], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const id = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id
  await s.engine.settled('p1', id)
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  s.worker.sessions = []
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  const run = await s.engine.settled('p1', id)
  const step = run.steps.find((x) => x.nodeId === 'ag')
  assert.equal(step.outputs.status, 'exited')
  assert.equal(step.offline, undefined)
})

test('a home restart while the worker is down keeps the wait (arm skips an offline worker\'s session)', async () => {
  let s
  s = setup([waitOnWorker], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const id = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id
  await s.engine.settled('p1', id)
  s.worker.offline = true
  const again = new WorkflowEngine({ projects: s.projects, runs: new WorkflowRunStore(s.runsDir), env: s.env, view: s.view, timers: { set: () => ({}), clear() {} } })
  again.recover()
  const stored = new WorkflowRunStore(s.runsDir).get('p1', id)
  assert.equal(stored.status, 'waiting')
  assert.equal(stored.steps.at(-1).offline, true)
})

test('a re-arm once the worker is back clears the offline note a restart set (single session wait)', async () => {
  let s
  s = setup([waitOnWorker], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const id = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id
  await s.engine.settled('p1', id)
  s.worker.offline = true
  const engine = () => new WorkflowEngine({ projects: s.projects, runs: new WorkflowRunStore(s.runsDir), env: s.env, view: s.view, timers: { set: () => ({}), clear() {} } })
  engine().recover()
  assert.equal(new WorkflowRunStore(s.runsDir).get('p1', id).steps.at(-1).offline, true)
  s.worker.offline = false
  engine().recover()
  const stored = new WorkflowRunStore(s.runsDir).get('p1', id)
  assert.equal(stored.status, 'waiting', 'still idle: not settled')
  assert.equal(stored.steps.at(-1).offline, undefined)
})

test('the step\'s own timeout still applies while the worker is offline', async () => {
  let s
  s = setup([waitOnWorker], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const id = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id
  await s.engine.settled('p1', id)
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  await s.tick(31 * 60_000)
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'failed')
  assert.match(run.steps.find((x) => x.nodeId === 'ag').error, /did not finish within 30 minutes/)
  assert.equal(run.steps.find((x) => x.nodeId === 'ag').offline, undefined, 'the note goes once the step stops waiting')
})

test('workerSessionOwner: the worker an active run started the session on; undefined for any other', async () => {
  let s
  s = setup([waitOnWorker], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const id = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id
  await s.engine.settled('p1', id)
  assert.equal(s.engine.workerSessionOwner('p1', 'k1'), 'wk1')
  assert.equal(s.engine.workerSessionOwner('p1', 'nope'), undefined)
  assert.equal(s.engine.workerSessionOwner('p2', 'k1'), undefined)
})

test("routeWorkerEvent: a worker's forged event for another worker's session is ignored; the owner's resolves the wait", async () => {
  let s
  s = setup([waitOnWorker], { env: { startSession: (p) => startOnWorker(s)(p) } })
  const id = s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).id
  await s.engine.settled('p1', id)
  const base = { projectId: 'p1', sessionId: 'k1', worktreeId: 'kw' }
  routeWorkerEvent(s.engine, { type: 'session.closed', ...base, workerId: 'wk2' })
  routeWorkerEvent(s.engine, { type: 'session.status', ...base, workerId: 'wk2', from: 'idle', to: 'exited' })
  assert.equal((await s.engine.settled('p1', id)).status, 'waiting', 'worker B cannot settle worker A\'s wait')
  setSession(s, { status: 'exited', ptyId: undefined })
  routeWorkerEvent(s.engine, { type: 'session.status', ...base, workerId: 'wk1', from: 'idle', to: 'exited' })
  assert.equal((await s.engine.settled('p1', id)).status, 'succeeded')
})

test("routeWorkerEvent: a worker's event naming a home session id is ignored", async () => {
  const home = { repositoryId: 'r1', worktreeId: 'wt1' }
  let s
  s = setup([waitOnWorker], {
    env: {
      startSession: (p) => { s.projects.require('p1').repositories[0].worktrees[0].sessions.push({ id: 'h1', title: 'agent', status: 'idle', ptyId: 'h1', queue: [] }); s.calls.push(['startSession', p]); return 'h1' }
    }
  })
  const id = s.engine.start('p1', 'w1', { subject: home, inputs: {}, by: 'user' }).id
  assert.equal((await s.engine.settled('p1', id)).status, 'waiting')
  routeWorkerEvent(s.engine, { type: 'session.status', projectId: 'p1', workerId: 'wk1', sessionId: 'h1', worktreeId: 'kw', from: 'idle', to: 'exited' })
  routeWorkerEvent(s.engine, { type: 'session.decision', projectId: 'p1', workerId: 'wk1', sessionId: 'h1', worktreeId: 'kw', state: 'dismissed' })
  assert.equal((await s.engine.settled('p1', id)).status, 'waiting')
  s.engine.onSessionStatus('p1', 'h1', 'exited')
  assert.equal((await s.engine.settled('p1', id)).status, 'succeeded', 'home\'s own feed still settles it')
})

test("a run can't start on an offline worker's row: NOT_CONNECTED, the worker by name", () => {
  const s = setup([line([node('t', 'trigger.manual'), node('end', 'logic.end')])])
  s.worker.offline = true
  assert.throws(() => s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }), (err) => err.code === 'NOT_CONNECTED' && err.message === 'mac-mini is offline')
  assert.equal(s.runs.active().length, 0)
  s.worker.offline = false
  assert.equal(s.engine.start('p1', 'w1', { subject: ON_WORKER, inputs: {}, by: 'user' }).status, 'running')
})

test('routeWorkerEvent: worker.detached is onWorkerDetached alone (2c-2b: queue waits on the worker fail)', () => {
  const calls = []
  const engine = new Proxy({}, { get: (_, k) => (...a) => { calls.push([k, ...a]) } })
  routeWorkerEvent(engine, { type: 'worker.detached', projectId: 'p1', workerId: 'wk1' })
  assert.deepEqual(calls, [['onWorkerDetached', 'p1', 'wk1']])
})
