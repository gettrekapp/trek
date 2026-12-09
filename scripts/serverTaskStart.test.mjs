// scripts/serverTaskStart.test.mjs — task.start: a new worktree on task/<slug> from a real git repo, and a
// session started there with the task as its first message (a fake session manager; no agent runs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { freeTaskBranch } from '../server/src/tasks/taskHandlers.ts'
import { realPath } from '../src/host/pathContainment.ts'
import { removeDir } from './testPlatform.mjs'
import { builtinAgents } from './agentsHarness.mjs'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { createTriggerRouter, worktreeOnBranch } from '../server/src/workflows/triggers.ts'

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t'
}
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' })

async function setup(t, { startFails = false, startError, full = false, repos = 1, agentsOn, triggers } = {}) {
  const dir = realPath(mkdtempSync(join(tmpdir(), 'trek-task-start-')))
  t.after(() => removeDir(dir))
  const paths = []
  for (let i = 0; i < repos; i++) {
    const p = join(dir, 'repos', `r${i}`)
    execFileSync('git', ['init', '-q', '-b', 'main', p], { env: gitEnv })
    git(p, 'commit', '--allow-empty', '-q', '-m', 'init')
    paths.push(p)
  }
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { serverId: 'sid', name: 'box', repos: paths.map((p, i) => ({ id: `r${i}`, name: `r${i}`, path: p })) })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {} })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {}, onAttentionChange: () => {} })
  t.after(() => { poller.stop(); store.close() })
  const started = []
  const sessions = {
    refreshAttention() {},
    blockPath: () => () => {},
    agentRegistry: builtinAgents(agentsOn ? { enabled: agentsOn } : {}),
    assertRoomFor: () => {
      if (full) throw Object.assign(new Error('the server is running its maximum of 1 sessions'), { code: 'CAPACITY' })
    },
    start: (p) => {
      if (startError) throw startError
      if (startFails) throw Object.assign(new Error('a project holds at most 500 sessions; close some first'), { code: 'CAPACITY' })
      started.push(p)
      return { sessionId: `s${started.length}`, ptyId: `pty${started.length}` }
    }
  }
  // No plugins: no PR provider, and no plugin method (an unknown method is NOT_FOUND).
  const plugins = { prProviders: () => [], ticketProviders: () => [], ticketWriters: () => [], handler: () => undefined, settingsChanged: () => {} }
  // W3a: `triggers(projects)` makes the context's workflowTriggers (none: the server runs no workflows)
  const workflowTriggers = triggers?.(projects)
  const call = (method, params) => dispatchV2(method, params, { store, hub, subscriber: { send() {} }, projects, poller, sessions, plugins, ...(workflowTriggers ? { workflowTriggers } : {}) })
  const created = await call('project.create', { name: 'P', repositories: paths.map((path) => ({ path })) })
  const projectId = created.result.projectId
  for (const p of paths) await poller.refresh(p)
  const project = () => projects.require(projectId)
  const repoIds = project().repositories.map((r) => r.id)
  const addTask = async (title, extra = {}) => (await call('task.save', { projectId, task: { title, ...extra } })).result.id
  return { dir, paths, call, project, projectId, repoIds, started, addTask, projects }
}

test('task.start makes task/<slug>, starts a session with the task prompt, and records the start', async (t) => {
  const s = await setup(t)
  const taskId = await s.addTask('Fix the login bug', { details: 'It 500s.' })
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0] })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.result.branch, 'task/fix-the-login-bug')
  const wt = s.project().repositories[0].worktrees.find((w) => w.id === res.result.worktreeId)
  assert.equal(wt.branch, 'task/fix-the-login-bug')
  assert.ok(existsSync(wt.path))
  assert.equal(s.started.length, 1)
  assert.equal(s.started[0].worktreeId, res.result.worktreeId)
  assert.equal(s.started[0].title, 'Fix the login bug')
  assert.equal('llm' in s.started[0], false)
  assert.equal('linkWarnings' in res.result, false)
  assert.match(s.started[0].initialMessage, /^Fix the login bug\n\nIt 500s\.\n\nThis is Trek task /)
  const [start] = s.project().tasks[0].starts
  assert.deepEqual([start.repositoryId, start.worktreeId, start.branch, start.sessionId], [s.repoIds[0], res.result.worktreeId, 'task/fix-the-login-bug', 's1'])
})

test('task.start picks -2 when the branch is taken, and starts in the repository asked for', async (t) => {
  const s = await setup(t, { repos: 2 })
  git(s.paths[1], 'branch', 'task/same')
  const taskId = await s.addTask('Same')
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[1] })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.result.branch, 'task/same-2')
  assert.ok(s.project().repositories[1].worktrees.some((w) => w.id === res.result.worktreeId))
})

test('task.start refusals: archived task, unknown repository, unknown task, Tasks off', async (t) => {
  const s = await setup(t)
  const taskId = await s.addTask('Old')
  await s.call('task.setArchived', { projectId: s.projectId, taskId, archived: true })
  const code = async (params) => (await s.call('task.start', { projectId: s.projectId, ...params })).error?.code
  assert.equal(await code({ taskId, repositoryId: s.repoIds[0] }), 'BAD_REQUEST')
  await s.call('task.setArchived', { projectId: s.projectId, taskId, archived: false })
  assert.equal(await code({ taskId, repositoryId: 'nope' }), 'NOT_FOUND')
  assert.equal(await code({ taskId: 'nope', repositoryId: s.repoIds[0] }), 'NOT_FOUND')
  await s.call('project.updateSettings', { projectId: s.projectId, settings: { tasksEnabled: false } })
  assert.equal(await code({ taskId, repositoryId: s.repoIds[0] }), 'TOOL_ERROR')
  assert.equal(s.project().repositories[0].worktrees.filter((w) => !w.isMain).length, 0, 'no worktree was made')
})

test('task.start: a session that fails keeps the worktree, records the start without a session, and names the branch', async (t) => {
  const s = await setup(t, { startFails: true })
  const taskId = await s.addTask('Busy')
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0] })
  assert.equal(res.error?.code, 'CAPACITY')
  assert.match(res.error.message, /task\/busy/)
  const [start] = s.project().tasks[0].starts
  assert.equal(start.branch, 'task/busy')
  assert.equal('sessionId' in start, false)
  assert.ok(s.project().repositories[0].worktrees.some((w) => w.branch === 'task/busy'))
})

const extraWorktrees = (s) => s.project().repositories.flatMap((r) => r.worktrees).filter((w) => !w.isMain).length

test('task.start checks llm before any git work; a good one reaches the session', async (t) => {
  const s = await setup(t)
  const taskId = await s.addTask('Pick')
  for (const llm of [{ provider: 'nope' }, 'claude', { provider: 7 }]) {
    const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0], llm })
    assert.equal(res.error?.code, 'BAD_REQUEST', JSON.stringify(llm))
  }
  assert.equal(extraWorktrees(s), 0, 'no worktree was made')
  assert.equal(s.started.length, 0)
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0], llm: { provider: 'claude' } })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(s.started[0].llm.provider, 'claude')
})

test('task.start: an agent turned off in the project is refused before any git work', async (t) => {
  const s = await setup(t, { agentsOn: () => false })
  const taskId = await s.addTask('Off')
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0], llm: { provider: 'claude' } })
  assert.equal(res.error?.code, 'BAD_REQUEST', JSON.stringify(res))
  assert.match(res.error.message, /turned off/)
  assert.equal(extraWorktrees(s), 0, 'no worktree was made')
  assert.equal(s.started.length, 0)
})

test('task.start: no room for a session refuses before any git work', async (t) => {
  const s = await setup(t, { full: true })
  const taskId = await s.addTask('Full')
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0] })
  assert.equal(res.error?.code, 'CAPACITY')
  assert.equal(extraWorktrees(s), 0)
  assert.equal(s.project().tasks[0].starts, undefined)
})

test('task.start: a session failure with no wire code is TOOL_ERROR, still naming the branch', async (t) => {
  const s = await setup(t, { startError: Object.assign(new Error('spawn exploded'), { code: 'ENOENT' }) })
  const taskId = await s.addTask('Odd')
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0] })
  assert.equal(res.error?.code, 'TOOL_ERROR')
  assert.match(res.error.message, /task\/odd.*spawn exploded/)
})

test('task.start: a session failure keeps the error details it carried', async (t) => {
  const s = await setup(t, { startError: Object.assign(new Error('no room'), { code: 'CAPACITY', details: { reason: 'the server is full' } }) })
  const taskId = await s.addTask('Full')
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0] })
  assert.equal(res.error?.code, 'CAPACITY')
  assert.equal(res.error.details?.reason, 'the server is full')
})

test('task.start gives the session a title cut to the session title limit', async (t) => {
  const s = await setup(t)
  const title = 'x'.repeat(200)
  const taskId = await s.addTask(title)
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0] })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.ok(s.started[0].title.length <= 200 && s.started[0].title.startsWith('xxx'))
})

test('freeTaskBranch: git failing to read a branch is GIT_ERROR', async (t) => {
  const dir = realPath(mkdtempSync(join(tmpdir(), 'trek-task-nogit-')))
  t.after(() => removeDir(dir))
  await assert.rejects(freeTaskBranch(join(dir, 'missing'), 'x'), (err) => err.code === 'GIT_ERROR')
})

const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const onTask = (over = {}) => ({
  name: 'On task', enabled: true, inputs: [], settings: { concurrency: 'skip' },
  nodes: [node('t', 'trigger.task'), node('end', 'logic.end')],
  edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }], ...over
})
/** A router that records each event and answers `answer` */
const fakeRouter = (answer = { started: ['run1'], refused: [] }) => {
  const fired = []
  return { fired, router: { fire: async (e) => (fired.push(e), answer), pruneHeld() {} } }
}
const saveWorkflow = async (s, workflow) => (await s.call('workflow.save', { projectId: s.projectId, workflow })).result.id

test('task.start with a workflow: the worktree, no session, a task event for the workflow, the start recorded with it', async (t) => {
  const f = fakeRouter()
  const s = await setup(t, { triggers: () => f.router })
  const workflowId = await saveWorkflow(s, onTask())
  const taskId = await s.addTask('Fix the login bug', { details: 'It 500s.' })
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0], workflowId })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.deepEqual(Object.keys(res.result).sort(), ['branch', 'runId', 'worktreeId'])
  assert.deepEqual([res.result.branch, res.result.runId], ['task/fix-the-login-bug', 'run1'])
  assert.equal(s.started.length, 0, 'no session starts')
  assert.deepEqual(f.fired, [{
    kind: 'task', projectId: s.projectId, workflowId, repoId: s.repoIds[0], worktreeId: res.result.worktreeId,
    task: { id: taskId, title: 'Fix the login bug', description: 'It 500s.', branch: 'task/fix-the-login-bug' }
  }])
  const [start] = s.project().tasks[0].starts
  assert.deepEqual([start.worktreeId, start.branch, start.workflowId, 'sessionId' in start], [res.result.worktreeId, 'task/fix-the-login-bug', workflowId, false])
})

test('task.start with a workflow the router refuses keeps the worktree and answers runError', async (t) => {
  const f = fakeRouter({ started: [], refused: [{ workflowId: 'x', text: 'the workflow is disabled' }] })
  const s = await setup(t, { triggers: () => f.router })
  const workflowId = await saveWorkflow(s, onTask())
  const taskId = await s.addTask('Fix it')
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0], workflowId })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.deepEqual([res.result.runError, 'runId' in res.result, 'sessionId' in res.result], ['the workflow is disabled', false, false])
  assert.ok(s.project().repositories[0].worktrees.some((w) => w.id === res.result.worktreeId))
})

test('task.start with a workflow: unknown, off, not a task trigger, with an llm, or no workflows here are refused before any git work', async (t) => {
  const s = await setup(t, { triggers: () => fakeRouter().router })
  const off = await saveWorkflow(s, onTask({ enabled: false }))
  const manual = await saveWorkflow(s, onTask({ name: 'By hand', nodes: [node('t', 'trigger.manual'), node('end', 'logic.end')] }))
  const taskId = await s.addTask('Fix it')
  const worktrees = () => s.project().repositories[0].worktrees.length
  const before = worktrees()
  const refused = async (workflowId) => {
    const r = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0], workflowId })
    return [r.error?.code, r.error?.message]
  }
  assert.deepEqual(await refused('nope'), ['NOT_FOUND', 'No workflow with id "nope"'])
  assert.deepEqual(await refused(off), ['CONFLICT', 'the workflow is off'])
  assert.deepEqual(await refused(manual), ['BAD_REQUEST', "the workflow doesn't start on a task"])
  // No session starts, so a model has nothing to run (amendment A7d)
  const on = await saveWorkflow(s, onTask({ name: 'On' }))
  const withLlm = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0], workflowId: on, llm: { provider: 'any' } })
  assert.deepEqual([withLlm.error?.code, withLlm.error?.message], ['BAD_REQUEST', "llm doesn't apply when a workflow starts the task"])
  assert.equal(worktrees(), before)
  const plain = await setup(t)
  const id = await saveWorkflow(plain, onTask())
  const task = await plain.addTask('Fix it')
  const r = await plain.call('task.start', { projectId: plain.projectId, taskId: task, repositoryId: plain.repoIds[0], workflowId: id })
  assert.deepEqual([r.error.code, r.error.message], ['TOOL_ERROR', 'this server runs no workflows'])
})

test('task.start with a workflow needs no room for a session', async (t) => {
  const s = await setup(t, { full: true, triggers: () => fakeRouter().router })
  const workflowId = await saveWorkflow(s, onTask())
  const taskId = await s.addTask('Fix it')
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0], workflowId })
  assert.equal(res.ok, true, JSON.stringify(res))
})

test('task.start with a workflow, end to end: the run starts on the new worktree with task.*', async (t) => {
  let engine
  const s = await setup(t, {
    triggers: (projects) => {
      const dir = realPath(mkdtempSync(join(tmpdir(), 'trek-task-wf-')))
      t.after(() => removeDir(dir))
      engine = new WorkflowEngine({
        projects, runs: new WorkflowRunStore(dir), log: () => {},
        env: { now: Date.now, call: async () => null, startSession: () => 's', sessionStatus: () => undefined, shell: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) }
      })
      return createTriggerRouter({
        engine,
        workflows: (id) => projects.require(id).workflows ?? [],
        worktreeFor: (projectId, repoId, branch) => worktreeOnBranch(projects.require(projectId), repoId, branch),
        log: () => {}
      })
    }
  })
  const workflowId = await saveWorkflow(s, onTask())
  const taskId = await s.addTask('Ship it')
  const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoIds[0], workflowId })
  assert.equal(res.ok, true, JSON.stringify(res))
  const run = await engine.settled(s.projectId, res.result.runId)
  assert.deepEqual(
    [run.status, run.subject.worktreeId, run.trigger.by, run.trigger.task],
    ['succeeded', res.result.worktreeId, 'task', { id: taskId, title: 'Ship it', description: '', branch: 'task/ship-it' }]
  )
})
