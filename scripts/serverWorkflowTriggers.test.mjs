// scripts/serverWorkflowTriggers.test.mjs — the workflows' trigger router (server/src/workflows/triggers.ts, W3a)
// over a real engine and run store: which workflow an event starts, on which worktree, and what a refused start leaves.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { createTriggerRouter, workflowsListening, worktreeOnBranch } from '../server/src/workflows/triggers.ts'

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

function setup(workflows) {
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
  const engine = new WorkflowEngine({
    projects, runs: new WorkflowRunStore(dir), newId: () => `run${++ids}`, log: (m) => logged.push(m),
    env: { now: () => 5_000, call: async () => null, startSession: () => 's1', sessionStatus: () => undefined, shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) }
  })
  const router = createTriggerRouter({
    engine,
    workflows: (projectId) => projects.require(projectId).workflows ?? [],
    worktreeFor: (projectId, repoId, branch) => worktreeOnBranch(projects.require(projectId), repoId, branch),
    log: (m) => logged.push(m)
  })
  const wf = (id) => projects.require('p1').workflows.find((w) => w.id === id)
  return { engine, router, projects, wf, logged }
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
