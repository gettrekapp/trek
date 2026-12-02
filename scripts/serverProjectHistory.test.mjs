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
