// scripts/serverWorkflowStacks.test.mjs — stack slots: Start stack / Stop stack (fake env, no docker) and, below, the engine's
// stackSlot queue, the run's stacks and their stop when it ends
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { QUEUE_POLL_MS, WorkflowEngine, queuePosition } from '../server/src/workflows/engine.ts'

const row = (id, branch) => ({ id, name: branch, path: `/${id}`, branch, isMain: false, loaded: true, sessions: [] })
const PROJECT = { id: 'p1', name: 'Demo', globalSessions: [], settings: {}, repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [row('wt1', 'x'), row('nostack', 'n')] }] }

/** The fake machine: worktreeId → 'stopped' | 'starting' | 'running' | 'stopping'; `usage` what stack.usage answers */
function fakeStacks() {
  const m = { state: {}, calls: [], usage: { running: 0, max: 1 }, upTo: 'running', downCode: 0, onSleep: null, clock: 1000 }
  const status = (id) => {
    const s = m.state[id] ?? 'stopped'
    return { available: id !== 'nostack', slug: id, port: 4100, containers: s === 'running' ? 1 : 0, upRunning: s === 'starting' || s === 'running', stopping: s === 'stopping', hasAdmin: false, created: true }
  }
  m.env = {
    now: () => m.clock,
    sleep: async () => { m.clock += 3000; m.onSleep?.() },
    call: async (_p, method, params) => {
      m.calls.push(method)
      if (method === 'stack.status') return status(params.worktreeId)
      if (method === 'stack.up') { m.state[params.worktreeId] = m.upTo; return null }
      if (method === 'stack.down') { m.state[params.worktreeId] = 'stopped'; return m.downCode }
      if (method === 'stack.usage') return m.usage
      return null
    }
  }
  return m
}
/** A StackSlots that records what the handler asked */
function fakeSlots(claims = true) {
  const s = { log: [], claim: (q) => (s.log.push(['claim', q]), claims), record: (x) => s.log.push(['record', x.worktreeId]), release: () => s.log.push(['release']), forget: (id) => s.log.push(['forget', id]), starting: () => s.log.push(['starting']), stopLeft: () => false }
  return s
}
const ctxFor = (m, config = {}, extra = {}) => ({
  project: PROJECT, run: { id: 'run1', workflowId: 'w1', workflowName: 'Ship', subject: { repositoryId: 'r1', worktreeId: 'wt1' }, steps: [] },
  node: { id: 'stack1', kind: 'action.startStack', position: { x: 0, y: 0 }, config }, values: {}, env: m.env, signal: new AbortController().signal, ...extra
})

test('Start stack: a free slot starts the stack, records it, releases the turn and waits until running', async () => {
  const m = fakeStacks()
  m.upTo = 'starting'
  m.onSleep = () => { m.state.wt1 = 'running' }
  const stacks = fakeSlots()
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, {}, { stacks }))
  assert.equal(r.port, 'next')
  assert.deepEqual(r.outputs, { slug: 'wt1', port: 4100, appUrl: 'http://wt1.localhost:4100', apiUrl: 'http://localhost:4101', state: 'running', started: true })
  assert.deepEqual(stacks.log.map((e) => e[0]), ['claim', 'starting', 'record', 'release'])
  assert.deepEqual(m.calls, ['stack.status', 'stack.usage', 'stack.up', 'stack.status', 'stack.status'])
})

test('Start stack: no free slot waits (stackSlot, queued at the step start, default 60 min)', async () => {
  const m = fakeStacks()
  m.usage = { running: 1, max: 1 }
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, {}, { stacks: fakeSlots() }))
  assert.deepEqual(r.wait, { kind: 'stackSlot', queuedAt: 1000, timeoutAt: 1000 + 60 * 60_000 })
  assert.ok(!m.calls.includes('stack.up'))
})

test('Start stack: not its turn waits without looking', async () => {
  const m = fakeStacks()
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, { timeoutMinutes: 5 }, { stacks: fakeSlots(false) }))
  assert.equal(r.wait.kind, 'stackSlot')
  assert.equal(r.wait.timeoutAt, 1000 + 5 * 60_000)
  assert.deepEqual(m.calls, ['stack.status'])
})

test('Start stack: a stack already up succeeds at once, started false, nothing recorded', async () => {
  const m = fakeStacks()
  m.state.wt1 = 'running'
  const stacks = fakeSlots()
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, {}, { stacks }))
  assert.equal(r.outputs.started, false)
  assert.deepEqual(stacks.log, [])
})

test('Start stack: keepRunning starts it without recording it; waitUntilRunning false goes on while starting', async () => {
  const m = fakeStacks()
  m.upTo = 'starting'
  const stacks = fakeSlots()
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, { keepRunning: true, waitUntilRunning: false }, { stacks }))
  assert.equal(r.outputs.state, 'starting')
  assert.deepEqual(stacks.log.map((e) => e[0]), ['claim', 'starting', 'release'])
})

test('Start stack: fails without stack.sh, when up ends without containers, after its running limit, without slots', async () => {
  const m = fakeStacks()
  await assert.rejects(NODE_HANDLERS['action.startStack'].run({ ...ctxFor(m, {}, { stacks: fakeSlots() }), run: { id: 'run1', workflowId: 'w1', workflowName: 'Ship', subject: { repositoryId: 'r1', worktreeId: 'nostack' }, steps: [] } }), /no docker\/stack\/stack.sh/)
  m.state.wt1 = 'stopped'
  m.upTo = 'starting'
  m.onSleep = () => { m.state.wt1 = 'stopped' }
  await assert.rejects(NODE_HANDLERS['action.startStack'].run(ctxFor(m, {}, { stacks: fakeSlots() })), /stopped before it was running/)
  m.state.wt1 = 'stopped'
  m.onSleep = null
  await assert.rejects(NODE_HANDLERS['action.startStack'].run(ctxFor(m, { runningTimeoutMinutes: 1 }, { stacks: fakeSlots() })), /wasn't running within 1 minute/)
  m.state.wt1 = 'stopped'
  await assert.rejects(NODE_HANDLERS['action.startStack'].run(ctxFor(m, {})), /can't start dev stacks from a workflow/)
})

test('Start stack: a stack still stopping waits in line (its stop ending looks again), without taking a turn', async () => {
  const m = fakeStacks()
  m.state.wt1 = 'stopping'
  const stacks = fakeSlots()
  const r = await NODE_HANDLERS['action.startStack'].run(ctxFor(m, { timeoutMinutes: 5 }, { stacks }))
  assert.deepEqual(r.wait, { kind: 'stackSlot', queuedAt: 1000, timeoutAt: 1000 + 5 * 60_000 })
  assert.deepEqual(stacks.log, [])
  assert.deepEqual(m.calls, ['stack.status'])
})

test('Start stack: its time limit fails it', () => {
  assert.throws(() => NODE_HANDLERS['action.startStack'].resume(ctxFor(fakeStacks(), { timeoutMinutes: 2 }), { kind: 'timeout' }), /no dev stack slot was free within 2 minutes/)
})

test('Stop stack: stops a running stack and forgets it; a stopped one succeeds; a non-zero exit fails', async () => {
  const m = fakeStacks()
  m.state.wt1 = 'running'
  const stacks = fakeSlots()
  const stop = (extra) => NODE_HANDLERS['action.stopStack'].run({ ...ctxFor(m, {}, extra), node: { id: 'stop1', kind: 'action.stopStack', position: { x: 0, y: 0 }, config: {} } })
  assert.deepEqual((await stop({ stacks })).outputs, { wasRunning: true })
  assert.deepEqual(stacks.log, [['forget', 'wt1']])
  assert.deepEqual((await stop({ stacks })).outputs, { wasRunning: false })
  m.state.wt1 = 'running'
  m.downCode = 3
  await assert.rejects(stop({ stacks }), /stack.sh down exited with code 3/)
})

test('Stop stack: a stack still stopping is as good as stopped: no stack.down, wasRunning true', async () => {
  const m = fakeStacks()
  m.state.wt1 = 'stopping'
  const stacks = fakeSlots()
  const r = await NODE_HANDLERS['action.stopStack'].run({ ...ctxFor(m, {}, { stacks }), node: { id: 'stop1', kind: 'action.stopStack', position: { x: 0, y: 0 }, config: {} } })
  assert.deepEqual(r.outputs, { wasRunning: true })
  assert.deepEqual(m.calls, ['stack.status'])
  assert.deepEqual(stacks.log, [['forget', 'wt1']])
})

test('Start stack: without waitUntilRunning, a stack that stopped at once after stack.up fails the step', async () => {
  const m = fakeStacks()
  m.upTo = 'stopped'
  await assert.rejects(NODE_HANDLERS['action.startStack'].run(ctxFor(m, { waitUntilRunning: false }, { stacks: fakeSlots() })), /the stack stopped before it was running/)
})

// ——— the engine: the stackSlot queue, the run's stacks and their stop when it ends ———

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfstacks-')); dirs.push(d); return d }

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
/** A Request decision: the run waits there until it is answered (ok goes on, no ends) */
const ask = (id = 'ask') => node(id, 'decide.request', { question: 'Go on?', options: [{ key: 'ok', label: 'OK' }, { key: 'no', label: 'No' }] })
/** trigger → steps in a line → end */
const line = (steps, over = {}) => {
  const nodes = [node('t', 'trigger.manual'), ...steps, node('end', 'logic.end')]
  const edges = []
  nodes.slice(0, -1).forEach((n, i) => {
    const to = nodes[i + 1].id
    if (n.kind === 'decide.request') edges.push(edge(n.id, 'ok', to), edge(n.id, 'no', 'end'))
    else edges.push(edge(n.id, 'next', to))
  })
  return { id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'parallel' }, createdAt: 0, updatedAt: 0, ...over }
}
/** The workflow most tests run: start the stack (going on while it starts), then wait on a decision holding it */
const HOLD = (over = {}) => line([node('stack', 'action.startStack', { waitUntilRunning: false }), ask()], over)

/** Lets pending promises (looks, loops, stops) run */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }
/** Waits, a few hundred turns at most, for `fn()` to be true */
const until = async (fn, what) => {
  for (let i = 0; i < 500; i++) {
    if (fn()) return
    await new Promise((r) => setImmediate(r))
  }
  assert.fail(`never: ${what}`)
}

/**
 * One project p1, repository r1 with worktrees wt1 (/x, branch x), wt2 (/y, y) and wt3 (/z, z); settings.maxRunningStacks
 * `opts.max` (default 1; undefined: none). `m` is the fake machine: `m.state` worktreeId → its stack's state ('starting' after stack.up),
 * `m.calls` [method, worktreeId] of every stack call, stack.usage counted from m.state and the project's setting.
 * `m.upGate` / `m.downGate`, when set, are promises stack.up / stack.down wait for; `m.sleepGate`, Start stack's waits while it waits
 * for the stack to run (`m.sleeps` counts them); `m.usageGate(n)` may return one the n-th
 * stack.usage waits for; `m.usageThrows` makes stack.usage throw. Promote / Return: main1 (/repo) is the main checkout,
 * `m.main` its branch; a return adds worktree <branch>-back and waits for `m.demoteGate` when set.
 */
function engineSetup(workflows, opts = {}) {
  const max = 'max' in opts ? opts.max : 1
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', globalSessions: [], workflows,
    settings: max === undefined ? {} : { maxRunningStacks: max },
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ ...row('main1', 'main'), path: '/repo', isMain: true }, row('wt1', 'x'), row('wt2', 'y'), row('wt3', 'z')] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const runs = new WorkflowRunStore(tempDir())
  let clock = 1_000
  const timers = []
  const m = { state: {}, calls: [], upGate: null, downGate: null, downCode: 0, usageThrows: null, usageGate: null, usages: 0, sleepGate: null, sleeps: 0, main: 'main', demoteGate: null, demotes: 0 }
  const status = (id) => {
    const st = m.state[id] ?? 'stopped'
    return { available: true, slug: id, port: 4100, containers: st === 'running' ? 1 : 0, upRunning: st === 'starting' || st === 'running', stopping: st === 'stopping', hasAdmin: false, created: true }
  }
  const env = {
    branchState: async () => 'none',
    now: () => clock,
    sleep: async () => {
      m.sleeps++
      if (m.sleepGate) await m.sleepGate
      clock += 3000
    },
    call: async (_p, method, params) => {
      m.calls.push([method, params.worktreeId])
      if (method === 'stack.status') return status(params.worktreeId)
      if (method === 'stack.up') {
        if (m.upGate) await m.upGate
        m.state[params.worktreeId] = 'starting'
        return null
      }
      if (method === 'stack.down') {
        if (m.downGate) await m.downGate
        m.state[params.worktreeId] = 'stopped'
        return m.downCode
      }
      if (method === 'stack.usage') {
        m.usages++
        const gate = m.usageGate?.(m.usages)
        if (gate) await gate
        if (m.usageThrows) throw new Error(m.usageThrows)
        const limit = projects.require('p1').settings.maxRunningStacks
        return { running: Object.values(m.state).filter((x) => x === 'starting' || x === 'running').length, max: typeof limit === 'number' ? limit : null }
      }
      return null
    },
    startSession: () => 's1',
    // Promote / Return (W6b): main1 takes the branch; the return puts it in a new worktree <branch>-back
    primaryFree: async () => m.main === 'main',
    promote: async (_p, worktreeId) => {
      m.main = projects.require('p1').repositories[0].worktrees.find((w) => w.id === worktreeId).branch
      return { mainWorktreeId: 'main1', branch: m.main, moved: [], notes: [], ignoredCount: 0 }
    },
    demote: async (_p, _r, branch) => {
      if (m.demoteGate) await m.demoteGate
      projects.apply('p1', (d) => { d.repositories[0].worktrees.push(row(`${branch}-back`, branch)) })
      m.main = 'main'
      m.demotes++
      return { worktreeId: `${branch}-back`, path: `/${branch}-back`, moved: [], notes: [] }
    },
    sessionStatus: () => ({ status: 'done', running: true }),
    shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false })
  }
  let ids = 0
  const logs = []
  const make = () => new WorkflowEngine({
    projects, runs, env, handlers: NODE_HANDLERS, newId: () => `run${++ids}`, log: (msg) => logs.push(msg),
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  })
  const s = { engine: make(), projects, runs, m, logs, timers }
  /** Moves the clock on and runs every due timer that is still set */
  s.tick = async (ms) => {
    clock += ms
    for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() }
    await settle()
  }
  s.make = make
  s.restart = () => { s.engine.stop(); s.engine = make(); s.engine.recover() }
  s.run = (id) => runs.get('p1', id)
  s.start = (worktreeId = 'wt1') => s.engine.start('p1', 'w1', { subject: { repositoryId: 'r1', worktreeId }, inputs: {}, by: 'user' }).id
  s.answer = (id, key = 'ok') => s.engine.answer('p1', id, s.run(id).steps.at(-1).nodeId, s.run(id).steps.length - 1, key, 'desktop')
  /** The worktrees stack.down ran for, in order */
  s.downs = () => m.calls.filter(([method]) => method === 'stack.down').map(([, id]) => id)
  return s
}
/** The run waits on its Request decision (its Start stack is done) */
const onAsk = (s, id) => s.run(id).wait?.kind === 'decision'
const inLine = (s, id) => s.run(id).status === 'waiting' && s.run(id).wait?.kind === 'stackSlot'

test('engine: limit 1: the second run waits for a slot (Waiting), and goes once the first run ends and stops its stack', async () => {
  const s = engineSetup([HOLD()])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  assert.equal(s.m.state.wt1, 'starting')
  assert.deepEqual(s.run(a).stacks, [{ worktreeId: 'wt1', branch: 'x', at: 1000 }])
  const st = s.run(a).steps.find((x) => x.nodeId === 'stack')
  assert.deepEqual([st.status, st.outputs.started, st.outputs.state], ['succeeded', true, 'starting'])
  const b = s.start('wt2')
  await until(() => inLine(s, b), 'run2 in line')
  assert.equal(s.run(b).status, 'waiting')
  assert.deepEqual(s.run(b).wait, { kind: 'stackSlot', queuedAt: 1000, timeoutAt: 1000 + 60 * 60_000 })
  assert.equal(s.run(b).steps.at(-1).status, 'waiting')
  assert.equal(s.m.state.wt2, undefined)
  s.answer(a, 'no')
  const ended = await s.engine.settled('p1', a)
  assert.equal(ended.status, 'succeeded')
  assert.deepEqual(s.downs(), ['wt1'])
  assert.deepEqual(ended.notes, ['Stopped the dev stack of x'])
  assert.equal(ended.stacks, undefined)
  await until(() => onAsk(s, b), 'run2 woken, on its ask')
  assert.equal(s.m.state.wt2, 'starting')
  assert.equal(s.run(b).steps.filter((x) => x.nodeId === 'stack').length, 1, 'one step record')
  assert.deepEqual(s.run(b).stacks, [{ worktreeId: 'wt2', branch: 'y', at: 1000 }])
})

test('engine: first come first served: three runs, limit 1, they start in the order they queued', async () => {
  const s = engineSetup([HOLD()])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  await s.tick(1000)
  const b = s.start('wt2')
  await until(() => inLine(s, b), 'run2 in line')
  await s.tick(1000)
  const c = s.start('wt3')
  await until(() => inLine(s, c), 'run3 in line')
  assert.deepEqual([s.run(b).wait.queuedAt, s.run(c).wait.queuedAt], [2000, 3000])
  s.answer(a, 'no')
  await until(() => onAsk(s, b), 'run2 goes first')
  assert.ok(inLine(s, c), 'run3 still in line')
  assert.equal(s.m.state.wt3, undefined)
  s.answer(b, 'no')
  await until(() => onAsk(s, c), 'run3 goes next')
  assert.deepEqual(s.downs(), ['wt1', 'wt2'])
  assert.deepEqual(s.m.calls.filter(([method]) => method === 'stack.up').map(([, id]) => id), ['wt1', 'wt2', 'wt3'])
})

test('engine: two runs claim at once with one slot: only one starts', async () => {
  const s = engineSetup([HOLD()])
  const a = s.start('wt1')
  const b = s.start('wt2')
  await settle()
  await until(() => [a, b].every((id) => onAsk(s, id) || inLine(s, id)), 'both settled')
  const started = [a, b].filter((id) => onAsk(s, id))
  assert.equal(started.length, 1)
  assert.equal(Object.values(s.m.state).filter((x) => x === 'starting').length, 1)
  assert.equal(s.m.calls.filter(([method]) => method === 'stack.up').length, 1)
})

test('engine: no limit: no run waits', async () => {
  const s = engineSetup([HOLD()], { max: undefined })
  // Every wait any run stores
  const waits = []
  const save = s.runs.save.bind(s.runs)
  s.runs.save = (run) => { if (run.wait?.kind === 'stackSlot') waits.push(run.id); return save(run) }
  for (const w of ['wt1', 'wt2']) {
    const id = s.start(w)
    await until(() => onAsk(s, id), `the run on ${w} on its ask`)
  }
  assert.deepEqual(waits, [], 'one after the other: none waits')
  // Started in the same tick: the turn is one run's at a time (a moment in line), but all start
  s.m.state = {}
  const ids = ['wt1', 'wt2', 'wt3'].map((w) => s.start(w))
  await until(() => ids.every((id) => onAsk(s, id)), 'all three on their ask')
  assert.deepEqual(s.m.state, { wt1: 'starting', wt2: 'starting', wt3: 'starting' })
})

test('engine: a slot freed by hand is seen by the poll', async () => {
  const s = engineSetup([HOLD()])
  s.m.state.wt3 = 'running'
  const a = s.start('wt1')
  await until(() => inLine(s, a), 'run1 in line')
  await s.tick(QUEUE_POLL_MS)
  assert.ok(inLine(s, a), 'still no slot')
  s.m.state.wt3 = 'stopped'
  await s.tick(QUEUE_POLL_MS)
  await until(() => onAsk(s, a), 'run1 started after the poll')
  assert.equal(s.m.state.wt1, 'starting')
})

test('engine: Stop stack frees the slot at once and the run no longer stops it at its end', async () => {
  const s = engineSetup([line([node('stack', 'action.startStack', { waitUntilRunning: false }), node('stop', 'action.stopStack'), ask()])])
  const a = s.start('wt1')
  const b = s.start('wt2')
  await until(() => onAsk(s, a), 'run1 started and stopped its stack')
  assert.deepEqual(s.run(a).steps.find((x) => x.nodeId === 'stop').outputs, { wasRunning: true })
  assert.equal(s.run(a).stacks, undefined)
  // run2 went once run1's stop freed the slot, while run1 still runs
  await until(() => s.run(b).steps.some((x) => x.nodeId === 'stop'), 'run2 started its stack')
  assert.equal(s.run(a).status, 'waiting')
  await until(() => onAsk(s, b), 'run2 on its ask')
  assert.deepEqual(s.downs(), ['wt1', 'wt2'])
  s.answer(a, 'no')
  const ended = await s.engine.settled('p1', a)
  assert.equal(ended.notes, undefined)
  assert.equal(s.downs().filter((id) => id === 'wt1').length, 1, 'no stop at its end')
})

test('engine: keepRunning: the run ends without stopping the stack', async () => {
  const s = engineSetup([line([node('stack', 'action.startStack', { waitUntilRunning: false, keepRunning: true }), ask()])])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  assert.equal(s.run(a).stacks, undefined)
  s.answer(a, 'no')
  const ended = await s.engine.settled('p1', a)
  assert.equal(ended.status, 'succeeded')
  assert.deepEqual(s.downs(), [])
  assert.equal(s.m.state.wt1, 'starting', 'it keeps its slot')
  assert.equal(ended.notes, undefined)
})

test('engine: a waiting run cancelled leaves the line; the next one goes', async () => {
  const s = engineSetup([HOLD()])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  await s.tick(1000)
  const b = s.start('wt2')
  await until(() => inLine(s, b), 'run2 in line')
  await s.tick(1000)
  const c = s.start('wt3')
  await until(() => inLine(s, c), 'run3 in line')
  assert.equal(queuePosition(s.run(c), s.runs.active()), 2)
  s.engine.cancel('p1', b)
  assert.equal(s.run(b).status, 'cancelled')
  assert.equal(s.run(b).steps.at(-1).status, 'cancelled')
  assert.equal(queuePosition(s.run(c), s.runs.active()), 1)
  s.answer(a, 'no')
  await until(() => onAsk(s, c), 'run3 goes')
  assert.equal(s.m.state.wt2, undefined, 'the cancelled run never started')
  assert.deepEqual(s.downs(), ['wt1'], 'the cancelled run stops nothing')
})

test('engine: a slot wait times out: the step fails with the time limit', async () => {
  const s = engineSetup([line([node('stack', 'action.startStack', { waitUntilRunning: false, timeoutMinutes: 1 }), ask()])])
  s.m.state.wt3 = 'running'
  const a = s.start('wt1')
  await until(() => inLine(s, a), 'run1 in line')
  await s.tick(60_000)
  const run = await s.engine.settled('p1', a)
  assert.equal(run.status, 'failed')
  assert.match(run.error, /no dev stack slot was free within 1 minute$/)
  assert.equal(run.steps.at(-1).status, 'failed')
  assert.equal(s.m.state.wt1, undefined)
  assert.deepEqual(s.downs(), [])
})

test('engine: a cancel while stack.up runs stops the stack once the step returns', async () => {
  const s = engineSetup([HOLD()])
  let open
  s.m.upGate = new Promise((r) => { open = r })
  const a = s.start('wt1')
  await until(() => s.m.calls.some(([method]) => method === 'stack.up'), 'stack.up began')
  assert.deepEqual(s.run(a).stacks?.map((x) => x.worktreeId), ['wt1'], 'recorded before stack.up')
  // A second run looks for a slot meanwhile: the turn is still run1's (its stack.up hasn't returned)
  const b = s.start('wt2')
  s.engine.cancel('p1', a)
  await settle()
  assert.ok(inLine(s, b), 'run2 waits while run1 still starts its stack')
  assert.deepEqual(s.downs(), [], 'not stopped while stack.up runs')
  const settled = s.engine.settled('p1', a)
  open()
  const run = await settled
  assert.equal(run.status, 'cancelled')
  assert.deepEqual(s.downs(), ['wt1'])
  assert.deepEqual(run.notes, ['Stopped the dev stack of x'])
  assert.equal(run.stacks, undefined)
  await until(() => onAsk(s, b), 'run2 goes once run1 stopped its stack')
})

test('engine: a cancel while Stop stack runs: the run stays cancelled and its stack is stopped once', async () => {
  const s = engineSetup([line([node('stack', 'action.startStack', { waitUntilRunning: false }), node('stop', 'action.stopStack'), ask()])])
  let open
  s.m.downGate = new Promise((r) => { open = r })
  const a = s.start('wt1')
  await until(() => s.m.calls.some(([method]) => method === 'stack.down'), 'Stop stack began')
  s.engine.cancel('p1', a)
  await settle()
  assert.deepEqual(s.downs(), ['wt1'], 'the run end leaves the stop to the step in flight')
  const settled = s.engine.settled('p1', a)
  open()
  const run = await settled
  // The step's forget went to the stored ended run, not over it
  assert.equal(run.status, 'cancelled')
  assert.equal(s.run(a).status, 'cancelled')
  assert.equal(run.stacks, undefined)
  assert.equal(run.notes, undefined)
  assert.deepEqual(s.downs(), ['wt1'])
})

test('engine: settled() resolves after the stacks are stopped', async () => {
  const s = engineSetup([HOLD()])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  let open
  s.m.downGate = new Promise((r) => { open = r })
  s.answer(a, 'no')
  let done = null
  s.engine.settled('p1', a).then((r) => { done = r })
  await settle()
  assert.equal(done, null, 'not settled while stack.down runs')
  assert.equal(s.run(a).status, 'succeeded')
  assert.deepEqual(s.run(a).stacks?.map((x) => x.worktreeId), ['wt1'])
  // settled() asked now waits too
  let late = null
  s.engine.settled('p1', a).then((r) => { late = r })
  open()
  await until(() => done !== null && late !== null, 'settled')
  assert.equal(done.stacks, undefined)
  assert.deepEqual(done.notes, ['Stopped the dev stack of x'])
  assert.deepEqual(late.notes, ['Stopped the dev stack of x'])
})

test('engine: a failed stop is noted and the stack dropped', async () => {
  const s = engineSetup([HOLD()])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  s.m.downCode = 2
  s.answer(a, 'no')
  const run = await s.engine.settled('p1', a)
  assert.deepEqual(run.notes, ["Couldn't stop the dev stack of x: stack.sh down exited with code 2"])
  assert.equal(run.stacks, undefined)
})

test('engine: recovery: an ended run that still lists stacks stops them; a running Start stack is interrupted and its stack stopped', async () => {
  const s = engineSetup([HOLD()], { max: undefined })
  const a = s.start('wt1')
  const b = s.start('wt2')
  await until(() => onAsk(s, a) && onAsk(s, b), 'both on their ask')
  s.engine.stop()
  // The server stopped while it stopped run1's stacks: the store has it ended, still listing them
  const ended = s.run(a)
  Object.assign(ended, { status: 'failed', endedAt: 2_000, stacks: [{ worktreeId: 'wt1', branch: 'x', at: 1 }] })
  delete ended.wait
  s.runs.save(ended)
  // ...and run2 in its Start stack (its stack.up may have begun)
  const running = s.run(b)
  running.status = 'running'
  delete running.wait
  running.steps = running.steps.filter((x) => x.nodeId !== 'ask')
  Object.assign(running.steps.at(-1), { status: 'running' })
  delete running.steps.at(-1).port
  delete running.steps.at(-1).endedAt
  s.runs.save(running)
  s.restart()
  await until(() => s.run(a).notes?.length === 1 && s.run(b).notes?.length === 1, 'both stopped on recovery')
  assert.deepEqual([s.run(a).status, s.run(a).notes, s.run(a).stacks], ['failed', ['Stopped the dev stack of x'], undefined])
  assert.deepEqual([s.run(b).status, s.run(b).error, s.run(b).steps.at(-1).status], ['failed', 'stack: the server stopped during this step', 'interrupted'])
  assert.deepEqual([s.run(b).notes, s.run(b).stacks], [['Stopped the dev stack of y'], undefined])
  assert.deepEqual(s.downs().sort(), ['wt1', 'wt2'])
})

test('engine: a waiting run after a restart is armed again and goes when a slot frees', async () => {
  const s = engineSetup([HOLD()])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  const b = s.start('wt2')
  await until(() => inLine(s, b), 'run2 in line')
  s.restart()
  await settle()
  assert.ok(inLine(s, b), 'still in line after the restart')
  s.answer(a, 'no')
  await until(() => onAsk(s, b), 'run2 goes once run1 stopped its stack')
  assert.deepEqual(s.downs(), ['wt1'])
  assert.equal(s.m.state.wt2, 'starting')
})

test('engine: queuePosition counts the stackSlot line; engine.stackUsage is the last look', async () => {
  const s = engineSetup([HOLD()])
  assert.equal(s.engine.stackUsage('p1'), undefined, 'no look yet')
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  await s.tick(1000)
  const b = s.start('wt2')
  await until(() => inLine(s, b), 'run2 in line')
  await s.tick(1000)
  const c = s.start('wt3')
  await until(() => inLine(s, c), 'run3 in line')
  const active = s.runs.active()
  assert.deepEqual([queuePosition(s.run(a), active), queuePosition(s.run(b), active), queuePosition(s.run(c), active)], [undefined, 1, 2])
  await s.tick(QUEUE_POLL_MS)
  assert.deepEqual(s.engine.stackUsage('p1'), { running: 1, max: 1 })
  assert.equal(s.engine.stackUsage('p2'), undefined)
})

test('engine: a stack.usage that throws is "no slot", logged once', async () => {
  const s = engineSetup([HOLD()])
  s.m.usageThrows = 'docker is not running'
  const a = s.start('wt1')
  await until(() => inLine(s, a), 'run1 in line')
  await s.tick(QUEUE_POLL_MS)
  await s.tick(QUEUE_POLL_MS)
  assert.ok(inLine(s, a), 'still in line')
  const logged = () => s.logs.filter((l) => l.includes("couldn't count project p1's dev stacks"))
  assert.equal(logged().length, 1)
  assert.match(logged()[0], /docker is not running/)
  s.m.usageThrows = null
  await s.tick(QUEUE_POLL_MS)
  await until(() => onAsk(s, a), 'run1 goes once a look works')
  assert.equal(logged().length, 1)
})

test('engine: a queued run of the workflow starts only once the ended run has stopped its stacks', async () => {
  const s = engineSetup([HOLD({ settings: { concurrency: 'queue' } })])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  const b = s.start('wt1')
  assert.equal(s.run(b).status, 'queued')
  let open
  s.m.downGate = new Promise((r) => { open = r })
  const looks = () => s.m.calls.filter(([method, id]) => method === 'stack.status' && id === 'wt1').length
  s.answer(a, 'no')
  await settle()
  // run1's end looked at its stack (before its stack.down): run2 hasn't since
  const before = looks()
  await settle()
  assert.equal(s.run(a).status, 'succeeded')
  assert.equal(s.run(b).status, 'queued', 'not while the stack stops')
  assert.equal(looks(), before, 'run2 has not looked at the stack')
  open()
  await until(() => onAsk(s, b), 'run2 on its ask')
  const st = s.run(b).steps.find((x) => x.nodeId === 'stack')
  assert.equal(st.outputs.started, true, 'run2 started the stack itself')
  assert.deepEqual(s.run(b).stacks?.map((x) => x.worktreeId), ['wt1'])
})

test('engine: a cancel while Start stack looks at the usage releases the turn at once', async () => {
  const s = engineSetup([HOLD()])
  let open
  s.m.usageGate = (n) => (n === 1 ? new Promise((r) => { open = r }) : undefined)
  const a = s.start('wt1')
  await until(() => s.m.usages === 1, "run1's usage look began")
  const b = s.start('wt2')
  await until(() => inLine(s, b), 'run2 in line behind run1')
  s.engine.cancel('p1', a)
  await until(() => onAsk(s, b), 'run2 got the turn and started, the gate still held')
  assert.equal(s.m.state.wt2, 'starting')
  open()
  await s.engine.settled('p1', a)
  assert.equal(s.run(a).status, 'cancelled')
  assert.equal(s.m.state.wt1, undefined, 'run1 never started its stack')
  assert.equal(s.run(a).steps.find((x) => x.nodeId === 'stack').stackStartingAt, undefined)
  assert.deepEqual(s.downs(), [])
})

test('engine: Start stack stamps stackStartingAt right before stack.up', async () => {
  const s = engineSetup([HOLD()])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  assert.equal(s.run(a).steps.find((x) => x.nodeId === 'stack').stackStartingAt, 1000)
})

test('engine: recovery: a Start stack running without stackStartingAt goes back in line where it was', async () => {
  const s = engineSetup([line([node('stack', 'action.startStack', { waitUntilRunning: false, timeoutMinutes: 5 }), ask()])])
  s.m.state.wt3 = 'running'
  const a = s.start('wt1')
  await until(() => inLine(s, a), 'run1 in line')
  s.engine.stop()
  // The server stopped while the step looked: stored running, nothing started
  const stored = s.run(a)
  stored.status = 'running'
  delete stored.wait
  stored.steps.at(-1).status = 'running'
  s.runs.save(stored)
  s.restart()
  await settle()
  assert.ok(inLine(s, a), 'back in line')
  assert.deepEqual(s.run(a).wait, { kind: 'stackSlot', queuedAt: 1000, timeoutAt: 1000 + 5 * 60_000 })
  assert.equal(s.run(a).steps.at(-1).status, 'waiting')
  assert.equal(s.run(a).steps.filter((x) => x.nodeId === 'stack').length, 1)
  s.m.state.wt3 = 'stopped'
  await s.tick(QUEUE_POLL_MS)
  await until(() => onAsk(s, a), 'run1 goes once a slot frees')
  assert.equal(s.m.state.wt1, 'starting')
  assert.deepEqual(s.downs(), [])
})

test('engine: recovery: a Start stack running with stackStartingAt is interrupted and its stack stopped', async () => {
  const s = engineSetup([line([node('stack', 'action.startStack'), ask()])])
  let open
  s.m.upGate = new Promise((r) => { open = r })
  const a = s.start('wt1')
  await until(() => s.m.calls.some(([method]) => method === 'stack.up'), 'stack.up began')
  assert.equal(s.run(a).steps.at(-1).stackStartingAt, 1000)
  s.restart()
  open()
  await until(() => s.run(a).notes?.length === 1, 'stopped on recovery')
  assert.deepEqual([s.run(a).status, s.run(a).error, s.run(a).steps.at(-1).status], ['failed', 'stack: the server stopped during this step', 'interrupted'])
  assert.deepEqual([s.run(a).notes, s.run(a).stacks], [['Stopped the dev stack of x'], undefined])
  assert.deepEqual(s.downs(), ['wt1'])
})

test('engine: settled() asked before a cancel during stack.up waits until the stack is stopped', async () => {
  const s = engineSetup([HOLD()])
  let open
  s.m.upGate = new Promise((r) => { open = r })
  const a = s.start('wt1')
  await until(() => s.m.calls.some(([method]) => method === 'stack.up'), 'stack.up began')
  let done = null
  s.engine.settled('p1', a).then((r) => { done = r })
  s.engine.cancel('p1', a)
  await settle()
  assert.equal(done, null, 'not settled while stack.up runs')
  open()
  await until(() => done !== null, 'settled')
  assert.equal(done.status, 'cancelled')
  assert.equal(done.stacks, undefined)
  assert.deepEqual(done.notes, ['Stopped the dev stack of x'])
  assert.deepEqual(s.downs(), ['wt1'])
})

test('engine: a run holding a main checkout and a stack ends: both go back, settled waits for both, the queued run after both', async () => {
  const s = engineSetup([line([node('stack', 'action.startStack', { waitUntilRunning: false }), node('pr', 'action.promote'), ask()], { settings: { concurrency: 'queue' } })])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask, holding both')
  assert.equal(s.run(a).primary.branch, 'x')
  assert.deepEqual(s.run(a).stacks.map((x) => x.worktreeId), ['wt1'])
  const b = s.start('wt1')
  assert.equal(s.run(b).status, 'queued')
  let openDown
  let openDemote
  s.m.downGate = new Promise((r) => { openDown = r })
  s.m.demoteGate = new Promise((r) => { openDemote = r })
  s.answer(a, 'no')
  let done = null
  s.engine.settled('p1', a).then((r) => { done = r })
  await settle()
  assert.equal(done, null)
  assert.equal(s.run(b).status, 'queued')
  openDemote()
  await until(() => s.m.demotes === 1, 'returned')
  await settle()
  assert.equal(done, null, 'still stopping the stack')
  assert.equal(s.run(b).status, 'queued', 'not before the stack is stopped')
  openDown()
  await until(() => done !== null, 'settled')
  assert.equal(done.primary, undefined)
  assert.equal(done.stacks, undefined)
  assert.deepEqual([...done.notes].sort(), ['Returned x from the main checkout to /x-back', 'Stopped the dev stack of x'])
  await until(() => onAsk(s, b), 'the queued run goes after both')
  assert.equal(s.run(b).steps.find((x) => x.nodeId === 'stack').outputs.started, true)
})

test('engine: a run in line whose own stack is up needs no slot: a restart during Start stack\'s wait until running', async () => {
  const s = engineSetup([line([node('stack', 'action.startStack'), ask()])])
  // Its stack is already starting (someone else started it): that is the project's one slot
  s.m.state.wt1 = 'starting'
  let open
  s.m.sleepGate = new Promise((r) => { open = r })
  const a = s.start('wt1')
  await until(() => s.m.sleeps === 1, 'waiting until it runs')
  // The server stops during the wait; the stack runs by the time it is back
  s.m.sleepGate = null
  s.m.state.wt1 = 'running'
  s.restart()
  await until(() => onAsk(s, a), 'woken without a slot, on its ask')
  const st = s.run(a).steps.find((x) => x.nodeId === 'stack')
  assert.deepEqual([st.status, st.outputs.started, st.outputs.state], ['succeeded', false, 'running'])
  assert.equal(s.run(a).stacks, undefined)
  assert.deepEqual(s.m.calls.filter(([method]) => method === 'stack.up'), [])
  open()
})

test('engine: a run in line whose stack is started by hand goes at the next poll; the first in line still waits', async () => {
  const s = engineSetup([HOLD()])
  s.m.state.wt3 = 'running'
  const a = s.start('wt1')
  await until(() => inLine(s, a), 'run1 in line')
  await s.tick(1000)
  const b = s.start('wt2')
  await until(() => inLine(s, b), 'run2 in line')
  s.m.state.wt2 = 'starting'
  await s.tick(QUEUE_POLL_MS)
  await until(() => onAsk(s, b), 'run2 goes with its own stack')
  assert.equal(s.run(b).steps.find((x) => x.nodeId === 'stack').outputs.started, false)
  assert.ok(inLine(s, a), 'run1 still waits for a slot')
  assert.deepEqual(s.m.calls.filter(([method]) => method === 'stack.up'), [])
})

test('engine: one failing status look doesn\'t keep the others in line', async () => {
  const s = engineSetup([HOLD()])
  s.m.state.wt3 = 'running'
  const a = s.start('wt1')
  await until(() => inLine(s, a), 'run1 in line')
  await s.tick(1000)
  const b = s.start('wt2')
  await until(() => inLine(s, b), 'run2 in line')
  const call = s.engine.deps.env.call
  s.engine.deps.env.call = async (p, method, params, reason) => {
    if (method === 'stack.status' && params.worktreeId === 'wt1') throw new Error('docker hiccup')
    return call(p, method, params, reason)
  }
  s.m.state.wt2 = 'running'
  await s.tick(QUEUE_POLL_MS)
  await until(() => onAsk(s, b), 'run2 goes')
  assert.ok(inLine(s, a))
})

test('engine: a run that ends while its stack is stopping notes it stopped, without stack.down', async () => {
  const s = engineSetup([HOLD()])
  const a = s.start('wt1')
  await until(() => onAsk(s, a), 'run1 on its ask')
  s.m.state.wt1 = 'stopping'
  s.answer(a, 'no')
  const run = await s.engine.settled('p1', a)
  assert.deepEqual(run.notes, ['Stopped the dev stack of x'])
  assert.equal(run.stacks, undefined)
  assert.deepEqual(s.downs(), [])
})

test('engine: onStackChange looks at the project\'s stack queue at once', async () => {
  const s = engineSetup([HOLD()])
  s.m.state.wt3 = 'running'
  const a = s.start('wt1')
  await until(() => inLine(s, a), 'run1 in line')
  s.m.state.wt3 = 'stopped'
  await s.engine.onStackChange('p1')
  await until(() => onAsk(s, a), 'run1 goes without a poll')
})

test('engine: Run workflow: a parent waiting on a child goes on only once the child has stopped its stacks', async () => {
  const parent = line([node('run1', 'action.runWorkflow', { workflowId: 'w2', wait: true }), ask('after')])
  const s = engineSetup([parent, HOLD({ id: 'w2', name: 'Child' })])
  const p = s.start('wt1')
  await until(() => s.run(p).wait?.kind === 'run', 'the parent waits on its child')
  const c = s.run(p).wait.runId
  await until(() => onAsk(s, c), 'the child started its stack and waits on its ask')
  let open
  s.m.downGate = new Promise((r) => { open = r })
  s.answer(c, 'no')
  await until(() => s.run(c).status === 'succeeded', 'the child ended')
  await settle()
  assert.equal(s.run(p).wait?.kind, 'run', 'the parent still waits while the child stops its stack')
  open()
  await until(() => s.run(p).wait?.kind === 'decision', 'the parent went on')
  assert.deepEqual(s.run(c).notes, ['Stopped the dev stack of x'])
  assert.equal(s.run(p).steps.find((x) => x.nodeId === 'run1').outputs.status, 'succeeded')
})
