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

function setup(workflows, { runsDir = tempDir(), projects: given, hang = {}, history, fail = {} } = {}) {
  const projects = given ?? new ProjectState({ hub: new TopicHub(), store: { save() {}, remove() {} }, onSummariesChange() {} }, [{
    id: 'p1', name: 'Demo', settings: {}, globalSessions: [], workflows,
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }]
  }])
  const runs = new WorkflowRunStore(runsDir)
  let clock = 1_000
  const timers = []
  const ran = []
  const env = { now: () => clock, branchState: async () => 'none', call: async () => null, startSession: () => 's1', sessionStatus: () => undefined, shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) }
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
    projects, runs, env, handlers: { ...NODE_HANDLERS, 'action.shell': shell }, newId: () => `run${++ids}`,
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } },
    ...(history ? { history } : {})
  })
  const tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } await flush() }
  return { engine, projects, runs, ran, timers, tick, runsDir, project: () => projects.require('p1'), get: (id) => runs.get('p1', id) }
}
const start = (s) => s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: {}, by: 'user' })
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
