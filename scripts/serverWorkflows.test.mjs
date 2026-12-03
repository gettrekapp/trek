// scripts/serverWorkflows.test.mjs — workflows' v2 methods (workflowHandlers.ts) end to end on a fake env.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { welcomeCapabilities } from '../server/src/capabilities.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'

const dirs = []
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'trek-wfh-')); dirs.push(d); return d }

const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const draft = (over = {}) => ({
  name: 'Ship', enabled: true, inputs: [], settings: { concurrency: 'skip' },
  nodes: [node('t', 'trigger.manual'), node('end', 'logic.end')],
  edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }], ...over
})

function setup() {
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'wt1', name: 'x', path: '/x', branch: 'x', isMain: false, loaded: true, sessions: [] }] }] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const runs = new WorkflowRunStore(tempDir())
  const workflows = new WorkflowEngine({ projects, runs, env: { now: () => 1, call: async () => null, startSession: () => 's', sessionStatus: () => 'done', shell: async () => ({}) } })
  const call = (method, params) => dispatchV2(method, { projectId: 'p1', ...params }, { hub, projects, workflows, workflowRuns: runs, sessions: { agentRegistry: { checkOn() {} } } })
  return { call, projects, workflows }
}

test('welcome lists workflows', () => {
  assert.ok(welcomeCapabilities(false).includes('workflows'))
})

test('save, run, list, get, delete', async () => {
  const s = setup()
  const saved = await s.call('workflow.save', { workflow: draft() })
  assert.deepEqual([saved.ok, saved.result.version, saved.result.problems], [true, 1, []])
  const id = saved.result.id
  assert.equal(s.projects.require('p1').workflows[0].name, 'Ship')
  const ran = await s.call('workflow.run', { workflowId: id, worktreeId: 'wt1' })
  assert.equal(ran.ok, true)
  await s.workflows.settled('p1', ran.result.runId)
  const listed = await s.call('workflowRun.list', { workflowId: id })
  assert.deepEqual(listed.result.runs.map((r) => [r.id, r.status, r.subject]), [[ran.result.runId, 'succeeded', { repositoryId: 'r1', worktreeId: 'wt1' }]])
  const got = await s.call('workflowRun.get', { runId: ran.result.runId })
  assert.deepEqual(got.result.run.steps.map((x) => x.nodeId), ['t', 'end'])
  assert.equal((await s.call('workflowRun.cancel', { runId: ran.result.runId })).error.code, 'BAD_REQUEST')
  assert.deepEqual(await s.call('workflow.delete', { workflowId: id }), { ok: true, result: null })
  assert.equal(s.projects.require('p1').workflows, undefined)
  assert.deepEqual((await s.call('workflowRun.list', {})).result.runs, [])
})

test('errors: bad input, unknown ids, broken workflow saved disabled and refused to run', async () => {
  const s = setup()
  assert.equal((await s.call('workflow.save', { workflow: draft({ name: '' }) })).error.code, 'BAD_REQUEST')
  const broken = await s.call('workflow.save', { workflow: draft({ edges: [] }) })
  assert.deepEqual(broken.result.problems.filter((x) => x.severity === 'error').map((x) => x.nodeId), ['t'])
  assert.equal(s.projects.require('p1').workflows[0].enabled, false)
  assert.equal((await s.call('workflow.run', { workflowId: broken.result.id, worktreeId: 'wt1' })).error.code, 'BAD_REQUEST')
  assert.equal((await s.call('workflow.run', { workflowId: broken.result.id, worktreeId: 'nope' })).error.code, 'NOT_FOUND')
  assert.equal((await s.call('workflowRun.get', { runId: 'nope' })).error.code, 'NOT_FOUND')
  assert.equal((await s.call('workflow.delete', { workflowId: 'nope' })).error.code, 'NOT_FOUND')
})

test('without an engine the methods that run anything are TOOL_ERROR', async () => {
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [{ id: 'p1', name: 'D', settings: {}, globalSessions: [], repositories: [] }])
  const outcome = await dispatchV2('workflow.run', { projectId: 'p1', workflowId: 'w' }, { hub, projects })
  assert.equal(outcome.error.code, 'TOOL_ERROR')
})
