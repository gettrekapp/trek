// scripts/serverWorkflowTriggers.test.mjs — the workflows' trigger router (server/src/workflows/triggers.ts, W3a)
// over a real engine and run store: which workflow an event starts, on which worktree, and what a refused start leaves.
import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkerSessionWatch, workerTriggerEvent } from '../server/src/workers/sessionWatch.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { LOOP_GUARD_MS, LOOP_GUARD_STARTS, clockTime, createTriggerRouter, listeningWorkflowIds, prTriggerEventOf, searchTriggers, ticketListeners, ticketTriggerEventOf, ticketTriggerMatches, viewLookups, workflowsListening, worktreeOnBranch } from '../server/src/workflows/triggers.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { HeldEvents } from '../server/src/workflows/heldEvents.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
/** A workflow `id`: its trigger `t`, then End */
const flow = (id, trigger, over = {}) => ({
  id, name: id, enabled: true, version: 1, inputs: [], nodes: [trigger, node('end', 'logic.end')],
  edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }], settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0, ...over
})
const SCHEDULE = { cron: '0 9 * * *', timeZone: 'UTC' }
const TASK = { id: 'k1', title: 'Fix it', description: 'It 500s.', branch: 'feature/x' }

function setup(workflows, { now, worker = false } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', settings: {}, globalSessions: [], workflows,
    repositories: [{
      id: 'r1', name: 'app', path: '/repo', branchData: {},
      worktrees: [
        { id: 'wt1', name: 'x', path: '/x', branch: 'feature/x', isMain: false, loaded: true, sessions: [] },
        { id: 'wt2', name: 'n', path: '/n', branch: 'nightly', isMain: false, loaded: true, sessions: [] }
      ]
    }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const dir = mkdtempSync(join(tmpdir(), 'trek-wftrig-'))
  dirs.push(dir)
  const logged = []
  let ids = 0
  /** 2c-2a: a worker row kw (feat/mac on mac-mini) in the view; state.worker is its worker's state, state.rows whether it is there */
  const state = { worker: 'online', rows: true }
  const view = (projectId) => {
    const p = projects.require(projectId)
    if (!worker || !state.rows) return p
    const kw = { id: 'kw', name: 'mac', path: '/mac/feat', branch: 'feat/mac', isMain: false, loaded: true, sessions: [], server: { id: 'wk1', name: 'mac-mini' }, ...(state.worker === 'offline' ? { serverOffline: true } : {}) }
    return { ...p, repositories: p.repositories.map((r) => ({ ...r, worktrees: [...r.worktrees, kw] })) }
  }
  const lookups = viewLookups(view, worker ? () => state.worker : undefined)
  const runs = new WorkflowRunStore(dir)
  const engine = new WorkflowEngine({
    projects, runs, newId: () => `run${++ids}`, log: (m) => logged.push(m),
    ...(worker ? { view } : {}),
    env: { now: () => 5_000, call: async () => null, startSession: () => 's1', sessionStatus: () => undefined, shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }), ...(worker ? { workerState: () => state.worker } : {}) }
  })
  /** 2c-2a: with a worker, held events and their history lines */
  const lines = []
  const held = worker ? new HeldEvents({ line: (mark, text) => lines.push(text) }) : undefined
  const router = createTriggerRouter({
    engine,
    workflows: (projectId) => projects.require(projectId).workflows ?? [],
    worktreeFor: lookups.worktreeFor,
    ...(worker ? { rowOf: lookups.rowOf, held } : {}),
    log: (m) => logged.push(m),
    ...(now ? { now } : {})
  })
  const wf = (id) => projects.require('p1').workflows.find((w) => w.id === id)
  return { engine, router, projects, wf, logged, hub, state, view, lookups, held, lines, runs }
}

test('a schedule event starts the named workflow: on no worktree, or on its pinned one', async () => {
  const s = setup([flow('plain', node('t', 'trigger.schedule', SCHEDULE)), flow('pinned', node('t', 'trigger.schedule', { ...SCHEDULE, worktree: { repoId: 'r1', branch: 'nightly' } }))])
  const a = await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'plain', slot: 4_000 })
  assert.deepEqual([a.started.length, a.refused], [1, []])
  const run = await s.engine.settled('p1', a.started[0])
  assert.deepEqual([run.status, run.subject, run.trigger], ['succeeded', null, { kind: 'schedule', by: 'schedule', test: false, slot: 4_000 }])
  const b = await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'pinned', slot: 4_000 })
  assert.deepEqual((await s.engine.settled('p1', b.started[0])).subject, { repositoryId: 'r1', worktreeId: 'wt2' })
})

test("a refused start (worktree gone, workflow gone, the engine's refusal) is kept as the workflow's last trigger problem", async () => {
  const s = setup([
    flow('gone', node('t', 'trigger.schedule', { ...SCHEDULE, worktree: { repoId: 'r1', branch: 'old' } })),
    flow('needs', node('t', 'trigger.task'), { inputs: [{ key: 'env', label: 'Env', type: 'string', required: true }] }),
    flow('task', node('t', 'trigger.task'))
  ])
  assert.deepEqual(await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'gone', slot: 1 }), { started: [], refused: [{ workflowId: 'gone', text: 'its worktree old is gone' }] })
  assert.deepEqual(s.wf('gone').lastTriggerProblem, { at: 5_000, text: 'its worktree old is gone' })
  const needs = await s.router.fire({ kind: 'task', projectId: 'p1', workflowId: 'needs', repoId: 'r1', worktreeId: 'wt1', task: TASK })
  assert.deepEqual(needs.refused, [{ workflowId: 'needs', text: "the workflow has problems: An event can't fill Env: make it optional" }])
  assert.equal(s.wf('needs').lastTriggerProblem.text, "the workflow has problems: An event can't fill Env: make it optional")
  const wrong = await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'task', slot: 1 })
  assert.deepEqual(wrong.refused, [{ workflowId: 'task', text: 'this workflow\'s trigger is "When a task starts"' }])
  assert.deepEqual(await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'nope', slot: 1 }), { started: [], refused: [{ workflowId: 'nope', text: 'No workflow with id "nope"' }] })
  assert.deepEqual(await s.router.fire({ kind: 'schedule', projectId: 'gone', workflowId: 'x', slot: 1 }), { started: [], refused: [] })
  assert.match(s.logged.at(-1), /project gone/)
})

test("a pinned schedule's real problem: an off or invalid workflow is the engine's refusal, not the pin's", async () => {
  const gonePin = { ...SCHEDULE, worktree: { repoId: 'r1', branch: 'old' } }
  const s = setup([
    flow('off', node('t', 'trigger.schedule', gonePin), { enabled: false }),
    flow('bad', node('t', 'trigger.schedule', { ...gonePin, cron: 'nope' })),
    flow('shape', node('t', 'trigger.schedule', { ...SCHEDULE, worktree: { repoId: 'r1' } }))
  ])
  const off = await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'off', slot: 1 })
  assert.deepEqual(off.refused, [{ workflowId: 'off', text: 'the workflow is disabled' }])
  const bad = await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'bad', slot: 1 })
  assert.match(bad.refused[0].text, /^the workflow has problems: Not a schedule/)
  // A malformed pin is never "worktree undefined is gone": validation names it
  const shape = await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'shape', slot: 1 })
  assert.deepEqual(shape.refused, [{ workflowId: 'shape', text: 'the workflow has problems: Pick a repository and a branch, or no worktree' }])
  assert.equal(s.wf('shape').lastTriggerProblem.text, 'the workflow has problems: Pick a repository and a branch, or no worktree')
})

test('a start clears the last trigger problem', async () => {
  const s = setup([flow('plain', node('t', 'trigger.schedule', SCHEDULE))])
  s.engine.noteTriggerProblem('p1', 'plain', 'earlier')
  const a = await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'plain', slot: 1 })
  await s.engine.settled('p1', a.started[0])
  assert.equal('lastTriggerProblem' in s.wf('plain'), false)
})

test("a PR event starts every enabled PR workflow listening for it, on the worktree of the PR's branch", async () => {
  const s = setup([
    flow('failed', node('t', 'trigger.pr', { events: ['checksFailed', 'merged'] })),
    flow('merged', node('t', 'trigger.pr', { events: ['merged'] })),
    flow('off', node('t', 'trigger.pr', { events: ['checksFailed'] }), { enabled: false }),
    flow('sched', node('t', 'trigger.schedule', SCHEDULE))
  ])
  const event = { kind: 'pr', projectId: 'p1', repoId: 'r1', branch: 'feature/x', url: 'https://code.example/pr/1', event: 'checksFailed', checks: ['build'], comments: 0 }
  const a = await s.router.fire(event)
  assert.deepEqual([a.started.length, a.refused], [1, []])
  const run = await s.engine.settled('p1', a.started[0])
  assert.deepEqual([run.workflowId, run.subject, run.trigger], ['failed', { repositoryId: 'r1', worktreeId: 'wt1' }, { kind: 'pr', by: 'pr', test: false, event: 'checksFailed', checks: ['build'], comments: 0 }])
  const m = await s.router.fire({ ...event, event: 'merged', checks: [] })
  assert.equal(m.started.length, 2)
  for (const id of m.started) await s.engine.settled('p1', id)
  // No worktree has the branch checked out: nothing starts, and that is no problem
  assert.deepEqual(await s.router.fire({ ...event, branch: 'elsewhere' }), { started: [], refused: [] })
  assert.match(s.logged.at(-1), /PR checksFailed event on elsewhere in project p1: no worktree/)
  assert.equal(s.projects.require('p1').workflows.some((w) => 'lastTriggerProblem' in w), false)
})

test("a PR event's failed checks are capped as a test event's are: at most 10 names", async () => {
  const s = setup([flow('failed', node('t', 'trigger.pr', { events: ['checksFailed'] }))])
  const checks = Array.from({ length: 12 }, (_, i) => `check-${i}`)
  const a = await s.router.fire({ kind: 'pr', projectId: 'p1', repoId: 'r1', branch: 'feature/x', url: 'https://code.example/pr/1', event: 'checksFailed', checks, comments: 0 })
  const run = await s.engine.settled('p1', a.started[0])
  assert.deepEqual(run.trigger.checks, checks.slice(0, 10))
})

test('W5: a PR trigger listening for opened starts one run from the watch\'s opened event, with no checks and no comments', async () => {
  const s = setup([
    flow('opened', node('t', 'trigger.pr', { events: ['opened'] })),
    flow('merged', node('t', 'trigger.pr', { events: ['merged'] }))
  ])
  const a = await s.router.fire(prTriggerEventOf({ projectId: 'p1', repoId: 'r1', branch: 'feature/x', url: 'https://code.example/pr/1', event: { kind: 'opened' } }))
  assert.deepEqual([a.started.length, a.refused], [1, []])
  const run = await s.engine.settled('p1', a.started[0])
  assert.deepEqual([run.workflowId, run.trigger], ['opened', { kind: 'pr', by: 'pr', test: false, event: 'opened', checks: [], comments: 0 }])
})

test('a task event starts the named workflow on the new worktree, with task.*', async () => {
  const s = setup([flow('t1', node('t', 'trigger.task'))])
  const a = await s.router.fire({ kind: 'task', projectId: 'p1', workflowId: 't1', repoId: 'r1', worktreeId: 'wt1', task: TASK })
  const run = await s.engine.settled('p1', a.started[0])
  assert.deepEqual([run.status, run.subject, run.trigger], ['succeeded', { repositoryId: 'r1', worktreeId: 'wt1' }, { kind: 'task', by: 'task', test: false, task: TASK }])
})

test('workflowsListening: an enabled PR workflow; worktreeOnBranch: the worktree with the branch, on disk', () => {
  assert.equal(workflowsListening([flow('a', node('t', 'trigger.pr', { events: ['merged'] }))], 'pr'), true)
  assert.equal(workflowsListening([flow('a', node('t', 'trigger.pr', { events: ['merged'] }), { enabled: false }), flow('b', node('t', 'trigger.manual'))], 'pr'), false)
  // W3c: the ticket watcher polls a project only while an enabled workflow starts on a ticket's status
  const ticket = node('t', 'trigger.ticket', { to: ['In Review'], from: [] })
  assert.equal(workflowsListening([flow('a', ticket)], 'ticket'), true)
  assert.equal(workflowsListening([flow('a', ticket)], 'pr'), false)
  assert.equal(workflowsListening([flow('a', ticket, { enabled: false }), flow('b', node('t', 'trigger.pr', { events: ['merged'] }))], 'ticket'), false)
  assert.equal(workflowsListening([], 'ticket'), false)
  const project = { repositories: [{ id: 'r1', worktrees: [{ id: 'a', branch: 'x', missing: true }, { id: 'b', branch: 'y' }] }] }
  assert.deepEqual(worktreeOnBranch(project, 'r1', 'y'), { worktreeId: 'b', repoId: 'r1', branch: 'y' })
  assert.equal(worktreeOnBranch(project, 'r1', 'x'), null)
  assert.equal(worktreeOnBranch(project, 'r2', 'y'), null)
})

// ---- W3c: ticket events ----

const TICKET = (to, from = []) => node('t', 'trigger.ticket', { to, from })
const BOTH = [{ repoId: 'r1', worktreeId: 'wt1' }, { repoId: 'r1', worktreeId: 'wt2' }]
const ticketEvent = (over = {}) => ({ kind: 'ticket', projectId: 'p1', ticketId: 'ENG-7', from: 'In Progress', to: 'In Review', byWorkflow: false, worktrees: BOTH, ...over })

test('a ticket change starts every enabled ticket workflow whose To has the new status and whose From is empty or has the old one, once per worktree linking the ticket', async () => {
  const s = setup([
    flow('any', TICKET(['In Review', 'Done'])),
    flow('fromWip', TICKET(['In Review'], ['In Progress'])),
    flow('fromTodo', TICKET(['In Review'], ['Todo'])),
    flow('done', TICKET(['Done'])),
    flow('off', TICKET(['In Review']), { enabled: false }),
    flow('pr', node('t', 'trigger.pr', { events: ['merged'] }))
  ])
  const a = await s.router.fire(ticketEvent())
  assert.deepEqual(a.refused, [])
  const runs = []
  for (const id of a.started) runs.push(await s.engine.settled('p1', id))
  assert.deepEqual(runs.map((r) => [r.workflowId, r.subject.worktreeId, r.status]), [['any', 'wt1', 'succeeded'], ['any', 'wt2', 'succeeded'], ['fromWip', 'wt1', 'succeeded'], ['fromWip', 'wt2', 'succeeded']])
  assert.deepEqual(runs[0].trigger, { kind: 'ticket', by: 'ticket', test: false, from: 'In Progress', to: 'In Review', byWorkflow: false })
  const b = await s.router.fire(ticketEvent({ from: 'In Review', to: 'Done', byWorkflow: true, worktrees: [{ repoId: 'r1', worktreeId: 'wt1' }] }))
  const done = []
  for (const id of b.started) done.push(await s.engine.settled('p1', id))
  assert.deepEqual(done.map((r) => [r.workflowId, r.trigger.byWorkflow]), [['any', true], ['done', true]])
  // No worktree links it (any more): nothing starts, a trace, no problem
  assert.deepEqual(await s.router.fire(ticketEvent({ worktrees: [] })), { started: [], refused: [] })
  assert.match(s.logged.at(-1), /a ticket change of ENG-7 in project p1: no worktree links it, nothing started/)
  assert.equal(s.projects.require('p1').workflows.some((w) => 'lastTriggerProblem' in w), false)
})

test("a ticket start refused on one worktree is the workflow's problem; a later start (the next worktree) clears it", async () => {
  const s = setup([flow('any', TICKET(['In Review']))])
  const a = await s.router.fire(ticketEvent({ worktrees: [{ repoId: 'r1', worktreeId: 'gone' }, { repoId: 'r1', worktreeId: 'wt1' }] }))
  assert.deepEqual([a.started.length, a.refused], [1, [{ workflowId: 'any', text: 'No worktree with id "gone"' }]])
  await s.engine.settled('p1', a.started[0])
  assert.equal('lastTriggerProblem' in s.wf('any'), false)
})

test("a ticket change's status names are cut to 100 characters in the run, as a test event's are bounded", async () => {
  const s = setup([flow('any', TICKET(['Done']))])
  const a = await s.router.fire(ticketEvent({ from: 'x'.repeat(150), to: 'Done', worktrees: [{ repoId: 'r1', worktreeId: 'wt1' }] }))
  const run = await s.engine.settled('p1', a.started[0])
  assert.equal(run.trigger.from, 'x'.repeat(100))
})

test('the loop guard: a workflow starts at most 10 runs an hour per ticket; the 11th is refused with when it may start again', async () => {
  let clock = new Date(2026, 11, 4, 13, 31, 40).getTime()
  const t0 = clock
  const s = setup([flow('loop', TICKET(['Done']))], { now: () => clock })
  const one = (over = {}) => ticketEvent({ to: 'Done', worktrees: [{ repoId: 'r1', worktreeId: 'wt1' }], ...over })
  for (let i = 0; i < LOOP_GUARD_STARTS; i++) {
    const r = await s.router.fire(one())
    assert.equal(r.started.length, 1, `start ${i + 1}`)
    await s.engine.settled('p1', r.started[0])
    clock += 60_000
  }
  const text = `ENG-7 started this workflow 10 times in the last hour: skipped until ${clockTime(t0 + LOOP_GUARD_MS)}`
  assert.equal(text, 'ENG-7 started this workflow 10 times in the last hour: skipped until 14:32')
  assert.deepEqual(await s.router.fire(one()), { started: [], refused: [{ workflowId: 'loop', text }] })
  assert.deepEqual(s.wf('loop').lastTriggerProblem, { at: 5_000, text })
  // Another ticket has its own count
  const other = await s.router.fire(one({ ticketId: 'ENG-8' }))
  assert.equal(other.started.length, 1)
  await s.engine.settled('p1', other.started[0])
  // An hour after the first start, one more may start; the next waits for the second start's hour
  clock = t0 + LOOP_GUARD_MS
  const later = await s.router.fire(one())
  assert.equal(later.started.length, 1)
  await s.engine.settled('p1', later.started[0])
  assert.equal('lastTriggerProblem' in s.wf('loop'), false, 'the start cleared it')
  const again = await s.router.fire(one())
  assert.deepEqual(again.refused, [{ workflowId: 'loop', text: `ENG-7 started this workflow 10 times in the last hour: skipped until ${clockTime(t0 + 60_000 + LOOP_GUARD_MS)}` }])
})

test('clockTime: the server\'s local HH:MM, rounded up to the minute', () => {
  assert.equal(clockTime(new Date(2026, 11, 4, 14, 32, 0).getTime()), '14:32')
  assert.equal(clockTime(new Date(2026, 11, 4, 14, 32, 1).getTime()), '14:33')
  assert.equal(clockTime(new Date(2026, 11, 4, 9, 5, 0).getTime()), '09:05')
  assert.match(clockTime(Date.now()), /^\d\d:\d\d$/)
})

test('ticketTriggerMatches, listeningWorkflowIds and ticketTriggerEventOf', () => {
  assert.equal(ticketTriggerMatches({ to: ['In Review'], from: [] }, 'Anything', 'In Review'), true)
  assert.equal(ticketTriggerMatches({ to: [' In Review '], from: ['Todo'] }, 'Todo', 'In Review'), true, 'stored names are read trimmed')
  assert.equal(ticketTriggerMatches({ to: ['In Review'], from: ['Todo'] }, 'Doing', 'In Review'), false)
  assert.equal(ticketTriggerMatches({ to: ['in review'], from: [] }, 'Todo', 'In Review'), false, 'exact names')
  assert.equal(ticketTriggerMatches({ to: ['In Review'], from: ['Todo'] }, ' Todo ', '  In Review\t'), true, "the provider's names are read trimmed too")
  assert.equal(ticketTriggerMatches({ to: ['In Review'], from: ['Todo'] }, ' Doing ', ' In Review '), false)
  assert.equal(ticketTriggerMatches({}, 'Todo', 'In Review'), false)
  const list = [flow('a', TICKET(['Done'])), flow('b', TICKET(['Done']), { enabled: false }), flow('c', node('t', 'trigger.pr', { events: ['merged'] }))]
  assert.deepEqual(listeningWorkflowIds(list, 'ticket'), ['a'])
  assert.deepEqual(listeningWorkflowIds(list, 'pr'), ['c'])
  assert.equal(workflowsListening(list.slice(1), 'ticket'), false)
  const project = {
    repositories: [{
      id: 'r1',
      branchData: { 'feature/x': { ticket: 'ENG-7' }, nightly: { ticket: 'ENG-7' } },
      worktrees: [{ id: 'wt1', branch: 'feature/x' }, { id: 'wt2', branch: 'nightly', missing: true }]
    }]
  }
  const fact = { projectId: 'p1', ticketId: 'ENG-7', from: 'Todo', to: 'Done', byWorkflow: true }
  assert.deepEqual(ticketTriggerEventOf(fact, project), { kind: 'ticket', ...fact, worktrees: [{ repoId: 'r1', worktreeId: 'wt1' }] })
  assert.deepEqual(ticketTriggerEventOf({ ...fact, ticketId: 'ENG-8' }, project).worktrees, [])
})

test('project.delete tells the ticket watch to forget the project', async () => {
  const s = setup([])
  const forgotten = []
  const out = await dispatchV2('project.delete', { projectId: 'p1' }, { hub: s.hub, projects: s.projects, sessions: { forgetProject() {}, refreshAttention() {} }, ticketWatch: { forgetProject: (id) => forgotten.push(id) } })
  assert.deepEqual([out.ok, forgotten], [true, ['p1']])
})

test("the loop guard forgets a (workflow, ticket) whose newest start left the hour, swept at most once a minute", async () => {
  let clock = new Date(2026, 11, 4, 9, 0, 0).getTime()
  const s = setup([flow('loop', TICKET(['Done']))], { now: () => clock })
  const one = (ticketId) => ticketEvent({ ticketId, to: 'Done', worktrees: [{ repoId: 'r1', worktreeId: 'wt1' }] })
  for (const id of ['ENG-1', 'ENG-2']) {
    const r = await s.router.fire(one(id))
    await s.engine.settled('p1', r.started[0])
  }
  assert.equal(s.router.loopGuardSize(), 2)
  // Half an hour on: both are still in their hour
  clock += LOOP_GUARD_MS / 2
  await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'nope', slot: 0 })
  assert.equal(s.router.loopGuardSize(), 2)
  // An hour after: any event sweeps them away, the PR or schedule kind too
  clock += LOOP_GUARD_MS / 2
  await s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'nope', slot: 0 })
  assert.equal(s.router.loopGuardSize(), 0)
  // A new start; a sweep 10 s before it leaves the hour keeps it ...
  const r = await s.router.fire(one('ENG-3'))
  await s.engine.settled('p1', r.started[0])
  const sweep = () => s.router.fire({ kind: 'schedule', projectId: 'p1', workflowId: 'nope', slot: 0 })
  clock += LOOP_GUARD_MS - 10_000
  await sweep()
  assert.equal(s.router.loopGuardSize(), 1)
  // ... 30 s later it has left the hour, but the last sweep was under a minute ago
  clock += 30_000
  await sweep()
  assert.equal(s.router.loopGuardSize(), 1)
  // a minute after the last sweep: swept
  clock += 30_000
  await sweep()
  assert.equal(s.router.loopGuardSize(), 0)
})

test('ticketListeners: the ids of the workflows listening for ticket changes, [] for a missing project', () => {
  const s = setup([flow('a', TICKET(['Done'])), flow('b', TICKET(['Done']), { enabled: false }), flow('c', node('t', 'trigger.pr', { events: ['merged'] }))])
  assert.deepEqual(ticketListeners(s.projects, 'p1'), ['a'])
  assert.deepEqual(ticketListeners(s.projects, 'nope'), [])
})

test("router.forgetProject drops the project's loop guard counts (project.delete calls it)", async () => {
  const s = setup([flow('loop', TICKET(['Done']))], { now: () => 1_000 })
  const one = () => ticketEvent({ to: 'Done', worktrees: [{ repoId: 'r1', worktreeId: 'wt1' }] })
  for (let i = 0; i < LOOP_GUARD_STARTS; i++) {
    const r = await s.router.fire(one())
    await s.engine.settled('p1', r.started[0])
  }
  assert.equal((await s.router.fire(one())).started.length, 0, 'the guard is full')
  s.router.forgetProject('p2')
  assert.equal(s.router.loopGuardSize(), 1, "another project's forget leaves it")
  const forgotten = []
  const out = await dispatchV2('project.delete', { projectId: 'p1' }, { hub: s.hub, projects: s.projects, sessions: { forgetProject() {}, refreshAttention() {} }, workflowTriggers: { fire: s.router.fire, forgetProject: (id) => { forgotten.push(id); s.router.forgetProject(id) } } })
  assert.deepEqual([out.ok, forgotten, s.router.loopGuardSize()], [true, ['p1'], 0])
})

test('W7c: ticketEntered starts the workflow it names, with no worktree; the loop guard counts it per ticket; linked events never reach it', async () => {
  const s = setup([
    flow('wa', node('t', 'trigger.ticket', { scope: 'any', provider: 'linear', statuses: ['In Review'] })),
    flow('wl', node('t', 'trigger.ticket', { to: ['In Review'] }))
  ], { now: () => 1_000 })
  const ticket = { id: 'ENG-1', status: 'In Review', title: 'Fix login', url: 'https://t/ENG-1' }
  const out = await s.router.fire({ kind: 'ticketEntered', projectId: 'p1', workflowId: 'wa', ticket })
  assert.deepEqual([out.started.length, out.refused], [1, []])
  const run = await s.engine.settled('p1', out.started[0])
  assert.deepEqual([run.status, run.subject, run.concurrencyKey, run.trigger], ['succeeded', null, 'ticket:ENG-1', { kind: 'ticket', by: 'ticket', test: false, scope: 'any', event: 'entered', ticket }])
  // A linked change to In Review: wl's only (no worktree links ENG-1 here, so it skips); wa is never matched
  const linked = await s.router.fire({ kind: 'ticket', projectId: 'p1', ticketId: 'ENG-1', from: 'Todo', to: 'In Review', byWorkflow: false, worktrees: [] })
  assert.deepEqual(linked, { started: [], refused: [] })
  // A linked change with a worktree starts wl only
  const onWt = await s.router.fire({ kind: 'ticket', projectId: 'p1', ticketId: 'ENG-1', from: 'Todo', to: 'In Review', byWorkflow: false, worktrees: [{ repoId: 'r1', worktreeId: 'wt1' }] })
  assert.deepEqual([onWt.started.length, (await s.engine.settled('p1', onWt.started[0])).workflowId], [1, 'wl'])
  // Long fields are cut
  const long = await s.router.fire({ kind: 'ticketEntered', projectId: 'p1', workflowId: 'wa', ticket: { ...ticket, id: 'ENG-2', title: 't'.repeat(900), url: 'u'.repeat(3000) } })
  const cut = (await s.engine.settled('p1', long.started[0])).trigger.ticket
  assert.deepEqual([cut.title.length, cut.url.length], [500, 2000])
  // The loop guard counts ticketEntered starts per workflow and ticket (ENG-1 started wa once above; wl's start is its own)
  for (let i = 1; i < LOOP_GUARD_STARTS; i++) {
    const again = await s.router.fire({ kind: 'ticketEntered', projectId: 'p1', workflowId: 'wa', ticket })
    assert.equal(again.started.length, 1)
    await s.engine.settled('p1', again.started[0])
  }
  const guarded = await s.router.fire({ kind: 'ticketEntered', projectId: 'p1', workflowId: 'wa', ticket })
  assert.deepEqual([guarded.started, guarded.refused.length], [[], 1])
  assert.match(guarded.refused[0].text, /^ENG-1 started this workflow 10 times in the last hour/)
})

test('W7c: listening and listeners are linked ticket triggers only; searchTriggers lists the any-ticket ones', () => {
  const wf = (id, config, enabled = true) => ({ id, enabled, nodes: [{ id: 't', kind: 'trigger.ticket', config }] })
  const list = [wf('wl', { to: ['Done'] }), wf('wa', { scope: 'any', provider: 'linear', statuses: ['Done'] }), wf('off', { scope: 'any', provider: 'linear', statuses: ['Done'] }, false)]
  assert.equal(workflowsListening([list[1]], 'ticket'), false)
  assert.equal(workflowsListening(list, 'ticket'), true)
  assert.deepEqual(listeningWorkflowIds(list, 'ticket'), ['wl'])
  assert.deepEqual(searchTriggers(list).map((t) => [t.workflowId, t.filter]), [['wa', { provider: 'linear', statuses: ['Done'], assignedToMe: false }]])
})

test('W7c: a ticketEntered ticket is cut once: the loop guard keys on, and its refusal names, the cut id; a blank id is refused', async () => {
  const s = setup([flow('wa', node('t', 'trigger.ticket', { scope: 'any', provider: 'linear', statuses: ['In Review'] }))], { now: () => 1_000 })
  const long = 'E'.repeat(150)
  const ticket = { id: long, status: 'In Review', title: '', url: '' }
  for (let i = 0; i < LOOP_GUARD_STARTS; i++) {
    // Ids differing only past the cut are one ticket for the guard, as for the run
    const out = await s.router.fire({ kind: 'ticketEntered', projectId: 'p1', workflowId: 'wa', ticket: { ...ticket, id: `${long}${i}` } })
    assert.equal(out.started.length, 1)
    assert.equal((await s.engine.settled('p1', out.started[0])).concurrencyKey, `ticket:${'E'.repeat(100)}`)
  }
  const guarded = await s.router.fire({ kind: 'ticketEntered', projectId: 'p1', workflowId: 'wa', ticket })
  assert.deepEqual(guarded.started, [])
  assert.ok(guarded.refused[0].text.startsWith(`${'E'.repeat(100)} started this workflow`))
  assert.equal(s.router.loopGuardSize(), 1)
  // A blank id: refused, kept as the workflow's trigger problem, never counted
  for (const id of ['', '   ']) {
    const blank = await s.router.fire({ kind: 'ticketEntered', projectId: 'p1', workflowId: 'wa', ticket: { ...ticket, id } })
    assert.deepEqual(blank, { started: [], refused: [{ workflowId: 'wa', text: 'the ticket has no id' }] })
  }
  assert.equal(s.wf('wa').lastTriggerProblem.text, 'the ticket has no id')
  assert.equal(s.router.loopGuardSize(), 1)
})

test('2c-2a: viewLookups: worktreeFor and rowOf read the combined view; rowOf says whose row it is and whether its worker is up', () => {
  const s = setup([], { worker: true })
  assert.deepEqual(s.lookups.worktreeFor('p1', 'r1', 'feat/mac'), { worktreeId: 'kw', repoId: 'r1', branch: 'feat/mac' })
  assert.deepEqual(s.lookups.rowOf('p1', 'kw'), { repoId: 'r1', branch: 'feat/mac', server: { id: 'wk1', name: 'mac-mini', offline: false } })
  assert.deepEqual(s.lookups.rowOf('p1', 'wt1'), { repoId: 'r1', branch: 'feature/x' })
  s.state.worker = 'offline'
  assert.equal(s.lookups.rowOf('p1', 'kw').server.offline, true)
  assert.equal(s.lookups.rowOf('p1', 'gone'), undefined)
  assert.equal(s.lookups.rowOf('nope', 'kw'), undefined, 'a project gone')
  const byFlag = viewLookups(s.view)
  assert.equal(byFlag.rowOf('p1', 'kw').server.offline, true, 'without workerState: the row\'s serverOffline')
})

test("2c-2a: a PR event on a branch checked out on a worker starts the PR workflow on the worker's row", async () => {
  const s = setup([flow('failed', node('t', 'trigger.pr', { events: ['checksFailed'] }))], { worker: true })
  const a = await s.router.fire({ kind: 'pr', projectId: 'p1', repoId: 'r1', branch: 'feat/mac', url: 'https://code.example/pr/2', event: 'checksFailed', checks: ['build'], comments: 0 })
  assert.deepEqual([a.started.length, a.refused], [1, []])
  assert.deepEqual((await s.engine.settled('p1', a.started[0])).subject, { repositoryId: 'r1', worktreeId: 'kw' })
})

test("2c-2a: viewLookups.ticketEvent and projects: a ticket linked on a worker's branch lists the worker's row", async () => {
  const s = setup([flow('review', TICKET(['In Review']))], { worker: true })
  s.projects.apply('p1', (d) => { d.repositories[0].branchData['feat/mac'] = { ticket: 'ENG-9' } })
  const event = s.lookups.ticketEvent({ projectId: 'p1', ticketId: 'ENG-9', from: 'Todo', to: 'In Review', byWorkflow: false })
  assert.deepEqual(event.worktrees, [{ repoId: 'r1', worktreeId: 'kw' }])
  const seen = s.lookups.projects(() => s.projects.all()).all()
  assert.deepEqual(seen.map((p) => p.repositories[0].worktrees.map((w) => w.id)), [['wt1', 'wt2', 'kw']], "the ticket watch reads the worker's rows too")
  const a = await s.router.fire(event)
  assert.deepEqual((await s.engine.settled('p1', a.started[0])).subject, { repositoryId: 'r1', worktreeId: 'kw' })
})

test("2c-2a: a branch checked out on home and on a worker gives one ticket event worktree (home's) and one PR worktree (home's)", async () => {
  const s = setup([flow('review', TICKET(['In Review']))])
  s.projects.apply('p1', (d) => { d.repositories[0].branchData['feature/x'] = { ticket: 'ENG-9' } })
  const kx = { id: 'kx', name: 'x', path: '/mac/x', branch: 'feature/x', isMain: false, loaded: true, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }
  const view = (projectId) => {
    const p = s.projects.require(projectId)
    return { ...p, repositories: p.repositories.map((r) => ({ ...r, worktrees: [kx, ...r.worktrees] })) }
  }
  const lookups = viewLookups(view, () => 'online')
  const event = lookups.ticketEvent({ projectId: 'p1', ticketId: 'ENG-9', from: 'Todo', to: 'In Review', byWorkflow: false })
  assert.deepEqual(event.worktrees, [{ repoId: 'r1', worktreeId: 'wt1' }])
  const a = await s.router.fire(event)
  assert.equal(a.started.length, 1, 'one run')
  assert.deepEqual(lookups.worktreeFor('p1', 'r1', 'feature/x'), { worktreeId: 'wt1', repoId: 'r1', branch: 'feature/x' }, "home's row, even listed after the worker's")
  assert.deepEqual(worktreeOnBranch(view('p1'), 'r1', 'feature/x').worktreeId, 'wt1')
  assert.equal(worktreeOnBranch({ repositories: [{ id: 'r1', worktrees: [kx] }] }, 'r1', 'feature/x').worktreeId, 'kx', "a worker's row when home has none")
})

const MAC_PR = { kind: 'pr', projectId: 'p1', repoId: 'r1', branch: 'feat/mac', url: 'https://code.example/pr/2', event: 'checksFailed', checks: ['build'], comments: 0 }

test('2c-2a: a PR event for an offline worker\'s row is held (newest wins) and started when the worker is back', async () => {
  const s = setup([flow('onPr', node('t', 'trigger.pr', { events: ['checksFailed', 'merged'] }))], { worker: true })
  s.state.worker = 'offline'
  assert.deepEqual(await s.router.fire(MAC_PR), { started: [], refused: [], held: [{ workflowId: 'onPr', worktreeId: 'kw' }] })
  await s.router.fire({ ...MAC_PR, event: 'merged', checks: [] })
  assert.equal(s.held.size(), 1)
  assert.equal('lastTriggerProblem' in s.wf('onPr'), false, 'held is not a problem')
  s.router.onWorkerState('p1', 'wk1', true)
  assert.equal(s.held.size(), 1, 'offline again: still held')
  s.state.worker = 'online'
  s.router.onWorkerState('p1', 'wk1', false)
  assert.equal(s.held.size(), 0)
  const [run] = s.runs.list('p1')
  assert.deepEqual([run.subject, run.trigger.event, run.trigger.by], [{ repositoryId: 'r1', worktreeId: 'kw' }, 'merged', 'pr'])
  assert.deepEqual(s.lines, ['PR event for feat/mac waiting for mac-mini', 'PR event for feat/mac started'])
  await s.engine.settled('p1', run.id)
})

test('2c-2a: a held event is dropped when its workflow is turned off or deleted, or its row leaves the view', async () => {
  const s = setup([flow('a', node('t', 'trigger.pr', { events: ['checksFailed'] })), flow('b', node('t', 'trigger.pr', { events: ['checksFailed'] })), flow('c', node('t', 'trigger.pr', { events: ['checksFailed'] }))], { worker: true })
  s.state.worker = 'offline'
  await s.router.fire(MAC_PR)
  assert.equal(s.held.size(), 3)
  s.projects.apply('p1', (d) => {
    d.workflows.find((w) => w.id === 'a').enabled = false
    d.workflows = d.workflows.filter((w) => w.id !== 'b')
  })
  s.router.pruneHeld('p1')
  assert.deepEqual(s.held.list('p1').map((e) => e.workflowId), ['c'])
  s.state.rows = false
  s.router.onWorkerState('p1', 'wk1', false)
  assert.equal(s.held.size(), 0)
  assert.deepEqual(s.lines.slice(3), ['Held PR event for feat/mac dropped: the workflow is off', 'Held PR event for feat/mac dropped: the workflow was deleted', 'Held PR event for feat/mac dropped: its worktree is gone'])
  assert.deepEqual(s.runs.list('p1'), [])
})

test("2c-2a: a ticket event for an offline worker's row is held per worktree; home's rows start at once", async () => {
  const s = setup([flow('review', TICKET(['In Review']))], { worker: true })
  s.state.worker = 'offline'
  const out = await s.router.fire(ticketEvent({ worktrees: [{ repoId: 'r1', worktreeId: 'wt1' }, { repoId: 'r1', worktreeId: 'kw' }] }))
  assert.deepEqual([out.started.length, out.held], [1, [{ workflowId: 'review', worktreeId: 'kw' }]])
  assert.equal(s.held.list('p1')[0].ticketId, 'ENG-7')
  s.state.worker = 'online'
  s.router.onWorkerState('p1', 'wk1', false)
  const runs = s.runs.list('p1')
  assert.deepEqual(runs.map((r) => r.subject.worktreeId).sort(), ['kw', 'wt1'])
  for (const r of runs) await s.engine.settled('p1', r.id)
})

test('2c-2a: a release the engine refuses is the workflow\'s trigger problem, and the held event is dropped with why', async () => {
  const s = setup([flow('onPr', node('t', 'trigger.pr', { events: ['checksFailed'] }), { inputs: [] })], { worker: true })
  s.state.worker = 'offline'
  await s.router.fire(MAC_PR)
  // The session watch says back, but the view still says offline: the event waits for the next word
  s.router.onWorkerState('p1', 'wk1', false)
  assert.equal(s.held.size(), 1, 'the view still says offline: kept')
  s.state.worker = 'online'
  s.engine.start = () => { throw Object.assign(new Error('a run of this workflow is already running on that worktree'), { code: 'CONFLICT' }) }
  s.router.onWorkerState('p1', 'wk1', false)
  assert.equal(s.held.size(), 0)
  assert.equal(s.wf('onPr').lastTriggerProblem.text, 'a run of this workflow is already running on that worktree')
  assert.equal(s.lines.at(-1), 'Held PR event for feat/mac dropped: a run of this workflow is already running on that worktree')
})

test('2c-2a: without held/rowOf (an older wiring) an offline worker row is the engine\'s refusal, as in 2c-1', async () => {
  const s = setup([flow('onPr', node('t', 'trigger.pr', { events: ['checksFailed'] }))], { worker: true })
  s.state.worker = 'offline'
  const bare = createTriggerRouter({ engine: s.engine, workflows: (id) => s.projects.require(id).workflows ?? [], worktreeFor: s.lookups.worktreeFor, log() {} })
  assert.deepEqual(await bare.fire(MAC_PR), { started: [], refused: [{ workflowId: 'onPr', text: 'mac-mini is offline' }] })
})

test('2c-2a: a held event is dropped when its workflow no longer listens to it (PR event names, ticket statuses or scope)', async () => {
  const s = setup([
    flow('pr', node('t', 'trigger.pr', { events: ['checksFailed'] })),
    flow('prKept', node('t', 'trigger.pr', { events: ['checksFailed'] })),
    flow('tk', TICKET(['In Review'])),
    flow('tkAny', TICKET(['In Review'])),
    flow('tkKept', TICKET(['In Review']))
  ], { worker: true })
  s.state.worker = 'offline'
  await s.router.fire(MAC_PR)
  await s.router.fire(ticketEvent({ worktrees: [{ repoId: 'r1', worktreeId: 'kw' }] }))
  assert.equal(s.held.size(), 5)
  s.projects.apply('p1', (d) => {
    d.workflows.find((w) => w.id === 'pr').nodes[0].config = { events: ['merged'] }
    d.workflows.find((w) => w.id === 'tk').nodes[0].config = { to: ['Done'], from: [] }
    d.workflows.find((w) => w.id === 'tkAny').nodes[0].config = { scope: 'any', provider: 'linear', statuses: ['In Review'] }
  })
  s.router.pruneHeld('p1')
  assert.deepEqual(s.held.list('p1').map((e) => e.workflowId).sort(), ['prKept', 'tkKept'])
  const dropped = s.lines.filter((l) => l.includes('dropped'))
  assert.equal(dropped.length, 3)
  for (const l of dropped) assert.match(l, /dropped: the workflow no longer listens to it$/)
})

test("2c-2a: a worker detached with no sessions: its held events are dropped at once (worker.detached prunes)", async () => {
  const s = setup([flow('onPr', node('t', 'trigger.pr', { events: ['checksFailed'] }))], { worker: true })
  s.state.worker = 'offline'
  await s.router.fire(MAC_PR)
  assert.equal(s.held.size(), 1)
  const watch = new WorkerSessionWatch((e) => workerTriggerEvent(s.router, e))
  const v = { workerId: 'wk1', name: 'mac-mini', index: 1, project: null, offline: true, repoMap: {}, status: { state: 'offline' } }
  watch.seen('p1', [v])
  assert.equal(s.held.size(), 1, 'offline: still held')
  s.state.rows = false
  watch.seen('p1', [])
  assert.equal(s.held.size(), 0)
  assert.equal(s.lines.at(-1), 'Held PR event for feat/mac dropped: its worktree is gone')
})
