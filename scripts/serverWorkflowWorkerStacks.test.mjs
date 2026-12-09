// scripts/serverWorkflowWorkerStacks.test.mjs — 2c-2b: Start stack / Stop stack / Promote / Return on a worker's rows:
// per-server queues, offline and detached workers, run-end work left for a worker that comes back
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

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfwstacks-')); dirs.push(d); return d }
const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
/** A line of steps; a Request decision goes on by `ok` and ends by `no` (the last node is the end) */
const edgesOf = (nodes) => nodes.slice(0, -1).flatMap((n, i) =>
  n.kind === 'decide.request' ? [edge(n.id, 'ok', nodes[i + 1].id), edge(n.id, 'no', nodes.at(-1).id)] : [edge(n.id, 'next', nodes[i + 1].id)])
const workflow = (nodes, over = {}) => ({
  id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes,
  edges: edgesOf(nodes), settings: { concurrency: 'parallel' }, createdAt: 0, updatedAt: 0, ...over
})
const ask = () => node('ask', 'decide.request', { question: 'Go on?', options: [{ key: 'ok', label: 'OK' }, { key: 'no', label: 'No' }] })
/** Start stack, then wait on a Request decision: the run holds its stack until it is answered */
const HOLD_STACK = () => workflow([node('t', 'trigger.manual'), node('stack', 'action.startStack', { waitUntilRunning: false }), ask(), node('end', 'logic.end')])
/** Promote, then wait on a Request decision: the run holds the main checkout until it is answered (then auto return) */
const HOLD_MAIN = () => workflow([node('t', 'trigger.manual'), node('promote', 'action.promote'), ask(), node('end', 'logic.end')])

const MAC = { id: 'wk1', name: 'mac-mini' }
const row = (id, branch, over = {}) => ({ id, name: branch, path: `/${id}`, branch, isMain: false, loaded: true, sessions: [], ...over })
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)) }
const until = async (fn, what) => {
  for (let i = 0; i < 200; i++) { if (fn()) return; await settle() }
  assert.fail(`timed out: ${what}`)
}

/**
 * Home's saved project: main1 (home's main checkout), wt1, wt2. The view adds the worker's rows: kmain (its main
 * checkout), kw, kw2. Stacks and main checkouts are faked per server: `m.state` by worktree, `m.mainOn` by server
 */
function setup(workflows, { max = 1, workerMain = true } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', globalSessions: [], workflows, settings: { maxRunningStacks: max },
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [row('main1', 'main', { path: '/repo', isMain: true }), row('wt1', 'x'), row('wt2', 'y')] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const worker = { offline: false, gone: false }
  const m = { state: {}, calls: [], mainOn: { home: 'main', wk1: 'main' }, demotes: [], usageServers: [] }
  const workerRows = () => [...(workerMain ? [row('kmain', m.mainOn.wk1, { path: '/mac/app', isMain: true })] : []), row('kw', 'feat/mac'), row('kw2', 'feat/mac2')]
    .map((w) => ({ ...w, server: MAC, ...(worker.offline ? { serverOffline: true } : {}) }))
  const view = (id) => {
    const p = structuredClone(projects.require(id))
    if (!worker.gone) p.repositories[0].worktrees.push(...workerRows())
    return p
  }
  const serverOf = (worktreeId) => view('p1').repositories[0].worktrees.find((w) => w.id === worktreeId)?.server?.id ?? 'home'
  const status = (id) => {
    const st = m.state[id] ?? 'stopped'
    return { available: true, slug: id, port: 4100, containers: st === 'running' ? 1 : 0, upRunning: st === 'starting' || st === 'running', stopping: st === 'stopping', hasAdmin: false, created: true }
  }
  let clock = 1_000
  const timers = []
  const env = {
    now: () => clock,
    sleep: async () => { clock += 3000; m.onSleep?.() },
    branchState: async () => 'none',
    workerState: (_p, workerId) => (workerId !== MAC.id || worker.gone ? 'gone' : worker.offline ? 'offline' : 'online'),
    call: async (_p, method, params) => {
      m.calls.push([method, params])
      const onWorker = params.worktreeId !== undefined && serverOf(params.worktreeId) !== 'home'
      if (onWorker && worker.offline) throw Object.assign(new Error(`worker ${MAC.name} is not connected`), { code: 'NOT_CONNECTED' })
      if (method === 'stack.status') return status(params.worktreeId)
      if (method === 'stack.up') { m.state[params.worktreeId] = 'starting'; return null }
      if (method === 'stack.down') { m.state[params.worktreeId] = 'stopped'; return 0 }
      if (method === 'stack.usage') {
        const server = params.server ?? 'home'
        m.usageServers.push(server)
        const running = Object.entries(m.state).filter(([id, st]) => serverOf(id) === server && (st === 'starting' || st === 'running')).length
        return { running, max: projects.require('p1').settings.maxRunningStacks ?? null }
      }
      return null
    },
    primaryFree: async (_p, _repo, server) => m.mainOn[server ?? 'home'] === 'main',
    promote: async (_p, worktreeId) => {
      const w = view('p1').repositories[0].worktrees.find((x) => x.id === worktreeId)
      const server = w.server?.id ?? 'home'
      m.mainOn[server] = w.branch
      return { mainWorktreeId: server === 'home' ? 'main1' : 'kmain', branch: w.branch, moved: [], notes: [], ignoredCount: 0 }
    },
    demote: async (_p, _repo, branch, _reason, _signal, run, server) => {
      m.demotes.push({ branch, server: server?.id ?? 'home', started: run?.started ?? [] })
      m.mainOn[server?.id ?? 'home'] = 'main'
      return { worktreeId: `${branch}-back`, path: `/${branch}-back`, moved: [], notes: [] }
    }
  }
  let ids = 0
  const runs = new WorkflowRunStore(tempDir())
  const logs = []
  const engine = new WorkflowEngine({
    projects, runs, env, view, handlers: NODE_HANDLERS, newId: () => `run${++ids}`, log: (msg) => logs.push(msg),
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  })
  const s = { engine, projects, runs, worker, m, logs, view }
  s.tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } await settle() }
  s.run = (id) => runs.get('p1', id)
  s.start = (worktreeId) => engine.start('p1', 'w1', { subject: { repositoryId: 'r1', worktreeId }, inputs: {}, by: 'user' }).id
  s.answer = (id, key = 'ok') => engine.answer('p1', id, s.run(id).steps.at(-1).nodeId, s.run(id).steps.length - 1, key, 'desktop')
  s.onAsk = (id) => s.run(id)?.wait?.kind === 'decision'
  s.inLine = (id, kind) => s.run(id)?.status === 'waiting' && s.run(id).wait?.kind === kind
  s.downs = () => m.calls.filter(([method]) => method === 'stack.down').map(([, p]) => p.worktreeId)
  return s
}

test('Start stack on a worker row: its own slot (limit 1 per server); the run records the worker; a home run is not in its line', async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  assert.equal(s.m.state.kw, 'starting')
  assert.deepEqual(s.run(a).stacks, [{ worktreeId: 'kw', branch: 'feat/mac', at: 1000, server: MAC }])
  const st = s.run(a).steps.find((x) => x.nodeId === 'stack')
  assert.deepEqual(st.server, MAC)
  assert.deepEqual(s.m.usageServers, ['wk1'])
  const home = s.start('wt1')
  await until(() => s.onAsk(home), "home's run starts its stack at once: home's slot is free")
  const b = s.start('kw2')
  await until(() => s.inLine(b, 'stackSlot'), "run3 waits for the worker's slot")
  assert.equal(s.run(b).wait.server, 'wk1')
  assert.deepEqual(s.engine.stackUsage('p1', 'wk1'), { running: 1, max: 1 }, "the worker's queue looked")
  assert.equal(s.engine.stackUsage('p1'), undefined, "home's queue never looked")
  s.answer(a, 'no')
  const ended = await s.engine.settled('p1', a)
  assert.deepEqual(ended.notes, ['Stopped the dev stack of feat/mac'])
  assert.deepEqual(s.downs(), ['kw'])
  await until(() => s.onAsk(b), "run3 woken by run1's stop")
  assert.equal(s.m.state.kw2, 'starting')
})

test('Stop stack on a worker row stops it there and frees its server\'s slot', async () => {
  const s = setup([workflow([node('t', 'trigger.manual'), node('stack', 'action.startStack', { waitUntilRunning: false }), node('stop', 'action.stopStack'), node('end', 'logic.end')])])
  const run = await s.engine.settled('p1', s.start('kw'))
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(s.downs(), ['kw'])
  assert.equal(run.stacks, undefined)
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'stop').server, MAC)
})

test('Start stack and Stop stack fail at once on a worker that is offline when the step starts', async () => {
  // A run starts only while its worker is online: the worker goes offline while the run waits on its ask
  for (const kind of ['action.startStack', 'action.stopStack']) {
    const s = setup([workflow([node('t', 'trigger.manual'), ask(), node('stack', kind, { waitUntilRunning: false }), node('end', 'logic.end')])])
    const id = s.start('kw')
    await until(() => s.onAsk(id), 'on its ask')
    s.worker.offline = true
    s.answer(id)
    const off = await s.engine.settled('p1', id)
    assert.deepEqual([off.status, off.error], ['failed', 'stack: mac-mini is offline'], kind)
    assert.deepEqual(s.m.calls, [], `${kind}: nothing sent to the worker`)
  }
})

test('workflowRun.get: a waiting stack slot says its own server\'s usage', async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  const b = s.start('kw2')
  await until(() => s.inLine(b, 'stackSlot'), 'run2 in line')
  await s.tick(60_000) // the queue's poll looks: usage cached for wk1
  assert.deepEqual(s.engine.stackUsage('p1', 'wk1'), { running: 1, max: 1 })
  assert.equal(s.engine.stackUsage('p1'), undefined, "home's queue never looked")
})

test('a run already in line for a worker\'s slot keeps waiting while the worker is offline, and starts once a slot is free', async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  const b = s.start('kw2')
  await until(() => s.inLine(b, 'stackSlot'), 'run2 in line')
  s.worker.offline = true
  await s.tick(60_000) // the queue's poll looks: the worker can't answer
  assert.ok(s.inLine(b, 'stackSlot'), 'still in line')
  s.worker.offline = false
  s.m.state.kw = 'stopped' // run1's stack was stopped by hand
  await s.tick(60_000)
  await until(() => s.onAsk(b), 'run2 starts its stack')
  assert.equal(s.m.state.kw2, 'starting')
})

test("Promote on a worker row goes into that worker's main checkout; home's queue is apart; the run-end return is the worker's", async () => {
  const s = setup([HOLD_MAIN()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 promoted, on its ask')
  assert.equal(s.m.mainOn.wk1, 'feat/mac')
  const held = s.run(a).primary
  assert.deepEqual([held.mainWorktreeId, held.branch, held.server], ['kmain', 'feat/mac', MAC])
  assert.deepEqual(s.run(a).subject, { repositoryId: 'r1', worktreeId: 'kmain' })
  assert.deepEqual(s.run(a).steps.find((x) => x.nodeId === 'promote').server, MAC)
  const home = s.start('wt1')
  await until(() => s.onAsk(home), "home's run promotes at once: home's main checkout is free")
  assert.equal(s.m.mainOn.home, 'x')
  assert.equal(s.run(home).primary.server, undefined)
  const b = s.start('kw2')
  await until(() => s.inLine(b, 'primary'), "run3 waits for the worker's main checkout")
  assert.equal(s.run(b).wait.server, 'wk1')
  s.answer(a)
  const ended = await s.engine.settled('p1', a)
  assert.deepEqual(s.m.demotes[0], { branch: 'feat/mac', server: 'wk1', started: [] })
  assert.deepEqual(ended.notes, ['Returned feat/mac from the main checkout to /feat/mac-back'])
  await until(() => s.onAsk(b), "run3 woken: the worker's main checkout is free again")
  assert.equal(s.m.mainOn.wk1, 'feat/mac2')
})

test('Return from primary on a worker demotes there, carrying the sessions the run started on the worker', async () => {
  const w = workflow([node('t', 'trigger.manual'), node('promote', 'action.promote'), node('back', 'action.returnFromPrimary'), node('end', 'logic.end')])
  const s = setup([w])
  const id = s.start('kw')
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(s.m.demotes, [{ branch: 'feat/mac', server: 'wk1', started: [] }])
  assert.deepEqual(run.steps.find((x) => x.nodeId === 'back').server, MAC)
  assert.deepEqual(run.subject, { repositoryId: 'r1', worktreeId: 'feat/mac-back' })
  assert.equal(run.primary, undefined)
})

test("a worker run's Return passes the sessions the run started there (workerSessions keys)", async () => {
  const w = workflow([node('t', 'trigger.manual'), node('promote', 'action.promote'), ask(), node('back', 'action.returnFromPrimary'), node('end', 'logic.end')])
  const s = setup([w])
  const id = s.start('kw')
  await until(() => s.onAsk(id), 'promoted, on its ask')
  const run = s.run(id)
  run.workerSessions = { s1: { workerId: 'wk1' }, s2: { workerId: 'wk1' } }
  s.runs.save(run)
  s.answer(id)
  const ended = await s.engine.settled('p1', id)
  assert.equal(ended.status, 'succeeded', ended.error)
  assert.deepEqual(s.m.demotes, [{ branch: 'feat/mac', server: 'wk1', started: ['s1', 's2'] }])
})

test('Promote and Return fail at once on a worker that is offline when the step starts', async () => {
  // A run starts only while its worker is online: the worker goes offline while the run waits on its ask
  const s = setup([workflow([node('t', 'trigger.manual'), ask(), node('promote', 'action.promote'), node('end', 'logic.end')])])
  const id = s.start('kw')
  await until(() => s.onAsk(id), 'on its ask')
  s.worker.offline = true
  s.answer(id)
  const off = await s.engine.settled('p1', id)
  assert.deepEqual([off.status, off.error], ['failed', 'promote: mac-mini is offline'])
  assert.equal(s.m.mainOn.wk1, 'main')

  const r = setup([workflow([node('t', 'trigger.manual'), node('promote', 'action.promote'), ask(), node('back', 'action.returnFromPrimary'), node('end', 'logic.end')])])
  const id2 = r.start('kw')
  await until(() => r.onAsk(id2), 'promoted, on its ask')
  r.worker.offline = true
  r.answer(id2)
  const off2 = await r.engine.settled('p1', id2)
  assert.deepEqual([off2.status, off2.error], ['failed', 'back: mac-mini is offline'])
})

test("a Promote already in line for a worker's main checkout keeps waiting while the worker is offline", async () => {
  const s = setup([HOLD_MAIN()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 promoted')
  const b = s.start('kw2')
  await until(() => s.inLine(b, 'primary'), 'run2 in line')
  s.worker.offline = true
  await s.tick(60_000)
  assert.ok(s.inLine(b, 'primary'), 'still in line')
  s.worker.offline = false
  s.m.mainOn.wk1 = 'main' // run1's branch was returned by hand
  await s.tick(60_000)
  await until(() => s.onAsk(b), 'run2 promotes')
  assert.equal(s.m.mainOn.wk1, 'feat/mac2')
})

test("Promote on a worker row looks for that worker's main checkout, never home's", async () => {
  const s = setup([HOLD_MAIN()], { workerMain: false })
  const run = await s.engine.settled('p1', s.start('kw'))
  assert.deepEqual([run.status, run.error], ['failed', "promote: mac-mini's main checkout is missing"])
  assert.equal(s.m.mainOn.home, 'main', "home's main checkout untouched")
})
