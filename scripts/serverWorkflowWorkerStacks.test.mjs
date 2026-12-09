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
function setup(workflows, { max = 1, workerMain = true, homeRows = [], workerRows: moreWorkerRows = [], workerRepoPath = '/mac/app', workerMainPath = '/mac/app' } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', globalSessions: [], workflows, settings: { maxRunningStacks: max },
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [row('main1', 'main', { path: '/repo', isMain: true }), row('wt1', 'x'), row('wt2', 'y'), ...homeRows] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  // rows: false, connected but no snapshot yet (home just restarted): none of its rows are in the view
  const worker = { offline: false, gone: false, rows: true }
  const m = { state: {}, calls: [], mainOn: { home: 'main', wk1: 'main' }, demotes: [], usageServers: [] }
  const workerRows = () => [...(workerMain ? [row('kmain', m.mainOn.wk1, { path: workerMainPath, isMain: true })] : []), row('kw', 'feat/mac'), row('kw2', 'feat/mac2'), ...moreWorkerRows]
    .map((w) => ({ ...w, server: MAC, serverRepoPath: workerRepoPath, ...(worker.offline ? { serverOffline: true } : {}) }))
  const view = (id) => {
    const p = structuredClone(projects.require(id))
    if (!worker.gone && worker.rows) p.repositories[0].worktrees.push(...workerRows())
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
      // A row gone from the view (a detached worker's) is not found at home
      if (params.worktreeId !== undefined && !view('p1').repositories[0].worktrees.some((w) => w.id === params.worktreeId)) throw Object.assign(new Error(`no worktree ${params.worktreeId}`), { code: 'NOT_FOUND' })
      const onWorker = params.worktreeId !== undefined && serverOf(params.worktreeId) !== 'home'
      if (onWorker && worker.offline) throw Object.assign(new Error(`worker ${MAC.name} is not connected`), { code: 'NOT_CONNECTED' })
      if (method === 'stack.status' && m.statusFails?.(params.worktreeId)) throw Object.assign(new Error(`worker ${MAC.name} is not connected`), { code: 'NOT_CONNECTED' })
      if (method === 'stack.status') return status(params.worktreeId)
      if (method === 'stack.up') { m.state[params.worktreeId] = 'starting'; m.onUp?.(params.worktreeId); return null }
      if (method === 'stack.down') { await m.downGate; m.state[params.worktreeId] = 'stopped'; return 0 }
      if (method === 'stack.usage') {
        const server = params.server ?? 'home'
        m.usageServers.push(server)
        if (server !== 'home' && (worker.offline || !worker.rows)) throw Object.assign(new Error(`worker ${MAC.name} is not connected`), { code: 'NOT_CONNECTED' })
        await m.usageGate
        const running = Object.entries(m.state).filter(([id, st]) => serverOf(id) === server && (st === 'starting' || st === 'running')).length
        return { running, max: projects.require('p1').settings.maxRunningStacks ?? null }
      }
      return null
    },
    primaryFree: async (_p, _repo, server) => {
      m.looks = (m.looks ?? 0) + 1
      if (server !== undefined && (worker.offline || !worker.rows)) throw Object.assign(new Error(`worker ${MAC.name} is not connected`), { code: 'NOT_CONNECTED' })
      await m.freeGate
      return m.mainOn[server ?? 'home'] === 'main'
    },
    promote: async (_p, worktreeId) => {
      const w = view('p1').repositories[0].worktrees.find((x) => x.id === worktreeId)
      const server = w.server?.id ?? 'home'
      m.mainOn[server] = w.branch
      m.order?.push(`promote ${w.branch}`)
      return { mainWorktreeId: server === 'home' ? 'main1' : 'kmain', branch: w.branch, moved: [], notes: [], ignoredCount: 0 }
    },
    demote: async (_p, _repo, branch, _reason, _signal, run, server) => {
      m.demotes.push({ branch, server: server?.id ?? 'home', started: run?.started ?? [] })
      m.order?.push(`demote ${branch}`)
      await m.demoteGate
      m.mainOn[server?.id ?? 'home'] = 'main'
      return { worktreeId: `${branch}-back`, path: `/${branch}-back`, moved: [], notes: [] }
    }
  }
  let ids = 0
  const runs = new WorkflowRunStore(tempDir())
  const logs = []
  const make = () => new WorkflowEngine({
    projects, runs, env, view, handlers: NODE_HANDLERS, newId: () => `run${++ids}`, log: (msg) => logs.push(msg),
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  })
  const s = { engine: make(), projects, runs, worker, m, logs, view }
  /** Home restarts: a new engine over the same store recovers */
  s.restart = () => { s.engine.stop(); s.engine = make(); s.engine.recover() }
  s.tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } await settle() }
  s.run = (id) => runs.get('p1', id)
  s.start = (worktreeId) => s.engine.start('p1', 'w1', { subject: { repositoryId: 'r1', worktreeId }, inputs: {}, by: 'user' }).id
  s.answer = (id, key = 'ok') => s.engine.answer('p1', id, s.run(id).steps.at(-1).nodeId, s.run(id).steps.length - 1, key, 'desktop')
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
  assert.deepEqual(ended.notes, ["Returned feat/mac from mac-mini's main checkout to /feat/mac-back"])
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

test("a stack slot wait on a worker that goes offline shows the offline note; back online it looks again", async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  const b = s.start('kw2')
  await until(() => s.inLine(b, 'stackSlot'), 'run2 in line')
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  assert.equal(s.run(b).steps.at(-1).offline, true)
  assert.equal(s.run(a).steps.at(-1).offline, undefined, 'run1 waits on a decision, not on the worker')
  const looks = s.m.usageServers.length
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  await settle()
  assert.equal(s.run(b).steps.at(-1).offline, undefined)
  assert.equal(s.m.usageServers.length, looks + 1, "one look at the worker's slots")
  assert.ok(s.inLine(b, 'stackSlot'), 'still in line: the slot is taken')
})

test('a Promote wait on a worker that goes offline shows the note; a home run in line is untouched', async () => {
  const s = setup([HOLD_MAIN()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 holds the main checkout')
  const b = s.start('kw2')
  await until(() => s.inLine(b, 'primary'), 'run2 in line')
  s.m.mainOn.home = 'busy'
  const h = s.start('wt1')
  await until(() => s.inLine(h, 'primary'), "home's run in home's line")
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  assert.equal(s.run(b).steps.at(-1).offline, true)
  assert.equal(s.run(h).steps.at(-1).offline, undefined, "home's line is not the worker's")
})

test('a queue wait on a worker that is detached fails: "<name> is no longer attached to this project"', async () => {
  for (const [hold, kind] of [[HOLD_MAIN, 'primary'], [HOLD_STACK, 'stackSlot']]) {
    const s = setup([hold()])
    const a = s.start('kw')
    await until(() => s.onAsk(a), 'run1 holds the main checkout or slot')
    const b = s.start('kw2')
    await until(() => s.inLine(b, kind), 'run2 in line')
    s.worker.gone = true
    s.engine.onWorkerDetached('p1', 'wk1')
    const ended = await s.engine.settled('p1', b)
    const step = kind === 'primary' ? 'promote' : 'stack'
    assert.deepEqual([ended.status, ended.error], ['failed', `${step}: mac-mini is no longer attached to this project`], kind)
  }
})

test("a Promote wait on a worker wakes when the worker's rows change (its main checkout went back to the default branch)", async () => {
  const s = setup([HOLD_MAIN()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 holds the main checkout')
  const b = s.start('kw2')
  await until(() => s.inLine(b, 'primary'), 'run2 in line')
  s.m.mainOn.wk1 = 'main' // the user put the main checkout back from a window
  s.engine.onWorkerRows('p1', 'wk1')
  await until(() => s.onAsk(b), 'run2 promoted')
  assert.equal(s.m.mainOn.wk1, 'feat/mac2')
})

test('Start stack waiting until running keeps polling while the worker is offline (the note), then goes on', async () => {
  const s = setup([workflow([node('t', 'trigger.manual'), node('stack', 'action.startStack'), node('end', 'logic.end')])])
  let sleeps = 0
  let id
  const noted = []
  s.m.onSleep = () => {
    sleeps++
    if (sleeps === 1) s.worker.offline = true
    // The look after the first sleep failed (offline): the stored step shows the note (markOffline saves at once)
    if (sleeps === 2) noted.push(s.run(id).steps.at(-1).offline)
    if (sleeps === 3) { s.worker.offline = false; s.m.state.kw = 'running' }
  }
  id = s.start('kw')
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(noted, [true], 'the step showed the offline note while it polled')
  assert.equal(run.steps.find((x) => x.nodeId === 'stack').offline, undefined, 'cleared once a look worked')
})

test('Start stack waiting until running fails when its worker is detached meanwhile', async () => {
  const s = setup([workflow([node('t', 'trigger.manual'), node('stack', 'action.startStack'), node('end', 'logic.end')])])
  s.m.onSleep = () => { s.worker.offline = true; s.worker.gone = true }
  const run = await s.engine.settled('p1', s.start('kw'))
  assert.deepEqual([run.status, run.error], ['failed', 'stack: mac-mini is no longer attached to this project'])
})

test('recovery (O): a Promote that was looking on a worker goes back in its line when the worker has no rows yet, then promotes', async () => {
  const s = setup([HOLD_MAIN()])
  let open
  s.m.freeGate = new Promise((r) => { open = r })
  const a = s.start('kw')
  await until(() => s.m.looks === 1, 'run1 looks (held)')
  assert.deepEqual(s.run(a).steps.at(-1).server, MAC, 'the stored record names the worker from the step\'s start')
  // Home restarts mid-look; the worker is connected but its first snapshot hasn't come: no rows
  s.worker.rows = false
  s.restart()
  open()
  await settle()
  const run = s.run(a)
  assert.equal(run.status, 'waiting', run.error)
  assert.deepEqual([run.wait.kind, run.wait.server], ['primary', 'wk1'], "in the worker's line, not home's")
  s.worker.rows = true
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.onAsk(a), 'promoted once the worker is back')
  assert.equal(s.m.mainOn.wk1, 'feat/mac')
  assert.equal(s.m.mainOn.home, 'main', "home's main checkout untouched")
})

test('recovery (O): a Start stack that was looking on a worker goes back in its line when the worker has no rows yet, then starts', async () => {
  const s = setup([HOLD_STACK()])
  let open
  s.m.usageGate = new Promise((r) => { open = r })
  const a = s.start('kw')
  await until(() => s.m.usageServers.length === 1, 'run1 looks (held)')
  assert.deepEqual(s.run(a).steps.at(-1).server, MAC, 'the stored record names the worker from the step\'s start')
  s.worker.rows = false
  s.restart()
  open()
  delete s.m.usageGate
  await settle()
  const run = s.run(a)
  assert.equal(run.status, 'waiting', run.error)
  assert.deepEqual([run.wait.kind, run.wait.server], ['stackSlot', 'wk1'], "in the worker's line, not home's")
  s.worker.rows = true
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.onAsk(a), 'started once the worker is back')
  assert.equal(s.m.state.kw, 'starting')
})

test("a run that ends while its worker is offline leaves the stack running, and stops it when the worker is back", async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  s.answer(a, 'no')
  const ended = await s.engine.settled('p1', a)
  assert.deepEqual(ended.notes, ['Dev stack of feat/mac left running: mac-mini offline'])
  assert.equal(ended.stacks, undefined)
  assert.deepEqual(s.downs(), [], 'nothing sent to an offline worker')
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 1)
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.downs().length === 1, 'stopped once the worker is back')
  await until(() => s.run(a).notes.length === 2, 'the second note')
  assert.deepEqual(s.run(a).notes, ['Dev stack of feat/mac left running: mac-mini offline', 'Stopped the dev stack of feat/mac (mac-mini is back)'])
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 0)
  // Back again: nothing left to do, nothing sent twice
  s.engine.onWorkerState('p1', 'wk1', false)
  await settle()
  assert.equal(s.downs().length, 1)
})

test("a run that ends while its worker is offline leaves the branch in the worker's main checkout, and returns it when the worker is back", async () => {
  const s = setup([HOLD_MAIN()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 holds the main checkout')
  s.worker.offline = true
  s.answer(a)
  const ended = await s.engine.settled('p1', a)
  assert.deepEqual(ended.notes, ["feat/mac left in mac-mini's main checkout: offline"])
  assert.equal(ended.primary, undefined)
  assert.deepEqual(s.m.demotes, [])
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.m.demotes.length === 1, 'returned once the worker is back')
  await until(() => s.run(a).notes.length === 2, 'the second note')
  assert.equal(s.run(a).notes[1], "Returned feat/mac from mac-mini's main checkout to /feat/mac-back")
  assert.deepEqual(s.run(a).subject, { repositoryId: 'r1', worktreeId: 'feat/mac-back' })
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 0)
})

test("a left return goes before a Promote in line for the same worker's main checkout", async () => {
  const s = setup([HOLD_MAIN()])
  s.m.order = []
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 holds the main checkout')
  const b = s.start('kw2')
  await until(() => s.inLine(b, 'primary'), 'run2 in line')
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  s.answer(a)
  await s.engine.settled('p1', a)
  // Say the worker's main checkout looks free when it is back (its branch put back by hand, or a look that is wrong):
  // run2 must still wait for run1's left return
  s.m.mainOn.wk1 = 'main'
  let open
  s.m.demoteGate = new Promise((r) => { open = r })
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.m.demotes.length === 1, 'the return started')
  await s.tick(60_000) // the poll looks meanwhile
  assert.ok(s.inLine(b, 'primary'), 'run2 waits while the return runs')
  open()
  await until(() => s.onAsk(b), 'run2 promotes after the return')
  assert.deepEqual(s.m.order, ['promote feat/mac', 'demote feat/mac', 'promote feat/mac2'])
})

test("T: a left stop holds its worker's stack slots: a run in line on that worktree doesn't adopt the stack it takes down, and starts it again after", async () => {
  const s = setup([HOLD_STACK()])
  const c = s.start('kw2')
  await until(() => s.onAsk(c), 'run1 holds the only slot with kw2')
  const a = s.start('kw')
  await until(() => s.inLine(a, 'stackSlot'), 'run2 in line on kw')
  const b = s.start('kw')
  await until(() => s.inLine(b, 'stackSlot'), 'run3 in line on kw')
  // run3's look right after run2 started kw's stack doesn't get through, so it stays in line; then the worker drops
  let up = false
  s.m.onUp = (id) => { if (id === 'kw') up = true }
  s.m.statusFails = (id) => { if (id !== 'kw' || !up) return false; s.m.statusFails = undefined; return true }
  s.m.state.kw2 = 'stopped' // run1's stack stopped by hand: a slot is free
  await s.tick(60_000)
  await until(() => s.onAsk(a), 'run2 started kw')
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  assert.ok(s.inLine(b, 'stackSlot'), 'run3 still in line')
  s.answer(a, 'no')
  await s.engine.settled('p1', a)
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 1, "run2's stop of kw is left for the worker")
  const down = s.m.calls.length
  let open
  s.m.downGate = new Promise((r) => { open = r })
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.downs().length === 1, 'the left stop started')
  await s.tick(60_000) // the poll looks meanwhile
  assert.ok(s.inLine(b, 'stackSlot'), "run3 waits while the stop runs: it doesn't adopt the stack going down")
  open()
  await until(() => s.onAsk(b), 'run3 has its stack')
  await until(() => s.engine.pendingOn('p1', 'wk1') === 0, 'the left stop is done')
  const after = s.m.calls.slice(down).filter(([m]) => m === 'stack.down' || m === 'stack.up').map(([m, p]) => `${m} ${p.worktreeId}`)
  assert.deepEqual(after, ['stack.down kw', 'stack.up kw'], "the stop goes first; run3 then starts kw itself, in its slot")
  assert.equal(s.m.state.kw, 'starting', 'kw is up for run3')
  assert.deepEqual(s.run(b).stacks?.map((x) => x.worktreeId), ['kw'], 'run3 recorded the stack it started (its run-end stop)')
})

test('W: a deleted project drops the run-end work left for its worker', async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  s.worker.offline = true
  s.answer(a, 'no')
  await s.engine.settled('p1', a)
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 1)
  s.engine.forgetProject('p1')
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 0)
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  await settle()
  assert.deepEqual(s.downs(), [], 'nothing sent for a deleted project')
})

test('X: a left return that fails because the worker went offline again stays left, and is done when it is back', async () => {
  const s = setup([HOLD_MAIN()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 holds the main checkout')
  s.worker.offline = true
  s.answer(a)
  await s.engine.settled('p1', a)
  // Back, but it drops again during the return
  const gate = Promise.reject(Object.assign(new Error('mac-mini went offline while the command ran'), { code: 'NOT_CONNECTED' }))
  gate.catch(() => {})
  s.m.demoteGate = gate
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.m.demotes.length === 1, 'the return was tried')
  await settle()
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 1, 'still left for the worker')
  assert.deepEqual(s.run(a).notes, ["feat/mac left in mac-mini's main checkout: offline"], 'no failure note')
  s.m.demoteGate = undefined
  s.engine.onWorkerState('p1', 'wk1', true)
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.engine.pendingOn('p1', 'wk1') === 0, 'returned once it is back')
  assert.equal(s.m.demotes.length, 2)
  assert.equal(s.run(a).notes.at(-1), "Returned feat/mac from mac-mini's main checkout to /feat/mac-back")
})

test('a worker detached before it came back: the left work is dropped with a note', async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  s.worker.offline = true
  s.answer(a, 'no')
  await s.engine.settled('p1', a)
  s.worker.gone = true
  s.engine.onWorkerDetached('p1', 'wk1')
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 0)
  assert.equal(s.run(a).notes.at(-1), "Couldn't stop the dev stack of feat/mac: mac-mini is no longer attached to this project")
})

test("a worker detached before it came back: a left return is dropped with a note", async () => {
  const s = setup([HOLD_MAIN()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 holds the main checkout')
  s.worker.offline = true
  s.answer(a)
  await s.engine.settled('p1', a)
  s.worker.gone = true
  s.engine.onWorkerDetached('p1', 'wk1')
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 0)
  assert.equal(s.run(a).notes.at(-1), "Couldn't return feat/mac from mac-mini's main checkout: mac-mini is no longer attached to this project")
  s.engine.onWorkerState('p1', 'wk1', false)
  await settle()
  assert.deepEqual(s.m.demotes, [])
})

test('a run that ends after its worker was detached: its stack and main checkout are noted, nothing is left waiting', async () => {
  const s = setup([HOLD_MAIN()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 holds the main checkout')
  s.worker.gone = true
  s.answer(a)
  const ended = await s.engine.settled('p1', a)
  assert.deepEqual(ended.notes, ["Couldn't return feat/mac from mac-mini's main checkout: mac-mini is no longer attached to this project"])
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 0)
})

test('a home restart loses the left run-end work (spec 4)', async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  s.worker.offline = true
  s.answer(a, 'no')
  await s.engine.settled('p1', a)
  s.restart()
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 0)
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  await settle()
  assert.deepEqual(s.downs(), [])
})

/** The next demote finds the main checkout already off the branch (giveBack's 'moved') */
const movedDemote = (s) => {
  const gate = Promise.reject(Object.assign(new Error('moved'), { details: { reason: 'primaryMoved' } }))
  gate.catch(() => {})
  s.m.demoteGate = gate
}
const PROMOTE_RETURN = () => workflow([node('t', 'trigger.manual'), node('promote', 'action.promote'), ask(), node('back', 'action.returnFromPrimary'), node('end', 'logic.end')])

test("Q: Return with nothing to return follows the branch only on the held worker, not to home's row on the same branch", async () => {
  const s = setup([PROMOTE_RETURN()], { homeRows: [row('hm', 'feat/mac')] })
  const id = s.start('kw')
  await until(() => s.onAsk(id), 'promoted, on its ask')
  movedDemote(s)
  s.answer(id)
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.deepEqual(run.subject, { repositoryId: 'r1', worktreeId: 'kw' }, "the worker's row, never home's hm")
})

test("Q: Return with nothing to return on home doesn't follow the branch to a worker's row", async () => {
  const s = setup([PROMOTE_RETURN()], { workerRows: [row('kx', 'x')] })
  const id = s.start('wt1')
  await until(() => s.onAsk(id), 'promoted, on its ask')
  // home's wt1 went into the main checkout (gone from home's rows); only the worker has a row on x
  s.projects.apply('p1', (d) => { d.repositories[0].worktrees = d.repositories[0].worktrees.filter((w) => w.id !== 'wt1') })
  movedDemote(s)
  s.answer(id)
  const run = await s.engine.settled('p1', id)
  assert.equal(run.status, 'succeeded', run.error)
  assert.equal(run.subject, null, "no home worktree on x: the worker's kx isn't followed")
})

test('R: after a home restart, a queue wait on an offline worker shows the offline note', async () => {
  for (const [hold, kind] of [[HOLD_MAIN, 'primary'], [HOLD_STACK, 'stackSlot']]) {
    const s = setup([hold()])
    const a = s.start('kw')
    await until(() => s.onAsk(a), 'run1 holds the main checkout or slot')
    const b = s.start('kw2')
    await until(() => s.inLine(b, kind), 'run2 in line')
    assert.equal(s.run(b).steps.at(-1).offline, undefined)
    s.worker.offline = true
    s.restart()
    await settle()
    assert.ok(s.inLine(b, kind), kind)
    assert.equal(s.run(b).steps.at(-1).offline, true, kind)
  }
})

test('R: after a home restart, a queue wait on a worker that is gone fails as detached', async () => {
  for (const [hold, kind] of [[HOLD_MAIN, 'primary'], [HOLD_STACK, 'stackSlot']]) {
    const s = setup([hold()])
    const a = s.start('kw')
    await until(() => s.onAsk(a), 'run1 holds the main checkout or slot')
    const b = s.start('kw2')
    await until(() => s.inLine(b, kind), 'run2 in line')
    s.worker.gone = true
    s.restart()
    const ended = await s.engine.settled('p1', b)
    const step = kind === 'primary' ? 'promote' : 'stack'
    assert.deepEqual([ended.status, ended.error], ['failed', `${step}: mac-mini is no longer attached to this project`], kind)
  }
})

test("Promote on a worker row whose worker's clone is at home's clone path promotes on the worker's main checkout", async () => {
  // A second Mac with the same folder layout: the worker's main checkout row is at /repo, as home's is
  const s = setup([HOLD_MAIN()], { workerRepoPath: '/repo', workerMainPath: '/repo' })
  const run = s.start('kw')
  await until(() => s.onAsk(run), 'promoted, on its ask')
  assert.equal(s.m.mainOn.wk1, 'feat/mac')
  assert.equal(s.m.mainOn.home, 'main', "home's main checkout untouched")
  assert.deepEqual(s.run(run).primary.mainWorktreeId, 'kmain')
})

test("a brand-new Start stack doesn't adopt a stack whose left stop is being done; it starts it again after", async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  s.worker.offline = true
  s.engine.onWorkerState('p1', 'wk1', true)
  s.answer(a, 'no')
  await s.engine.settled('p1', a)
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 1)
  let open
  s.m.downGate = new Promise((r) => { open = r })
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.downs().length === 1, 'the left stop started')
  const b = s.start('kw')
  await until(() => s.inLine(b, 'stackSlot'), 'run2 waits in line')
  open()
  await until(() => s.onAsk(b), 'run2 has its stack')
  assert.equal(s.m.state.kw, 'starting', 'kw is up for run2')
  assert.deepEqual(s.run(b).stacks?.map((x) => x.worktreeId), ['kw'], 'run2 recorded the stack it started')
})

/** Awaited by the fake's call: the worker drops while it runs (NOT_CONNECTED), not before */
const dropsMidCall = (s) => ({
  then(_resolve, reject) {
    s.worker.offline = true
    reject(Object.assign(new Error('mac-mini went offline while the command ran'), { code: 'NOT_CONNECTED' }))
  }
})

test('a worker that drops during the run-end stop: the stop is left for it, and done when it is back', async () => {
  const s = setup([HOLD_STACK()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 on its ask')
  s.m.downGate = dropsMidCall(s)
  s.answer(a, 'no')
  const ended = await s.engine.settled('p1', a)
  assert.deepEqual(ended.notes, ['Dev stack of feat/mac left running: mac-mini offline'])
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 1)
  s.m.downGate = undefined
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', true)
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.engine.pendingOn('p1', 'wk1') === 0, 'stopped once it is back')
  assert.equal(s.run(a).notes.at(-1), 'Stopped the dev stack of feat/mac (mac-mini is back)')
})

test("a worker that drops during the run-end return: the branch is left in its main checkout, and returned when it is back", async () => {
  const s = setup([HOLD_MAIN()])
  const a = s.start('kw')
  await until(() => s.onAsk(a), 'run1 holds the main checkout')
  s.m.demoteGate = dropsMidCall(s)
  s.answer(a)
  const ended = await s.engine.settled('p1', a)
  assert.deepEqual(ended.notes, ["feat/mac left in mac-mini's main checkout: offline"])
  assert.equal(ended.primary, undefined)
  assert.equal(s.engine.pendingOn('p1', 'wk1'), 1)
  s.m.demoteGate = undefined
  s.worker.offline = false
  s.engine.onWorkerState('p1', 'wk1', true)
  s.engine.onWorkerState('p1', 'wk1', false)
  await until(() => s.engine.pendingOn('p1', 'wk1') === 0, 'returned once it is back')
  assert.equal(s.run(a).notes.at(-1), "Returned feat/mac from mac-mini's main checkout to /feat/mac-back")
})
