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
