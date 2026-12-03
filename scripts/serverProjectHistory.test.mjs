// scripts/serverProjectHistory.test.mjs: the project history: subject recording, what each change records, history.list's feed and get_project_history.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HistoryStore } from '../server/src/history/store.ts'
import { BY_TREK, recordSubject } from '../server/src/history/record.ts'
import { removeDir } from './testPlatform.mjs'

function storeFor(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-project-history-')))
  t.after(() => removeDir(dir))
  return new HistoryStore(join(dir, 'history'))
}
const subject = { type: 'task', id: 't1', name: 'Fix it' }

test('recordSubject records with the context attribution, an explicit one, and context fields', (t) => {
  const history = storeFor(t)
  recordSubject({ history }, 'p', subject, 'task.created')
  recordSubject({ history }, 'p', subject, 'task.started', { context: { repoId: 'r', branch: 'task/fix-it' } }, BY_TREK)
  const [started, created] = history.feed('p').events
  assert.deepEqual([created.kind, created.actor, created.subject], ['task.created', { kind: 'user' }, subject])
  assert.deepEqual([started.kind, started.actor, started.context, started.repoId], ['task.started', { kind: 'trek' }, { repoId: 'r', branch: 'task/fix-it' }, undefined])
  recordSubject({}, 'p', subject, 'task.created') // no store: nothing, no throw
})

test('recordSubject folds a quick edit by the same actor into the subject\'s newest edit', (t) => {
  const history = storeFor(t)
  recordSubject({ history }, 'p', subject, 'task.edited', {}, undefined, 1000)
  recordSubject({ history }, 'p', { ...subject, name: 'Fix it now' }, 'task.edited', {}, undefined, 2000)
  let events = history.feed('p').events
  assert.equal(events.length, 1)
  assert.deepEqual([events[0].at, events[0].subject.name], [2000, 'Fix it now'])
  recordSubject({ history }, 'p', subject, 'task.edited', {}, undefined, 2000 + 5 * 60_000)
  events = history.feed('p').events
  assert.equal(events.length, 2, 'outside the window: a new entry')
})

test('recordSubject folds a quick workflow edit too', (t) => {
  const history = storeFor(t)
  const wf = { type: 'workflow', id: 'w1', name: 'Ship' }
  recordSubject({ history }, 'p', wf, 'workflow.edited', {}, undefined, 1000)
  recordSubject({ history }, 'p', { ...wf, name: 'Ship it' }, 'workflow.edited', {}, undefined, 2000)
  const events = history.feed('p').events
  assert.deepEqual(events.map((e) => [e.at, e.subject.name]), [[2000, 'Ship it']])
})

test('recordSubject clamps the name and detail', (t) => {
  const history = storeFor(t)
  recordSubject({ history }, 'p', { ...subject, name: 'n'.repeat(500) }, 'task.created', { detail: 'd'.repeat(5000) })
  const [e] = history.feed('p').events
  assert.equal(e.subject.name.length, 200)
  assert.equal(e.detail.length, 2000)
})

test('recordSubject drops an empty-branch context and an empty reason instead of failing', (t) => {
  const history = storeFor(t)
  recordSubject({ history }, 'p', subject, 'task.started', { context: { repoId: 'r', branch: '' } }, { actor: { kind: 'user' }, reason: '' })
  const [e] = history.feed('p').events
  assert.deepEqual([e.context, e.reason], [undefined, undefined])
})

// --- Automations (Task 6) ---
import { migrateAutomationRuns } from '../server/src/history/migrate.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { AutomationScheduler } from '../server/src/automations/scheduler.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { builtinAgents } from './agentsHarness.mjs'

const AGENTS = builtinAgents()
const T0 = Date.UTC(2026, 0, 5, 8, 59)

test('migrateAutomationRuns imports each past run once, with a deterministic id and level-bearing outcome', (t) => {
  const history = storeFor(t)
  const project = { id: 'p', automations: [{ id: 'a1', name: 'Nightly', history: [
    { at: 20, trigger: 'manual', outcome: 'failed', error: 'CAPACITY' },
    { at: 10, slot: 10, trigger: 'schedule', outcome: 'ran', sessionId: 's' }
  ] }] }
  migrateAutomationRuns(history, [project])
  migrateAutomationRuns(history, [project])
  const events = history.feed('p').events
  assert.deepEqual(events.map((e) => [e.id, e.kind, e.to.text, e.actor.kind, e.detail]), [
    ['run:a1:20', 'automation.run', 'failed', 'user', 'manual · CAPACITY'],
    ['run:a1:10', 'automation.run', 'ran', 'trek', 'schedule']
  ])
  assert.deepEqual(events[0].subject, { type: 'automation', id: 'a1', name: 'Nightly' })
  migrateAutomationRuns(history, [{ id: 'q' }, { id: 'r', automations: [{ id: 'a2', name: 'x' }] }]) // nothing to import: no throw
})

function automationSetup(t, automations = []) {
  const history = storeFor(t)
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [], automations }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  let n = 0
  const sessions = {
    start: (p, options) => {
      const id = `s${++n}`
      projects.apply(p.projectId, (d) => { d.globalSessions.push({ id, title: p.title, llm: { provider: 'claude' }, queue: [], status: 'idle', ptyId: `pty${n}`, context: options.context }) })
      return { sessionId: id, ptyId: `pty${n}` }
    },
    renew: () => ({ ptyId: `pty${++n}` })
  }
  let clock = T0
  const scheduler = new AutomationScheduler({ projects, sessions, history, now: () => clock })
  const call = (method, params, attribution) => unwrap(dispatchV2(method, { projectId: 'p1', ...params }, { hub, projects, automations: scheduler, sessions: { agentRegistry: AGENTS }, history, ...(attribution ? { attribution } : {}) }))
  return { history, projects, scheduler, call, advance: (ms) => (clock += ms), events: () => history.feed('p1').events }
}
/** A dispatch outcome's result, or its error thrown */
function unwrap(out) {
  if (out.ok) return out.result
  throw Object.assign(new Error(out.error.message), { code: out.error.code })
}
const autoInput = (over = {}) => ({ name: 'Nightly', prompt: 'Triage the inbox', schedule: { cron: '*/5 * * * *', tz: 'UTC' }, enabled: true, ...over })
const MCP = { actor: { kind: 'mcp', terminalId: 'tm1', sessionTitle: 'Claude' } }

test('automation.save and delete record created, edited, enabled/disabled and deleted', (t) => {
  const s = automationSetup(t)
  const { id } = s.call('automation.save', { automation: autoInput() })
  let events = s.events()
  assert.deepEqual(events.map((e) => [e.kind, e.subject]), [['automation.created', { type: 'automation', id, name: 'Nightly' }]])
  s.call('automation.save', { automation: autoInput({ id, prompt: 'Something else' }) })
  assert.equal(s.events()[0].kind, 'automation.edited')
  s.call('automation.save', { automation: autoInput({ id, prompt: 'Something else', enabled: false }) })
  events = s.events()
  assert.deepEqual(events.map((e) => e.kind), ['automation.disabled', 'automation.edited', 'automation.created'], 'only enabled changed: no edited')
  s.call('automation.save', { automation: autoInput({ id, prompt: 'Something else', enabled: true }) })
  assert.equal(s.events()[0].kind, 'automation.enabled')
  s.call('automation.save', { automation: autoInput({ id, name: 'Renamed', prompt: 'Something else' }) }, MCP)
  assert.deepEqual([s.events()[0].kind, s.events()[0].actor.kind, s.events()[0].subject.name], ['automation.edited', 'mcp', 'Renamed'])
  s.call('automation.save', { automation: autoInput({ id, name: 'Renamed', prompt: 'Something else' }) })
  assert.equal(s.events().length, 5, 'an unchanged save records nothing')
  s.call('automation.delete', { automationId: id })
  assert.deepEqual([s.events()[0].kind, s.events()[0].subject.name], ['automation.deleted', 'Renamed'])
})

test('a refused automation change records nothing', (t) => {
  const s = automationSetup(t)
  assert.throws(() => s.call('automation.save', { automation: autoInput({ name: '' }) }))
  assert.throws(() => s.call('automation.save', { automation: autoInput({ id: 'nope' }) }))
  assert.throws(() => s.call('automation.delete', { automationId: 'nope' }))
  assert.equal(s.events().length, 0)
})

test('automation runs: manual with the request attribution, schedule as trek, id run:<id>:<at>', (t) => {
  const s = automationSetup(t, [{ id: 'a', name: 'Nightly', prompt: 'Triage', schedule: { cron: '*/5 * * * *', tz: 'UTC' }, enabled: true, createdAt: T0, lastSlot: T0, history: [] }])
  s.call('automation.runNow', { automationId: 'a' }, MCP)
  let [e] = s.events()
  assert.deepEqual([e.id, e.kind, e.actor, e.to, e.detail, e.subject], [`run:a:${T0}`, 'automation.run', MCP.actor, { text: 'ran' }, 'manual', { type: 'automation', id: 'a', name: 'Nightly' }])
  s.advance(60_000)
  s.scheduler.run('p1', 'a', 'schedule', T0 + 60_000)
  ;[e] = s.events()
  assert.deepEqual([e.id, e.actor, e.detail], [`run:a:${T0 + 60_000}`, { kind: 'trek' }, 'schedule'])
  // migration after live recording adds nothing new
  migrateAutomationRuns(s.history, s.projects.all())
  assert.equal(s.events().length, 2)
})

test('a manual run keeps the request\'s reason, clamped', (t) => {
  const s = automationSetup(t, [{ id: 'a', name: 'Nightly', prompt: 'Triage', schedule: { cron: '*/5 * * * *', tz: 'UTC' }, enabled: true, createdAt: T0, lastSlot: T0, history: [] }])
  s.call('automation.runNow', { automationId: 'a' }, { ...MCP, reason: 'checking the fix' })
  assert.equal(s.events()[0].reason, 'checking the fix')
  s.advance(60_000)
  s.scheduler.run('p1', 'a', 'schedule', T0 + 60_000)
  assert.equal(s.events()[0].reason, undefined, 'a scheduled run has no reason')
  s.advance(60_000)
  s.call('automation.runNow', { automationId: 'a' }, { ...MCP, reason: 'r'.repeat(900) })
  assert.equal(s.events()[0].reason.length, 500)
})

test('an automation saved with the same values in another key order records nothing', (t) => {
  const s = automationSetup(t, [{ id: 'a', name: 'Nightly', prompt: 'Triage', schedule: { tz: 'UTC', cron: '*/5 * * * *' }, llm: { model: 'opus', provider: 'claude' }, enabled: true, createdAt: T0, lastSlot: T0, history: [] }])
  s.call('automation.save', { automation: { id: 'a', name: 'Nightly', prompt: 'Triage', schedule: { cron: '*/5 * * * *', tz: 'UTC' }, llm: { provider: 'claude', model: 'opus' }, enabled: true } })
  assert.deepEqual(s.events(), [])
})

// --- Tasks (Task 7) ---
import { execFileSync } from 'node:child_process'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'

function taskSetup(t) {
  const history = storeFor(t)
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const call = (method, params, attribution) => unwrap(dispatchV2(method, { projectId: 'p1', ...params }, { hub, projects, history, ...(attribution ? { attribution } : {}) }))
  return { history, call, events: () => history.feed('p1').events }
}

test('task changes: created, edited (quick edits folded), completed/reopened, archived/unarchived, deleted', (t) => {
  const s = taskSetup(t)
  const { id } = s.call('task.save', { task: { title: 'Fix it' } })
  assert.deepEqual(s.events().map((e) => [e.kind, e.subject, e.actor]), [['task.created', { type: 'task', id, name: 'Fix it' }, { kind: 'user' }]])
  s.call('task.save', { task: { id, title: 'Fix it now' } })
  s.call('task.save', { task: { id, title: 'Fix it now', details: 'quickly' } })
  assert.deepEqual(s.events().map((e) => e.kind), ['task.edited', 'task.created'], 'two quick saves: one entry')
  s.call('task.setCompleted', { taskId: id, completed: true }, MCP)
  assert.deepEqual([s.events()[0].kind, s.events()[0].actor.kind], ['task.completed', 'mcp'])
  s.call('task.setCompleted', { taskId: id, completed: true })
  assert.equal(s.events().length, 3, 'already completed: nothing')
  s.call('task.setCompleted', { taskId: id, completed: false })
  s.call('task.setArchived', { taskId: id, archived: true })
  s.call('task.setArchived', { taskId: id, archived: false })
  s.call('task.setArchived', { taskId: id, archived: true })
  const { id: other } = s.call('task.save', { task: { title: 'Other' } })
  const before = s.events().length
  s.call('task.reorder', { taskIds: [other, id] })
  assert.equal(s.events().length, before, 'reorder records nothing')
  s.call('task.delete', { taskId: id })
  assert.deepEqual(s.events().map((e) => [e.kind, e.subject.name]).slice(0, 6), [
    ['task.deleted', 'Fix it now'], ['task.created', 'Other'], ['task.archived', 'Fix it now'],
    ['task.unarchived', 'Fix it now'], ['task.archived', 'Fix it now'], ['task.reopened', 'Fix it now']
  ])
})

test('a refused task change records nothing', (t) => {
  const s = taskSetup(t)
  const { id } = s.call('task.save', { task: { title: 'Fix it' } })
  assert.throws(() => s.call('task.save', { task: { id: 'nope', title: 'x' } }))
  assert.throws(() => s.call('task.save', { task: { title: '' } }))
  assert.throws(() => s.call('task.setCompleted', { taskId: 'nope', completed: true }))
  assert.throws(() => s.call('task.setArchived', { taskId: 'nope', archived: true }))
  assert.throws(() => s.call('task.delete', { taskId: id }), 'not archived')
  assert.throws(() => s.call('task.delete', { taskId: 'nope' }))
  assert.equal(s.events().length, 1)
})

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t'
}

async function taskStartSetup(t, { startFails = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-project-history-start-')))
  t.after(() => removeDir(dir))
  const repoPath = join(dir, 'repos', 'r0')
  execFileSync('git', ['init', '-q', '-b', 'main', repoPath], { env: gitEnv })
  execFileSync('git', ['-C', repoPath, 'commit', '--allow-empty', '-q', '-m', 'init'], { env: gitEnv })
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { serverId: 'sid', name: 'box', repos: [{ id: 'r0', name: 'r0', path: repoPath }] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {} })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {}, onAttentionChange: () => {} })
  t.after(() => { poller.stop(); store.close() })
  const history = new HistoryStore(join(dir, 'history'))
  const sessions = {
    refreshAttention() {},
    blockPath: () => () => {},
    agentRegistry: AGENTS,
    assertRoomFor: () => {},
    start: (p) => {
      if (startFails) throw Object.assign(new Error('a project holds at most 500 sessions; close some first'), { code: 'CAPACITY' })
      return { sessionId: 's1', ptyId: 'pty1' }
    }
  }
  const plugins = { prProviders: () => [], handler: () => undefined }
  const call = (method, params, attribution) => dispatchV2(method, params, { store, hub, subscriber: { send() {} }, projects, poller, sessions, plugins, history, ...(attribution ? { attribution } : {}) })
  const created = await call('project.create', { name: 'P', repositories: [{ path: repoPath }] })
  const projectId = created.result.projectId
  await poller.refresh(repoPath)
  const repoId = projects.require(projectId).repositories[0].id
  return { call, projectId, repoId, events: () => history.feed(projectId, { types: ['task'] }).events }
}

test('task.start records task.started with the new branch as context, even when its session fails', async (t) => {
  for (const startFails of [false, true]) {
    const s = await taskStartSetup(t, { startFails })
    const taskId = (await s.call('task.save', { projectId: s.projectId, task: { title: 'Fix the login bug' } })).result.id
    const res = await s.call('task.start', { projectId: s.projectId, taskId, repositoryId: s.repoId }, MCP)
    assert.equal(res.ok, !startFails, JSON.stringify(res))
    const [e] = s.events()
    assert.deepEqual([e.kind, e.subject.name, e.context, e.repoId, e.branch, e.actor.kind], ['task.started', 'Fix the login bug', { repoId: s.repoId, branch: 'task/fix-the-login-bug' }, undefined, undefined, 'mcp'])
    const refused = await s.call('task.start', { projectId: s.projectId, taskId: 'nope', repositoryId: s.repoId })
    assert.equal(refused.ok, false)
    assert.equal(s.events().filter((x) => x.kind === 'task.started').length, 1)
  }
})

// --- Sessions and decisions (Task 8) ---
import { recordSessionStarted, recordSessionClosed, decisionRecorder } from '../server/src/history/sessionRecorder.ts'

const projectWith = () => ({
  id: 'p',
  globalSessions: [{ id: 'g1', title: 'Global chat' }, { id: 'run1', title: 'Nightly run', context: { kind: 'automation', automationId: 'a1' } }],
  repositories: [{ id: 'r', worktrees: [{ id: 'w', branch: 'feat', sessions: [{ id: 's1', title: 'Claude' }] }] }]
})

test('session started/closed: worktree context, Global without, automation run tabs skipped', (t) => {
  const history = storeFor(t)
  const project = projectWith()
  recordSessionStarted({ history }, project, 's1')
  recordSessionStarted({ history }, project, 'g1')
  recordSessionStarted({ history }, project, 'run1')
  recordSessionStarted({ history }, project, 'gone') // unknown: nothing, no throw
  recordSessionStarted({ history }, () => { throw new Error('project gone') }, 's1') // a lookup that throws: nothing, no throw
  recordSessionClosed({ history, attribution: MCP }, project, { session: project.repositories[0].worktrees[0].sessions[0], worktree: project.repositories[0].worktrees[0], repo: project.repositories[0] })
  const events = history.feed('p').events
  assert.deepEqual(events.map((e) => [e.kind, e.subject.id, e.context?.branch, e.context?.repoId, e.actor.kind]), [
    ['session.closed', 's1', 'feat', 'r', 'mcp'], ['session.started', 'g1', undefined, undefined, 'user'], ['session.started', 's1', 'feat', 'r', 'user']
  ])
})

test('decisionRecorder records an asked decision as the session itself', (t) => {
  const history = storeFor(t)
  const project = projectWith()
  const listen = decisionRecorder(history, (id) => (id === 'p' ? project : undefined))
  listen({ kind: 'session.decision', projectId: 'p', terminalId: 's1', state: 'asked', automation: false, at: 5 })
  listen({ kind: 'session.decision', projectId: 'p', terminalId: 's1', state: 'answered', automation: false, at: 6 })
  listen({ kind: 'session.started', projectId: 'p', terminalId: 's1', automation: false, at: 7 })
  listen({ kind: 'session.decision', projectId: 'p', terminalId: 'run1', state: 'asked', automation: true, at: 8 })
  listen({ kind: 'session.decision', projectId: 'p', terminalId: 'gone', state: 'asked', automation: false, at: 9 })
  listen({ kind: 'session.decision', projectId: 'other', terminalId: 's1', state: 'asked', automation: false, at: 10 })
  const events = history.feed('p').events
  assert.equal(events.length, 1)
  assert.deepEqual([events[0].kind, events[0].at, events[0].actor, events[0].subject.name, events[0].context?.branch], ['session.decision', 5, { kind: 'mcp', terminalId: 's1', sessionTitle: 'Claude' }, 'Claude', 'feat'])
})

test('session.start and session.close through dispatch record with the request attribution; a refused close records nothing', (t) => {
  const history = storeFor(t)
  const hub = new TopicHub()
  const project = { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [{ id: 'r1', name: 'app', path: '/repo', branchData: {}, worktrees: [{ id: 'w1', branch: 'feat', path: '/repo', sessions: [] }] }] }
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [project])
  const sessions = {
    start: (p) => {
      projects.apply(p.projectId, (d) => { d.repositories[0].worktrees[0].sessions.push({ id: 's1', title: p.title, llm: { provider: 'claude' }, queue: [], status: 'idle' }) })
      return { sessionId: 's1', ptyId: 'pty1' }
    },
    close: (p) => {
      projects.apply(p.projectId, (d) => { d.repositories[0].worktrees[0].sessions = d.repositories[0].worktrees[0].sessions.filter((s) => s.id !== p.sessionId) })
      return null
    }
  }
  const call = (method, params, attribution) => unwrap(dispatchV2(method, { projectId: 'p1', ...params }, { hub, projects, sessions, history, ...(attribution ? { attribution } : {}) }))
  call('session.start', { worktreeId: 'w1', title: 'Claude' }, MCP)
  assert.throws(() => call('session.close', { sessionId: 'nope' }))
  call('session.close', { sessionId: 's1' })
  const events = history.feed('p1').events
  assert.deepEqual(events.map((e) => [e.kind, e.subject.name, e.context, e.actor.kind]), [
    ['session.closed', 'Claude', { repoId: 'r1', branch: 'feat' }, 'user'],
    ['session.started', 'Claude', { repoId: 'r1', branch: 'feat' }, 'mcp']
  ])
})

// --- history.list's project feed (Task 9) ---
import { welcomeCapabilities } from '../server/src/capabilities.ts'

/** A project on a real repo with a history store; `call` throws a refusal. */
async function feedSetup(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-project-history-feed-')))
  t.after(() => removeDir(dir))
  const a = join(dir, 'repos', 'a')
  execFileSync('git', ['init', '-q', '-b', 'main', a], { env: gitEnv })
  execFileSync('git', ['-C', a, 'commit', '--allow-empty', '-q', '-m', 'init'], { env: gitEnv })
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { serverId: 'sid', name: 'box', repos: [{ id: 'a', name: 'a', path: a }] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {} })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {} })
  t.after(() => { poller.stop(); store.close() })
  const history = new HistoryStore(join(dir, 'history'))
  const sessions = { forgetProject() {}, forgetRepo() {}, forgetGlobal() {}, refreshAttention() {}, blockPath: () => () => {} }
  const ctx = { store, hub, subscriber: { send() {} }, projects, poller, sessions, terminal: { send() {}, bufferedAmount: () => 0 }, history, plugins: { prProviders: () => [] } }
  const call = async (method, params, extra = {}) => {
    const outcome = await dispatchV2(method, params, { ...ctx, ...extra })
    if (!outcome.ok) throw Object.assign(new Error(outcome.error.message), { code: outcome.error.code })
    return outcome.result
  }
  const { projectId } = await call('project.create', { name: 'P', repositories: [{ path: a }] })
  await poller.refresh(a)
  const repoId = projects.require(projectId).repositories[0].id
  await call('worktree.create', { projectId, repoId, branch: 'feat', createBranch: true })
  recordSubject(ctx, projectId, { type: 'task', id: 't1', name: 'Fix it' }, 'task.completed')
  recordSubject(ctx, projectId, { type: 'session', id: 's1', name: 'Claude' }, 'session.started', { context: { repoId, branch: 'feat' } })
  return { call, ctx, projectId, repoId, history }
}
const bad = (e) => e.code === 'BAD_REQUEST'

test('history.list without a branch is the project feed, filtered by level, types, repoId and actor', async (t) => {
  const s = await feedSetup(t)
  const kinds = async (p) => (await s.call('history.list', { projectId: s.projectId, ...p })).events.map((e) => e.kind)
  assert.deepEqual(await kinds({}), ['session.started', 'task.completed', 'created'])
  assert.deepEqual(await kinds({ level: 1 }), ['task.completed', 'created'])
  assert.deepEqual(await kinds({ types: ['task'] }), ['task.completed'])
  assert.deepEqual(await kinds({ repoId: s.repoId }), ['session.started', 'created'])
  assert.deepEqual(await kinds({ actor: 'trek' }), [])
  const page = await s.call('history.list', { projectId: s.projectId, limit: 1 })
  assert.equal(page.more, true)
  assert.deepEqual(await kinds({ before: page.events[0].id }), ['task.completed', 'created'])
  await assert.rejects(kinds({ branch: 'feat' }), bad)
  await assert.rejects(kinds({ level: 4 }), bad)
  await assert.rejects(kinds({ types: ['bogus'] }), bad)
  await assert.rejects(kinds({ types: 'task' }), bad)
  await assert.rejects(kinds({ types: [] }), (e) => bad(e) && /at least one/.test(e.message))
  await assert.rejects(kinds({ actor: 'x' }), bad)
  await assert.rejects(kinds({ limit: 0 }), bad)
  await assert.rejects(kinds({ repoId: 'nope' }), (e) => e.code === 'NOT_FOUND')
  assert.deepEqual(await s.call('history.list', { projectId: s.projectId }, { history: undefined }), { events: [], more: false })
})

test('history.list with repoId and branch is the branch\'s own history; scope feed makes it the branch-scoped project feed', async (t) => {
  const s = await feedSetup(t)
  const kinds = async (p) => (await s.call('history.list', { projectId: s.projectId, repoId: s.repoId, branch: 'feat', ...p })).events.map((e) => e.kind)
  assert.deepEqual(await kinds({ level: 4, types: ['bogus'] }), ['created'], 'per-branch mode ignores feed-only params')
  assert.deepEqual(await kinds({ scope: 'feed' }), ['session.started', 'created'])
  assert.deepEqual(await kinds({ scope: 'feed', level: 2 }), ['created'])
  await assert.rejects(kinds({ scope: 'feed', level: 4 }), bad)
  await assert.rejects(kinds({ scope: 'bogus' }), bad)
  await assert.rejects(s.call('history.list', { projectId: s.projectId, scope: 'feed', branch: 'feat' }), bad)
})

test('the welcome lists the projectHistory capability', () => {
  assert.ok(welcomeCapabilities(false).includes('projectHistory'))
})
