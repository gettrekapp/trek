// scripts/serverWorkflowEngine.test.mjs — the workflow run engine (server/src/workflows/engine.ts) with fake handlers and env.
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
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfeng-')); dirs.push(d); return d }

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const workflow = (nodes, edges, over = {}) => ({ id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes, edges, settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0, ...over })

function setup(workflows, { handlers = {}, sessionStatus = () => 'working' } = {}) {
  const hub = new TopicHub()
  const project = {
    id: 'p1', name: 'Demo', settings: {}, globalSessions: [], workflows,
    repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }]
  }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const runs = new WorkflowRunStore(tempDir())
  let clock = 1_000
  const timers = []
  const env = { now: () => clock, call: async () => null, startSession: () => 's1', sessionStatus: (_p, id) => sessionStatus(id), shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) }
  let ids = 0
  const engine = new WorkflowEngine({
    projects, runs, env, handlers: { ...NODE_HANDLERS, ...handlers }, newId: () => `run${++ids}`,
    timers: { set: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t }, clear: (t) => { t.cleared = true } }
  })
  const tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.cleared && !x.fired && x.at <= clock)) { t.fired = true; t.fn() } }
  return { engine, projects, runs, timers, tick, project: () => projects.require('p1') }
}

const SUBJECT = { repositoryId: 'r1', worktreeId: 'wt1' }
const straight = workflow([node('t', 'trigger.manual'), node('if', 'logic.if', { condition: 'inputs.go' }), node('ok', 'logic.end'), node('no', 'logic.end', { outcome: 'failed' })], [edge('t', 'next', 'if'), edge('if', 'true', 'ok'), edge('if', 'false', 'no')], { inputs: [{ key: 'go', label: 'Go', type: 'boolean', required: true }] })

test('a run follows the ports and ends; summaries and store follow', async () => {
  const s = setup([straight])
  const started = s.engine.start('p1', 'w1', { subject: SUBJECT, inputs: { go: true }, by: 'user' })
  const run = await s.engine.settled('p1', started.id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(run.steps.map((x) => [x.nodeId, x.status, x.port]), [['t', 'succeeded', 'next'], ['if', 'succeeded', 'true'], ['ok', 'succeeded', '']])
  assert.equal(s.project().workflows[0].lastRun.status, 'succeeded')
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
