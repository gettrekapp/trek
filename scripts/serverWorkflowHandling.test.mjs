// scripts/serverWorkflowHandling.test.mjs — run handling in the engine: pause/resume, Mark complete, Fail step, Retry step, Run from here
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
import { CAPABILITY } from '../src/shared/protocolV2.ts'
import { STATIC_CAPABILITIES } from '../server/src/capabilities.ts'
import { workflowHandlers } from '../server/src/workflows/workflowHandlers.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfhandle-')); dirs.push(d); return d }
const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const workflow = (nodes, edges, over = {}) => ({ id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0, ...over })
const SUBJECT = { repositoryId: 'r1', worktreeId: 'wt1' }
const flush = () => new Promise((r) => setImmediate(r))
const code = (fn) => { try { fn(); return 'ok' } catch (err) { return `${err.code}: ${err.message}` } }
/** A promise a test opens by hand: a handler awaiting it hangs until then (it ignores its abort signal, as a stuck one would) */
const latch = () => { let open; const p = new Promise((r) => { open = r }); return { p, open } }

/** t → a (shell) → w (Wait 5 min) → b (shell) → end */
const line = (over = {}) => workflow(
  [node('t', 'trigger.manual'), node('a', 'action.shell', { command: 'one' }), node('w', 'logic.wait', { minutes: 5 }), node('b', 'action.shell', { command: 'two' }), node('end', 'logic.end')],
  [edge('t', 'next', 'a'), edge('a', 'next', 'w'), edge('w', 'next', 'b'), edge('b', 'next', 'end')], over
)

const row = (id, branch, extra = {}) => ({ id, name: branch, path: `/${id}`, branch, isMain: false, loaded: true, sessions: [], ...extra })

/**
 * `env(projects, clock)`: env members to add or replace (a fake machine: see machine()); `handlers`: handlers to add or
 * replace (after action.shell); `settings`: the project's
 */
function setup(workflows, { runsDir = tempDir(), projects: given, hang = {}, history, fail = {}, env: more, handlers: extra = {}, settings = {} } = {}) {
  const projects = given ?? new ProjectState({ hub: new TopicHub(), store: { save() {}, remove() {} }, onSummariesChange() {} }, [{
    id: 'p1', name: 'Demo', settings, globalSessions: [], workflows,
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }, row('main1', 'main', { path: '/repo', isMain: true }), row('wt2', 'y')] }]
  }])
  const runs = new WorkflowRunStore(runsDir)
  let clock = 1_000
  const timers = []
  const ran = []
  const env = { now: () => clock, branchState: async () => 'none', call: async () => null, startSession: () => 's1', sessionStatus: () => undefined, shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) }
  if (more) Object.assign(env, more(projects))
  const shell = {
    run: async (ctx) => {
      ran.push(ctx.node.id)
      if (hang[ctx.node.id]) await hang[ctx.node.id].p
      if (fail[ctx.node.id]) throw new Error(`${ctx.node.id} broke`)
      return { port: 'next', outputs: { exitCode: 0, from: ctx.node.id } }
    }
  }
  let ids = 0
  const engine = new WorkflowEngine({
    projects, runs, env, handlers: { ...NODE_HANDLERS, 'action.shell': shell, ...extra }, newId: () => `run${++ids}`,
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } },
    ...(history ? { history } : {})
  })
  const tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } await flush() }
  return { engine, projects, runs, ran, timers, tick, runsDir, project: () => projects.require('p1'), get: (id) => runs.get('p1', id) }
}
const start = (s, subject = SUBJECT) => s.engine.start('p1', 'w1', { subject, inputs: {}, by: 'user' })
/** Lets pending promises (queue looks, loops, returns) run */
const settle = async () => { for (let i = 0; i < 30; i++) await flush() }

/**
 * A fake machine for the env (`m` is its state): agent sessions (startSession adds s1, s2… to their worktree; sessionStatus
 * from `m.statuses`, absent: working), dev stacks (`m.state` worktreeId → its stack's state; stack.usage counts them
 * against maxRunningStacks; `m.upGate`, stack.up waits for it; `m.sleepGate`, Start stack's poll) and the main checkout
 * (main1, on `m.main`; promote takes the worktree's branch; demote, waiting for `m.demoteGate`, puts it in <branch>-back)
 */
function machine() {
  const m = { started: [], statuses: new Map(), state: {}, calls: [], upGate: null, sleepGate: null, main: 'main', demoteGate: null, demotes: [] }
  const stack = (id) => {
    const st = m.state[id] ?? 'stopped'
    return { available: true, slug: id, port: 4100, containers: st === 'running' ? 1 : 0, upRunning: st === 'starting' || st === 'running', stopping: st === 'stopping', hasAdmin: false, created: true }
  }
  m.env = (projects) => ({
    startSession: (p) => {
      m.started.push(p)
      const id = `s${m.started.length}`
      projects.apply('p1', (d) => { d.repositories[0].worktrees.find((w) => w.id === p.worktreeId).sessions.push({ id, title: p.title ?? 'Agent', llm: { provider: 'claude' }, status: 'working', queue: [] }) })
      return id
    },
    sessionStatus: (_p, id) => {
      const v = m.statuses.get(id) ?? 'working'
      return v === 'gone' ? undefined : { status: v, running: true }
    },
    // As the real one: an aborted step stops waiting (a detached Start stack's poll ends)
    sleep: async (_ms, signal) => { if (m.sleepGate) await m.sleepGate.p; signal?.throwIfAborted() },
    call: async (_p, method, params) => {
      m.calls.push([method, params.worktreeId])
      if (method === 'stack.status') return stack(params.worktreeId)
      if (method === 'stack.up') {
        if (m.upGate) await m.upGate.p
        m.state[params.worktreeId] = 'starting'
        return null
      }
      if (method === 'stack.down') { m.state[params.worktreeId] = 'stopped'; return 0 }
      if (method === 'stack.usage') {
        const limit = projects.require('p1').settings.maxRunningStacks
        return { running: Object.values(m.state).filter((x) => x === 'starting' || x === 'running').length, max: typeof limit === 'number' ? limit : null }
      }
      return null
    },
    primaryFree: async () => m.main === 'main',
    promote: async (_p, worktreeId) => {
      let branch = ''
      projects.apply('p1', (d) => {
        const repo = d.repositories[0]
        branch = repo.worktrees.find((w) => w.id === worktreeId).branch
        repo.worktrees.find((w) => w.isMain).branch = branch
        repo.worktrees = repo.worktrees.filter((w) => w.id !== worktreeId)
      })
      m.main = branch
      return { mainWorktreeId: 'main1', branch, moved: [], notes: [], ignoredCount: 0 }
    },
    demote: async (_p, _r, branch) => {
      if (m.demoteGate) await m.demoteGate.p
      projects.apply('p1', (d) => {
        const repo = d.repositories[0]
        repo.worktrees.find((w) => w.isMain).branch = 'main'
        repo.worktrees.push(row(`${branch}-back`, branch))
      })
      m.main = 'main'
      m.demotes.push(branch)
      return { worktreeId: `${branch}-back`, path: `/${branch}-back`, moved: [], notes: [] }
    }
  })
  return m
}
/** t → the steps in a line → end; a Request decision goes on by ok (no: end) */
const steps = (list, over = {}) => {
  const nodes = [node('t', 'trigger.manual'), ...list, node('end', 'logic.end')]
  const edges = nodes.slice(0, -1).flatMap((n, i) => (n.kind === 'decide.request' ? [edge(n.id, 'ok', nodes[i + 1].id), edge(n.id, 'no', 'end')] : [edge(n.id, 'next', nodes[i + 1].id)]))
  return workflow(nodes, edges, over)
}
const ask = (id = 'ask') => node(id, 'decide.request', { question: 'Go on?', options: [{ key: 'ok', label: 'OK' }, { key: 'no', label: 'No' }] })
const answerOk = (s, id) => s.engine.answer('p1', id, s.get(id).steps.at(-1).nodeId, s.get(id).steps.length - 1, 'ok', 'desktop')
const shape = (r) => [r.status, r.wait?.kind ?? null, r.steps.map((x) => `${x.nodeId}:${x.status}${x.setAside ? ':aside' : ''}`)]

test('pause: the running step finishes, the run holds before its next step; resume goes on', async () => {
  const hold = latch()
  const s = setup([line()], { hang: { a: hold } })
  const r = start(s)
  await flush()
  const paused = s.engine.pause('p1', r.id, 'desktop')
  assert.deepEqual([paused.paused.by, typeof paused.paused.at], ['desktop', 'number'])
  hold.open()
  let now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'paused', ['t:succeeded', 'a:succeeded']])
  assert.equal(s.project().workflowRuns[0].paused, true)
  assert.equal(s.project().workflowRuns[0].status, 'waiting')
  assert.equal(s.timers.filter((t) => !t.cleared).length, 0, 'a pause has no timer')
  s.engine.resumeRun('p1', r.id, 'phone')
  now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:waiting']])
  assert.equal(now.paused, undefined)
  await s.tick(5 * 60_000)
  now = await s.engine.settled('p1', r.id)
  assert.equal(now.status, 'succeeded')
})

test('pause while a step waits: the wait goes on; the run holds once it resumes', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.pause('p1', r.id, 'desktop')
  assert.deepEqual(shape(s.get(r.id)), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:waiting']])
  await s.tick(5 * 60_000)
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'paused', ['t:succeeded', 'a:succeeded', 'w:succeeded']])
  assert.deepEqual(s.ran, ['a'], 'b has not run')
})

test('resume before the hold just clears the pause', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.pause('p1', r.id, 'desktop')
  s.engine.resumeRun('p1', r.id, 'desktop')
  await s.tick(5 * 60_000)
  assert.equal((await s.engine.settled('p1', r.id)).status, 'succeeded')
})

test('pause refusals', async () => {
  const s = setup([line({ settings: { concurrency: 'queue' } })])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  const queued = start(s)
  assert.equal(queued.status, 'queued')
  assert.equal(code(() => s.engine.pause('p1', queued.id, 'desktop')), "CONFLICT: a queued run hasn't started: cancel it instead")
  assert.equal(code(() => s.engine.resumeRun('p1', r.id, 'desktop')), "CONFLICT: the run isn't paused")
  s.engine.pause('p1', r.id, 'desktop')
  assert.equal(code(() => s.engine.pause('p1', r.id, 'desktop')), 'CONFLICT: the run is already paused')
  s.engine.cancel('p1', r.id)
  assert.equal(s.get(r.id).paused, undefined, 'an ended run is not paused')
  assert.equal(code(() => s.engine.pause('p1', r.id, 'desktop')), 'CONFLICT: the run already cancelled')
  assert.equal(code(() => s.engine.pause('p1', 'nope', 'desktop')), 'NOT_FOUND: No workflow run with id "nope"')
})

test('a pause survives a restart, held or not yet held', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.pause('p1', r.id, 'mcp', { terminalId: 'term1', reason: 'look first' })
  s.engine.stop()
  const again = setup([line()], { runsDir: s.runsDir, projects: s.projects })
  again.engine.recover()
  assert.deepEqual(again.get(r.id).paused.agent, { terminalId: 'term1', reason: 'look first' })
  // Its Wait timer was re-armed; once it fires the run holds
  await again.tick(5 * 60_000)
  let now = await again.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'paused', ['t:succeeded', 'a:succeeded', 'w:succeeded']])
  again.engine.stop()
  const third = setup([line()], { runsDir: s.runsDir, projects: s.projects })
  third.engine.recover()
  assert.deepEqual(shape(third.get(r.id)), ['waiting', 'paused', ['t:succeeded', 'a:succeeded', 'w:succeeded']])
  third.engine.resumeRun('p1', r.id, 'desktop')
  now = await third.engine.settled('p1', r.id)
  assert.equal(now.status, 'succeeded')
})

test('Mark complete on a waiting step: its one way out, outputs {}, the run goes on', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  const done = s.engine.completeStep('p1', r.id, 2, undefined, 'desktop')
  const w = done.steps[2]
  assert.deepEqual([w.status, w.port, w.outputs, w.manual.action, w.manual.by], ['succeeded', 'next', {}, 'complete', 'desktop'])
  assert.ok(s.timers.every((t) => t.cleared || t.fired), 'its timer is cleared')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual([now.status, s.ran], ['succeeded', ['a', 'b']])
})

test('Mark complete on a stuck running step: its late result is dropped', async () => {
  const hold = latch()
  const s = setup([line()], { hang: { a: hold } })
  const r = start(s)
  await flush()
  s.engine.completeStep('p1', r.id, 1, undefined, 'mcp', { terminalId: 'term2' })
  let now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:waiting']])
  assert.deepEqual(now.steps[1].outputs, {})
  assert.deepEqual(now.steps[1].manual.agent, { terminalId: 'term2' })
  hold.open()
  await flush()
  now = s.get(r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:waiting']], 'the old loop wrote nothing')
  assert.deepEqual(now.steps[1].outputs, {})
})

test('Mark complete needs a port on a step with several ways out; a Request decision goes by it', async () => {
  const w = workflow(
    [node('t', 'trigger.manual'), node('q', 'decide.request', { question: 'Ship?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }), node('ok', 'logic.end'), node('stop', 'logic.end', { outcome: 'failed' })],
    [edge('t', 'next', 'q'), edge('q', 'yes', 'ok'), edge('q', 'no', 'stop')]
  )
  const s = setup([w])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  assert.equal(s.project().pendingDecisions.length, 1)
  assert.equal(code(() => s.engine.completeStep('p1', r.id, 1, undefined, 'desktop')), 'BAD_REQUEST: choose how the step goes on: yes, no')
  assert.equal(code(() => s.engine.completeStep('p1', r.id, 1, 'maybe', 'desktop')), "BAD_REQUEST: maybe isn't one of the step's ways out: yes, no")
  s.engine.completeStep('p1', r.id, 1, 'no', 'desktop')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual([now.status, now.steps[1].port, now.steps[1].answeredBy], ['failed', 'no', undefined])
  assert.equal(s.project().pendingDecisions, undefined)
})

test('Mark complete on an approval gate skips the step without running it', async () => {
  const s = setup([line({ settings: { concurrency: 'skip', stepApproval: true } })])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  assert.equal(s.get(r.id).wait.gate, true)
  s.engine.completeStep('p1', r.id, 1, undefined, 'desktop')
  await s.engine.settled('p1', r.id)
  assert.deepEqual(s.ran, [])
  assert.deepEqual(shape(s.get(r.id)).at(2).slice(0, 3), ['t:succeeded', 'a:succeeded', 'w:waiting'])
})

test('step action refusals: wrong step, ended run, held pause, a promote in flight', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  assert.equal(code(() => s.engine.completeStep('p1', r.id, 1, undefined, 'desktop')), 'CONFLICT: that step is no longer the one the run is on')
  assert.equal(code(() => s.engine.completeStep('p1', r.id, 9, undefined, 'desktop')), 'CONFLICT: that step is no longer the one the run is on')
  s.engine.pause('p1', r.id, 'desktop')
  await s.tick(5 * 60_000)
  await s.engine.settled('p1', r.id)
  assert.equal(code(() => s.engine.completeStep('p1', r.id, 2, undefined, 'desktop')), 'CONFLICT: the run is paused before its next step: resume it first')
  s.engine.cancel('p1', r.id)
  assert.equal(code(() => s.engine.completeStep('p1', r.id, 2, undefined, 'desktop')), 'CONFLICT: the run already cancelled')

  const hold = latch()
  const p = setup([line()], { hang: { a: hold } })
  // A step that began a promote can't be stopped half-way
  p.engine['handlers']['action.shell'] = { run: async (ctx) => { ctx.primary.promoting({ repositoryId: 'r1', branch: 'x', mainWorktreeId: 'm', at: 1 }); await hold.p; return { port: 'next' } } }
  const pr = start(p)
  await flush()
  assert.equal(code(() => p.engine.completeStep('p1', pr.id, 1, undefined, 'desktop')), "CONFLICT: the step is moving a branch into the main checkout and can't be stopped half-way: wait for it")
  hold.open()
  await p.engine.settled('p1', pr.id)
})

test('a handler detached by a hand action writes nothing through its callbacks', async () => {
  const hold = latch()
  const s = setup([line()])
  const caught = []
  s.engine['handlers']['action.shell'] = {
    run: async (ctx) => {
      await hold.p
      for (const call of [() => ctx.stacks.starting(), () => ctx.primary.promoting({ repositoryId: 'r1', branch: 'x', mainWorktreeId: 'm', at: 1 }), () => ctx.stacks.record({ worktreeId: 'wt1', branch: 'x', at: 1 }), () => ctx.primary.claim('r1', 1)]) {
        try { call() } catch (err) { caught.push(err.message) }
      }
      return { port: 'next' }
    }
  }
  const r = start(s)
  await flush()
  s.engine.completeStep('p1', r.id, 1, undefined, 'desktop')
  await s.engine.settled('p1', r.id)
  hold.open()
  await flush()
  await flush()
  const now = s.get(r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:waiting']])
  assert.equal(now.steps[1].manual.action, 'complete')
  assert.deepEqual([now.steps[1].promotingAt, now.steps[1].stackStartingAt, now.primary, now.stacks], [undefined, undefined, undefined, undefined])
  assert.deepEqual(caught, ['the step was taken by hand', 'the step was taken by hand', 'the step was taken by hand'])
})

test('pause while an approval gate waits: Run step runs the gated step, then the run holds', async () => {
  const s = setup([line({ settings: { concurrency: 'skip', stepApproval: true } })])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  assert.equal(s.get(r.id).wait.gate, true)
  s.engine.pause('p1', r.id, 'desktop')
  s.engine.answer('p1', r.id, 'a', 1, 'run', 'desktop')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual(s.ran, ['a'])
  assert.deepEqual(shape(now), ['waiting', 'paused', ['t:succeeded', 'a:succeeded']])
})

test('a pause and resume made while a step hangs: the run goes on, not paused', async () => {
  const hold = latch()
  const s = setup([line()], { hang: { a: hold } })
  const r = start(s)
  await flush()
  s.engine.pause('p1', r.id, 'desktop')
  s.engine.resumeRun('p1', r.id, 'desktop')
  hold.open()
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:waiting']])
  assert.equal(now.paused, undefined)
})

test('Fail step: On error applies (fail ends the run; continue goes on)', async () => {
  let s = setup([line()])
  let r = start(s)
  await s.engine.settled('p1', r.id)
  const failed = s.engine.markStepFailed('p1', r.id, 2, 'desktop')
  assert.deepEqual([failed.status, failed.error, failed.steps[2].status, failed.steps[2].error, failed.steps[2].manual.action], ['failed', 'w: marked failed by you', 'failed', 'marked failed by you', 'fail'])
  assert.equal((await s.engine.settled('p1', r.id)).status, 'failed')
  assert.ok(s.timers.every((t) => t.cleared || t.fired), 'its timer is cleared')

  const cont = line()
  cont.nodes[2] = node('w', 'logic.wait', { minutes: 5 }, { onError: 'continue' })
  s = setup([cont])
  r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.markStepFailed('p1', r.id, 2, 'mcp', { terminalId: 't9' })
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual([now.status, now.steps[2].error, s.ran], ['succeeded', 'marked failed by an agent', ['a', 'b']])
  assert.deepEqual(now.steps[2].manual.agent, { terminalId: 't9' })
})

test('Fail step on a stuck running step: its late result is dropped', async () => {
  const hold = latch()
  const s = setup([line()], { hang: { a: hold } })
  const r = start(s)
  await flush()
  s.engine.markStepFailed('p1', r.id, 1, 'desktop')
  let now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['failed', null, ['t:succeeded', 'a:failed']])
  hold.open()
  await flush()
  now = s.get(r.id)
  assert.deepEqual([shape(now), now.error], [['failed', null, ['t:succeeded', 'a:failed']], 'a: marked failed by you'], 'the old loop wrote nothing')
})

test('Retry step: the record is set aside and the step runs again in a new one', async () => {
  const hold = latch()
  const s = setup([line()], { hang: { a: hold } })
  const r = start(s)
  await flush()
  s.engine.retryStep('p1', r.id, 1, 'desktop')
  // The new record's handler waits on the same latch; opening it lets both return, and only the new one counts
  hold.open()
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:cancelled:aside', 'a:succeeded', 'w:waiting']])
  assert.equal(now.steps[1].manual.action, 'retry')
  assert.equal(now.startAt, undefined)
  assert.deepEqual(s.ran, ['a', 'a'], 'a ran once more')
})

test('Retry step on a waiting step: a fresh wait in a new record; refused once the run ended', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.retryStep('p1', r.id, 2, 'desktop')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:cancelled:aside', 'w:waiting']])
  assert.equal(s.timers.filter((t) => !t.cleared && !t.fired).length, 1, 'one timer: the new wait')
  s.engine.cancel('p1', r.id)
  assert.equal(code(() => s.engine.retryStep('p1', r.id, 3, 'desktop')), 'CONFLICT: the run already cancelled')
  assert.equal(code(() => s.engine.markStepFailed('p1', r.id, 3, 'desktop')), 'CONFLICT: the run already cancelled')
})

test('Retry step survives a restart before its new record', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  // Stop before the retry's loop can make its record: store startAt by hand as retryStep would
  s.engine.stop()
  const stored = s.get(r.id)
  Object.assign(stored.steps[2], { status: 'cancelled', setAside: true, endedAt: 1 })
  stored.status = 'running'
  delete stored.wait
  stored.startAt = { nodeId: 'w' }
  s.runs.save(stored)
  const again = setup([line()], { runsDir: s.runsDir, projects: s.projects })
  again.engine.recover()
  const now = await again.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:cancelled:aside', 'w:waiting']])
})

test('step actions are refused while a Return moves the branch out of the main checkout', async () => {
  const m = machine()
  const s = setup([steps([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask(), node('ret', 'action.returnFromPrimary'), ask('ask2')])], { env: m.env })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  assert.equal(s.get(r.id).primary?.branch, 'x')
  m.demoteGate = latch()
  answerOk(s, r.id)
  await settle()
  const at = s.get(r.id).steps.length - 1
  assert.equal(s.get(r.id).steps[at].nodeId, 'ret')
  assert.equal(typeof s.get(r.id).steps[at].demotingAt, 'number')
  const refused = "CONFLICT: the step is moving the branch out of the main checkout and can't be stopped half-way: wait for it"
  assert.equal(code(() => s.engine.completeStep('p1', r.id, at, undefined, 'desktop')), refused)
  assert.equal(code(() => s.engine.retryStep('p1', r.id, at, 'desktop')), refused)
  assert.equal(code(() => s.engine.markStepFailed('p1', r.id, at, 'desktop')), refused)
  m.demoteGate.open()
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual([now.wait?.kind, now.steps.at(-1).nodeId, now.primary, now.subject.worktreeId, m.demotes], ['decision', 'ask2', undefined, 'x-back', ['x']])
})

test('Retry a Start agents step with reuse: the set-aside pass is not reused, the retry starts fresh sessions', async () => {
  const m = machine()
  const team = node('team', 'action.startAgents', { agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'nami', prompt: 'Plan' }], wait: true, reuse: true })
  const s = setup([steps([team])], { env: m.env })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  assert.equal(s.get(r.id).wait.kind, 'sessions')
  s.engine.retryStep('p1', r.id, 1, 'desktop')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'sessions', ['t:succeeded', 'team:cancelled:aside', 'team:waiting']])
  assert.equal(m.started.length, 4, 'two new sessions')
  assert.deepEqual(now.wait.sessionIds, ['s3', 's4'])
})

test('Retry a Start agent step with reuse starts a fresh session', async () => {
  const m = machine()
  const s = setup([steps([node('one', 'action.startAgent', { prompt: 'Review', wait: true, reuse: true })])], { env: m.env })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.retryStep('p1', r.id, 1, 'desktop')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual([shape(now), now.wait.sessionId, m.started.length], [['waiting', 'session', ['t:succeeded', 'one:cancelled:aside', 'one:waiting']], 's2', 2])
})

test('Start stack: refused while stack.up runs; Mark complete is allowed while it waits for the stack to run', async () => {
  const m = machine()
  const s = setup([steps([node('st', 'action.startStack', {}), ask()])], { env: m.env, settings: { maxRunningStacks: 2 } })
  m.upGate = latch()
  m.sleepGate = latch()
  const r = start(s)
  await settle()
  assert.ok(m.calls.some(([method]) => method === 'stack.up'), 'stack.up began')
  assert.equal(code(() => s.engine.completeStep('p1', r.id, 1, undefined, 'desktop')), "CONFLICT: the step is starting a dev stack and can't be stopped half-way: wait for it")
  m.upGate.open()
  await settle()
  // stack.up returned: the step polls (its sleep hangs) until the stack runs
  assert.equal(s.get(r.id).steps[1].status, 'running')
  s.engine.completeStep('p1', r.id, 1, undefined, 'desktop')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'decision', ['t:succeeded', 'st:succeeded', 'ask:waiting']])
  assert.deepEqual(now.stacks?.map((x) => x.worktreeId), ['wt1'], 'the stack it started is still the run\'s to stop')
  m.sleepGate.open()
  await settle()
  assert.deepEqual(shape(s.get(r.id)), ['waiting', 'decision', ['t:succeeded', 'st:succeeded', 'ask:waiting']], 'the old loop wrote nothing')
})

test('Mark complete on a session wait and on a sessions wait: the sessions stay, the run goes on', async () => {
  for (const step of [node('one', 'action.startAgent', { prompt: 'Review', wait: true }), node('team', 'action.startAgents', { agents: [{ key: 'luffy', prompt: 'Review' }, { key: 'nami', prompt: 'Plan' }], wait: true })]) {
    const m = machine()
    const s = setup([steps([step, ask()])], { env: m.env })
    const r = start(s)
    await s.engine.settled('p1', r.id)
    assert.equal(s.get(r.id).wait.kind, step.kind === 'action.startAgent' ? 'session' : 'sessions')
    s.engine.completeStep('p1', r.id, 1, undefined, 'desktop')
    const now = await s.engine.settled('p1', r.id)
    assert.deepEqual(shape(now), ['waiting', 'decision', ['t:succeeded', `${step.id}:succeeded`, 'ask:waiting']])
    // A session settling later doesn't move the run
    for (const id of ['s1', 's2']) m.statuses.set(id, 'done')
    await s.tick(60 * 60_000)
    assert.deepEqual(shape(s.get(r.id)), shape(now))
  }
})

test('Mark complete on a run wait: the child keeps running, the parent gets a note, the child ending later leaves it be', async () => {
  const parent = steps([node('sub', 'action.runWorkflow', { workflowId: 'w2', wait: true }), ask()])
  const child = { ...steps([node('w', 'logic.wait', { minutes: 5 })]), id: 'w2', name: 'Child' }
  const s = setup([parent, child])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  const childId = s.get(r.id).wait.runId
  assert.equal(s.get(childId).status, 'waiting')
  s.engine.completeStep('p1', r.id, 1, undefined, 'desktop')
  let now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'decision', ['t:succeeded', 'sub:succeeded', 'ask:waiting']])
  assert.ok(now.notes.some((n) => (n.text ?? n).includes(`Left the run ${childId} going: sub no longer waits on it`)), JSON.stringify(now.notes))
  assert.equal(s.get(childId).status, 'waiting', 'the child keeps going')
  await s.tick(5 * 60_000)
  assert.equal((await s.engine.settled('p1', childId)).status, 'succeeded')
  await settle()
  now = s.get(r.id)
  assert.deepEqual(shape(now), ['waiting', 'decision', ['t:succeeded', 'sub:succeeded', 'ask:waiting']])
})

test('Mark complete on a stack slot queue wait: the next in line goes', async () => {
  const m = machine()
  const s = setup([steps([node('st', 'action.startStack', { waitUntilRunning: false }), ask()], { settings: { concurrency: 'parallel' } })], { env: m.env, settings: { maxRunningStacks: 1 } })
  m.state.other = 'running'
  const a = start(s)
  await s.engine.settled('p1', a.id)
  const b = start(s, { repositoryId: 'r1', worktreeId: 'wt2' })
  await s.engine.settled('p1', b.id)
  assert.deepEqual([s.get(a.id).wait.kind, s.get(b.id).wait.kind], ['stackSlot', 'stackSlot'])
  m.state.other = 'stopped'
  s.engine.completeStep('p1', a.id, 1, undefined, 'desktop')
  await settle()
  assert.deepEqual(shape(s.get(a.id)), ['waiting', 'decision', ['t:succeeded', 'st:succeeded', 'ask:waiting']])
  assert.deepEqual(shape(s.get(b.id)), ['waiting', 'decision', ['t:succeeded', 'st:succeeded', 'ask:waiting']])
  assert.deepEqual(m.calls.filter(([method]) => method === 'stack.up').map(([, id]) => id), ['wt2'])
})

test('Mark complete on a main checkout queue wait: the next in line goes', async () => {
  const m = machine()
  const s = setup([steps([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()], { settings: { concurrency: 'parallel' } })], { env: m.env })
  m.main = 'busy'
  const a = start(s)
  await s.engine.settled('p1', a.id)
  const b = start(s, { repositoryId: 'r1', worktreeId: 'wt2' })
  await s.engine.settled('p1', b.id)
  assert.deepEqual([s.get(a.id).wait.kind, s.get(b.id).wait.kind], ['primary', 'primary'])
  m.main = 'main'
  s.engine.completeStep('p1', a.id, 1, undefined, 'desktop')
  await settle()
  assert.deepEqual([shape(s.get(a.id)), s.get(a.id).primary], [['waiting', 'decision', ['t:succeeded', 'pr:succeeded', 'ask:waiting']], undefined])
  assert.deepEqual([shape(s.get(b.id)), s.get(b.id).primary?.branch], [['waiting', 'decision', ['t:succeeded', 'pr:succeeded', 'ask:waiting']], 'y'])
})

test('Fail step with On error route goes by the error port', async () => {
  const w = workflow(
    [node('t', 'trigger.manual'), node('w', 'logic.wait', { minutes: 5 }, { onError: 'route' }), node('b', 'action.shell', { command: 'two' }), node('x', 'action.shell', { command: 'fix' }), node('end', 'logic.end')],
    [edge('t', 'next', 'w'), edge('w', 'next', 'b'), edge('w', 'error', 'x'), edge('b', 'next', 'end'), edge('x', 'next', 'end')]
  )
  const s = setup([w])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.markStepFailed('p1', r.id, 1, 'desktop')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual([now.status, now.steps[1].status, now.steps[1].port, s.ran], ['succeeded', 'failed', 'error', ['x']])
})

test('Run from here: a failed run continues in place on the saved workflow, from a step it reached', async () => {
  const fail = { b: true }
  const s = setup([line()], { fail })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  await s.tick(5 * 60_000)
  let now = await s.engine.settled('p1', r.id)
  assert.deepEqual([now.status, now.error], ['failed', 'b: b broke'])
  // The user fixes the workflow (version 2) and runs it again from b
  delete fail.b
  s.projects.apply('p1', (d) => { d.workflows[0].version = 2; d.workflows[0].nodes[3].config.command = 'fixed' })
  const again = s.engine.runFrom('p1', r.id, 3, 'desktop')
  assert.deepEqual([again.status, again.error, again.endedAt, again.workflowVersion], ['running', undefined, undefined, 2])
  assert.equal(again.snapshot.nodes[3].config.command, 'fixed')
  now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['succeeded', null, ['t:succeeded', 'a:succeeded', 'w:succeeded', 'b:failed:aside', 'b:succeeded', 'end:succeeded']])
  assert.deepEqual([now.steps[3].manual.action, now.steps[3].manual.by], ['runFrom', 'desktop'])
  assert.ok(now.notes.some((n) => n === 'Ran again from b (Run command) on version 2 by you'), now.notes.join('\n'))
  assert.equal(s.project().workflows[0].lastRun.status, 'succeeded')
})

test('Run from here from an earlier step sets aside every later record; values come from the live ones', async () => {
  const s = setup([line()], { fail: { b: true } })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  await s.tick(5 * 60_000)
  await s.engine.settled('p1', r.id)
  s.engine.runFrom('p1', r.id, 1, 'desktop')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded:aside', 'w:succeeded:aside', 'b:failed:aside', 'a:succeeded', 'w:waiting']])
})

test('Run from here refusals', async () => {
  const s = setup([line({ settings: { concurrency: 'skip' } })], { fail: { b: true } })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 1, 'desktop')), 'CONFLICT: the run is still going')
  await s.tick(5 * 60_000)
  await s.engine.settled('p1', r.id)
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 7, 'desktop')), 'BAD_REQUEST: choose a step the run reached that is not set aside')
  // Another run of the workflow on the same worktree
  const other = start(s)
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 3, 'desktop')), 'CONFLICT: another Ship run is active on this worktree')
  s.engine.cancel('p1', other.id)
  // The step's node was removed from the saved workflow
  s.projects.apply('p1', (d) => {
    const w = d.workflows[0]
    w.nodes = w.nodes.filter((n) => n.id !== 'b')
    w.edges = [...w.edges.filter((e) => e.from.node !== 'b' && e.to.node !== 'b'), edge('w', 'next', 'end')]
  })
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 3, 'desktop')), 'BAD_REQUEST: b is no longer in the workflow')
  s.projects.apply('p1', (d) => { d.workflows[0].enabled = false })
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 1, 'desktop')), 'BAD_REQUEST: the workflow is off: turn it on first')
  s.projects.apply('p1', (d) => { d.workflows[0].enabled = true; d.repositories[0].worktrees = [] })
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 1, 'desktop')), "NOT_FOUND: the run's worktree is gone")
  // A succeeded run can't run again
  const ok = setup([line()])
  const done = start(ok)
  await ok.engine.settled('p1', done.id)
  await ok.tick(5 * 60_000)
  await ok.engine.settled('p1', done.id)
  assert.equal(code(() => ok.engine.runFrom('p1', done.id, 1, 'desktop')), 'CONFLICT: only a failed or cancelled run can run again')
})

test('Run from here on a cancelled run', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.cancel('p1', r.id, { terminalId: 'x' })
  s.engine.runFrom('p1', r.id, 2, 'phone')
  const now = await s.engine.settled('p1', r.id)
  assert.deepEqual([now.status, now.cancelledBy], ['waiting', undefined])
  assert.deepEqual(shape(now)[2], ['t:succeeded', 'a:succeeded', 'w:cancelled:aside', 'w:waiting'])
})

test('Run from here is refused while a cancelled Promote is still moving the branch (it may yet change the hold)', async () => {
  const m = machine()
  const gate = latch()
  const s = setup([steps([node('pr', 'action.promote', { timeoutMinutes: 5 }), ask()])], {
    env: (projects) => {
      const e = m.env(projects)
      const promote = e.promote
      return { ...e, promote: async (...a) => { await gate.p; return promote(...a) } }
    }
  })
  const r = start(s)
  await settle()
  assert.equal(typeof s.get(r.id).steps[1].promotingAt, 'number')
  s.engine.cancel('p1', r.id)
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 1, 'desktop')), 'CONFLICT: the run is still stopping its last step: try again in a moment')
  gate.open()
  await s.engine.settled('p1', r.id)
  // The promote returned after the cancel: its branch went back (autoReturn), so the run can go again
  assert.deepEqual([s.get(r.id).primary, m.demotes], [undefined, ['x']])
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 1, 'desktop')), 'ok')
})

test('Run from here on a cancelled run whose shell handler hangs: it goes, and the late result is dropped', async () => {
  const hold = latch()
  let calls = 0
  const once = { run: async (ctx) => { if (ctx.node.id === 'a' && ++calls === 1) { await hold.p; return { port: 'next', outputs: { late: true } } } return { port: 'next', outputs: { from: ctx.node.id } } } }
  const s = setup([line()], { handlers: { 'action.shell': once } })
  const r = start(s)
  await flush()
  s.engine.cancel('p1', r.id)
  s.engine.runFrom('p1', r.id, 1, 'desktop')
  let now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:cancelled:aside', 'a:succeeded', 'w:waiting']])
  hold.open()
  await settle()
  now = s.get(r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:cancelled:aside', 'a:succeeded', 'w:waiting']])
  assert.deepEqual([now.steps[1].outputs, now.steps[2].outputs], [undefined, { from: 'a' }])
  await s.tick(5 * 60_000)
  assert.equal((await s.engine.settled('p1', r.id)).status, 'succeeded')
})

test('Run from here right after settled() resolves on a failure (its loop may not have returned yet)', async () => {
  const fail = { b: true }
  const s = setup([line()], { fail })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  void s.tick(5 * 60_000)
  const failed = await s.engine.settled('p1', r.id)
  assert.equal(failed.status, 'failed')
  delete fail.b
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 3, 'desktop')), 'ok')
  const now = await s.engine.settled('p1', r.id)
  await settle()
  assert.deepEqual(shape(s.get(r.id)), ['succeeded', null, ['t:succeeded', 'a:succeeded', 'w:succeeded', 'b:failed:aside', 'b:succeeded', 'end:succeeded']])
  assert.equal(now.status, 'succeeded')
})

test('Run from here is refused while the run still holds the main checkout or dev stacks from its last pass', async () => {
  const s = setup([line()], { fail: { b: true } })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  await s.tick(5 * 60_000)
  await s.engine.settled('p1', r.id)
  const refused = 'CONFLICT: the run is still giving back its main checkout or stopping its dev stacks: try again in a moment'
  const stored = s.get(r.id)
  s.runs.save({ ...stored, primary: { repositoryId: 'r1', branch: 'x', worktreeId: 'wt1', at: 1 } })
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 3, 'desktop')), refused)
  s.runs.save({ ...stored, stacks: [{ worktreeId: 'wt1', at: 1 }] })
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 3, 'desktop')), refused)
  s.runs.save(stored)
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 3, 'desktop')), 'ok')
})

test('a restart mid-step after Run from here on a rewired workflow runs the chosen step again, not the rewired next one', async () => {
  const hold = latch()
  const s = setup([line()], { fail: { b: true }, hang: { b: hold } })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  await s.tick(5 * 60_000)
  hold.open()
  await s.engine.settled('p1', r.id)
  // Rewired: a → b; w is no longer after a. Run from w (its record runs, then the server stops mid-step)
  s.projects.apply('p1', (d) => { const w = d.workflows[0]; w.edges = [...w.edges.filter((e) => e.from.node !== 'a'), edge('a', 'next', 'b')] })
  s.engine.runFrom('p1', r.id, 2, 'desktop')
  await s.engine.settled('p1', r.id)
  s.engine.stop()
  // Stored as a crash would leave it: w's new record running
  const stored = s.get(r.id)
  Object.assign(stored.steps.at(-1), { status: 'running' })
  stored.status = 'running'
  delete stored.wait
  s.runs.save(stored)
  const again = setup([line()], { runsDir: s.runsDir, projects: s.projects })
  again.engine.recover()
  const now = await again.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:succeeded:aside', 'b:failed:aside', 'w:waiting']])
})

test('lastRun: an older run that runs again is the workflow\'s last run while it goes', async () => {
  const s = setup([line()], { fail: { b: true } })
  const r1 = start(s)
  await s.engine.settled('p1', r1.id); await s.tick(5 * 60_000); await settle()
  const r2 = start(s)
  await s.engine.settled('p1', r2.id); await s.tick(5 * 60_000); await settle()
  assert.deepEqual([s.get(r1.id).status, s.get(r2.id).status, s.project().workflows[0].lastRun.id], ['failed', 'failed', r2.id])
  s.engine.runFrom('p1', r1.id, 1, 'desktop')
  await s.engine.settled('p1', r1.id)
  assert.deepEqual([s.project().workflows[0].lastRun.id, s.project().workflows[0].lastRun.status], [r1.id, 'running'], 'a time wait shows as running')
  await s.tick(5 * 60_000); await settle()
  assert.deepEqual([s.project().workflows[0].lastRun.id, s.project().workflows[0].lastRun.status], [r1.id, 'failed'])
})

test('reportFinding refuses a session of a set-aside pass', async () => {
  const m = machine()
  const s = setup([steps([node('one', 'action.startAgent', { prompt: 'Review', wait: true })])], { env: m.env })
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.retryStep('p1', r.id, 1, 'desktop')
  await s.engine.settled('p1', r.id)
  assert.deepEqual(s.engine.reportFinding('p1', r.id, 'one', 's1', { severity: 'minor', title: 'Old' }), { ok: false, message: "this session's pass was set aside: its findings no longer count" })
  assert.equal(s.engine.reportFinding('p1', r.id, 'one', 's2', { severity: 'minor', title: 'New' }).ok, true)
})

test('Run from here at an earlier fixer works the findings of the live reviewer pass, not a set-aside one', async () => {
  const m = machine()
  let checks = 0
  const check = { run: async () => { if (++checks >= 2) throw new Error('still broken'); return { port: 'next', outputs: {} } } }
  // t → rev (Start agent) → fix (Work through findings of rev) → chk → w (Wait) → back to rev
  const w = workflow(
    [node('t', 'trigger.manual'), node('rev', 'action.startAgent', { prompt: 'Review', wait: true }), node('fix', 'action.workFindings', { from: ['rev'], where: 'new', prompt: 'Fix {{ finding.title }}' }), node('chk', 'action.shell', { command: 'check' }), node('w', 'logic.wait', { minutes: 1 })],
    [edge('t', 'next', 'rev'), edge('rev', 'next', 'fix'), edge('fix', 'next', 'chk'), edge('chk', 'next', 'w'), edge('w', 'next', 'rev')]
  )
  const s = setup([w], { env: m.env, handlers: { 'action.shell': check } })
  const r = start(s)
  const done = (id) => s.engine.onSessionStatus('p1', id, 'done')
  // First pass: rev (record 1, s1) reports A; fix (record 2, s2) works A
  await s.engine.settled('p1', r.id)
  s.engine.reportFinding('p1', r.id, 'rev', 's1', { severity: 'critical', title: 'A' })
  done('s1')
  await s.engine.settled('p1', r.id)
  done('s2')
  // chk and w go back to rev (record 5, s3) reports B; fix (record 6, s4) works B; chk fails the run
  await s.engine.settled('p1', r.id)
  await s.tick(60_000)
  await s.engine.settled('p1', r.id)
  s.engine.reportFinding('p1', r.id, 'rev', 's3', { severity: 'critical', title: 'B' })
  done('s3')
  await s.engine.settled('p1', r.id)
  done('s4')
  let now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['failed', null, ['t:succeeded', 'rev:succeeded', 'fix:succeeded', 'chk:succeeded', 'w:succeeded', 'rev:succeeded', 'fix:succeeded', 'chk:failed']])
  const [a, b] = now.findings
  assert.deepEqual([a.title, a.pass, b.title, b.pass], ['A', 1, 'B', 5])
  // Run from the first fix: rev's live pass is record 1, so the fixer works A again (not B, of the set-aside record 5)
  s.engine.runFrom('p1', r.id, 2, 'desktop')
  now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now)[2].slice(2), ['fix:succeeded:aside', 'chk:succeeded:aside', 'w:succeeded:aside', 'rev:succeeded:aside', 'fix:succeeded:aside', 'chk:failed:aside', 'fix:waiting'])
  assert.deepEqual(now.steps.at(-1).progress.ids, [a.id])
  assert.equal(m.started.at(-1).prompt, 'Fix A')
  assert.equal(now.findings.length, 2, 'the old findings stay')
})

test('v2: the workflowRunHandling capability and its methods', async () => {
  assert.equal(CAPABILITY.workflowRunHandling, 'workflowRunHandling')
  assert.ok(STATIC_CAPABILITIES.includes('workflowRunHandling'))
  const s = setup([line()])
  const ctx = { projects: s.projects, workflows: s.engine, workflowRuns: s.runs, clientKind: 'phone' }
  const r = start(s)
  await s.engine.settled('p1', r.id)
  const call = (m, p, c = ctx) => workflowHandlers[m]({ projectId: 'p1', runId: r.id, ...p }, c)
  // t, a, then w waits (record 2)
  assert.equal(call('workflowRun.pause', {}).run.paused.by, 'phone')
  assert.equal(call('workflowRun.resume', {}).run.paused, undefined)
  assert.throws(() => call('workflowRun.completeStep', { step: -1 }), (e) => e.code === 'BAD_REQUEST' && e.message === 'step must be a whole number from 0')
  assert.throws(() => call('workflowRun.completeStep', { step: 2, port: 'x'.repeat(31) }), (e) => e.code === 'BAD_REQUEST' && e.message === 'port is longer than 30 characters')
  assert.throws(() => call('workflowRun.retryStep', { step: 1.5 }), (e) => e.code === 'BAD_REQUEST')
  assert.throws(() => call('workflowRun.pause', { runId: 'nope' }), (e) => e.code === 'NOT_FOUND')
  for (const m of ['workflowRun.pause', 'workflowRun.resume', 'workflowRun.completeStep', 'workflowRun.failStep', 'workflowRun.retryStep', 'workflowRun.runFrom']) {
    assert.throws(() => call(m, { projectId: 'nope', step: 0 }), (e) => e.code === 'NOT_FOUND', m)
  }
  // Retry w: record 2 set aside, w waits again in record 3
  assert.equal(call('workflowRun.retryStep', { step: 2 }).run.steps[2].setAside, true)
  let now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:cancelled:aside', 'w:waiting']])
  assert.equal(now.steps[2].manual.by, 'phone')
  // Fail w: the run fails; Run from a goes again
  assert.equal(call('workflowRun.failStep', { step: 3 }).run.status, 'failed')
  await s.engine.settled('p1', r.id)
  assert.equal(call('workflowRun.runFrom', { step: 1 }).run.status, 'running')
  now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded:aside', 'w:cancelled:aside', 'w:failed:aside', 'a:succeeded', 'w:waiting']])
  // An MCP caller acts as mcp, its session and reason kept
  const mcp = { ...ctx, clientKind: undefined, attribution: { actor: { kind: 'mcp', terminalId: 'term-9', sessionTitle: 'Helper' }, reason: 'stuck' } }
  const done = call('workflowRun.completeStep', { step: 5 }, mcp).run.steps[5].manual
  assert.deepEqual([done.action, done.by, done.agent?.terminalId, done.agent?.reason], ['complete', 'mcp', 'term-9', 'stuck'])
  now = await s.engine.settled('p1', r.id)
  assert.equal(now.status, 'succeeded')
  // A desktop window sends no client kind
  const r2 = start(s)
  await s.engine.settled('p1', r2.id)
  assert.equal(workflowHandlers['workflowRun.pause']({ projectId: 'p1', runId: r2.id }, { ...ctx, clientKind: undefined }).run.paused.by, 'desktop')
})

test("Run from here's concurrency refusal names the run's key: a worktree's, or the project's", async () => {
  // t → w (Wait) → end, runs with or without a worktree; a run fails by Fail step on w
  const w = workflow([node('t', 'trigger.manual', { allowNoWorktree: true }), node('w', 'logic.wait', { minutes: 5 }), node('end', 'logic.end')], [edge('t', 'next', 'w'), edge('w', 'next', 'end')])
  const s = setup([w])
  const failed = async (subject) => {
    const r = start(s, subject)
    await s.engine.settled('p1', r.id)
    s.engine.markStepFailed('p1', r.id, 1, 'desktop')
    assert.equal((await s.engine.settled('p1', r.id)).status, 'failed')
    return r
  }
  const r = await failed(SUBJECT)
  // Its subject gone (a dropped hold), its key still the worktree it started on
  s.runs.save({ ...s.get(r.id), subject: null })
  const other = start(s)
  assert.equal(code(() => s.engine.runFrom('p1', r.id, 1, 'desktop')), 'CONFLICT: another Ship run is active on this worktree')
  s.engine.cancel('p1', other.id)
  // A run with no worktree at all
  const free = await failed(null)
  const busy = start(s, null)
  assert.equal(code(() => s.engine.runFrom('p1', free.id, 1, 'desktop')), 'CONFLICT: another Ship run is active in this project')
  s.engine.cancel('p1', busy.id)
})

// ——— run notes for hand actions ———

const AGENT = { terminalId: 'term1', sessionTitle: 'Reviewer', reason: 'look first' }

test('notes: pause and resume, by you and by an agent with its reason', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.pause('p1', r.id, 'desktop')
  s.engine.resumeRun('p1', r.id, 'phone')
  s.engine.pause('p1', r.id, 'mcp', AGENT)
  s.engine.resumeRun('p1', r.id, 'mcp', { terminalId: 'term2' })
  s.engine.pause('p1', r.id, 'mcp')
  assert.deepEqual(s.get(r.id).notes, ['Paused by you', 'Resumed by you', 'Paused by Reviewer (agent): look first', 'Resumed by an agent', 'Paused by an agent'])
})

test('notes: Mark complete, with its port only when the step has more than one way out', async () => {
  let s = setup([line()])
  let r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.completeStep('p1', r.id, 2, undefined, 'desktop')
  assert.deepEqual((await s.engine.settled('p1', r.id)).notes, ['Marked w complete by you'])

  s = setup([steps([ask()])])
  r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.completeStep('p1', r.id, 1, 'no', 'mcp', AGENT)
  assert.deepEqual((await s.engine.settled('p1', r.id)).notes, ['Marked ask complete (by no) by Reviewer (agent): look first'])
})

test('notes: Fail step and Retry step', async () => {
  let s = setup([line()])
  let r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.markStepFailed('p1', r.id, 2, 'desktop')
  assert.deepEqual((await s.engine.settled('p1', r.id)).notes, ['Marked w failed by you'])

  s = setup([line()])
  r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.markStepFailed('p1', r.id, 2, 'mcp', AGENT)
  assert.deepEqual((await s.engine.settled('p1', r.id)).notes, ['Marked w failed by Reviewer (agent): look first'])

  s = setup([line()])
  r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.retryStep('p1', r.id, 2, 'web')
  s.engine.retryStep('p1', r.id, 3, 'mcp', AGENT)
  assert.deepEqual((await s.engine.settled('p1', r.id)).notes, ['Retried w by you', 'Retried w by Reviewer (agent): look first'])
})

test('notes: Run from here names who ran it again', async () => {
  const s = setup([line()])
  const r = start(s)
  await s.engine.settled('p1', r.id)
  s.engine.markStepFailed('p1', r.id, 2, 'desktop')
  await s.engine.settled('p1', r.id)
  s.engine.runFrom('p1', r.id, 2, 'mcp', AGENT)
  await s.engine.settled('p1', r.id)
  assert.deepEqual(s.get(r.id).notes, ['Marked w failed by you', 'Ran again from w (Wait) on version 1 by Reviewer (agent): look first'])
})

test('notes: a pause and resume made while a step hangs survive the loop saving its older copy', async () => {
  const hold = latch()
  const s = setup([line()], { hang: { a: hold } })
  const r = start(s)
  await flush()
  s.engine.pause('p1', r.id, 'desktop')
  hold.open()
  let now = await s.engine.settled('p1', r.id)
  assert.deepEqual(shape(now), ['waiting', 'paused', ['t:succeeded', 'a:succeeded']])
  assert.deepEqual(now.notes, ['Paused by you'])
  s.engine.resumeRun('p1', r.id, 'mcp', AGENT)
  // The loop that held its copy since before the pause keeps saving it; neither note is lost, nor written twice
  const again = latch()
  const t = setup([line()], { hang: { a: again } })
  const r2 = start(t)
  await flush()
  t.engine.pause('p1', r2.id, 'desktop')
  t.engine.resumeRun('p1', r2.id, 'phone')
  again.open()
  now = await t.engine.settled('p1', r2.id)
  assert.deepEqual(shape(now), ['waiting', 'time', ['t:succeeded', 'a:succeeded', 'w:waiting']])
  assert.deepEqual(now.notes, ['Paused by you', 'Resumed by you'])
  await t.tick(5 * 60_000)
  now = await t.engine.settled('p1', r2.id)
  assert.deepEqual([now.status, now.notes], ['succeeded', ['Paused by you', 'Resumed by you']])
  now = await s.engine.settled('p1', r.id)
  assert.deepEqual(now.notes, ['Paused by you', 'Resumed by Reviewer (agent): look first'])
})
