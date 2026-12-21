// scripts/serverSessions.test.mjs — locating sessions, and the SessionManager against a fake pty.
import test from 'node:test'
import assert from 'node:assert/strict'
import { findSession, findWorktree } from '../server/src/sessions/locate.ts'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { PROMPT_NOT_TAKEN, SessionManager } from '../server/src/sessions/manager.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { McpAccessStore } from '../server/src/mcp/access.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { builtinAgentEntries, builtinAgents } from './agentsHarness.mjs'
import { createAgentRegistry } from '../server/src/agents/registry.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'

// The server resolves paths as pathContainment's realPath does: on Windows the native realpath,
// which also expands an 8.3 temp folder (C:\Users\RUNNER~1\…) to its long name.
const real = process.platform === 'win32' ? realpathSync.native : realpathSync

const s = (id) => ({ id, title: id, llm: { provider: 'claude' }, queue: [], status: 'idle' })
const project = {
  id: 'p', name: 'P', settings: {},
  globalSessions: [s('g1')],
  repositories: [{ id: 'r', name: 'R', path: '/r/a', branchData: {}, worktrees: [
    { id: 'm', name: 'R', path: '/r/a', isMain: true, loaded: false, sessions: [s('s1')] },
    { id: 'w', name: 'x', path: '/r/a-x', isMain: false, loaded: true, sessions: [s('s2')] }
  ] }]
}

test('findSession finds worktree and Global sessions, or answers NOT_FOUND / BAD_REQUEST', () => {
  const a = findSession(project, 's2')
  assert.equal(a.session.id, 's2')
  assert.equal(a.worktree.id, 'w')
  assert.equal(a.repo.id, 'r')
  const g = findSession(project, 'g1')
  assert.equal(g.session.id, 'g1')
  assert.equal(g.worktree, undefined)
  assert.throws(() => findSession(project, 'nope'), (e) => e.code === 'NOT_FOUND')
  assert.throws(() => findSession(project, 3), (e) => e.code === 'BAD_REQUEST')
})

test('findWorktree', () => {
  assert.equal(findWorktree(project, 'w').worktree.path, '/r/a-x')
  assert.throws(() => findWorktree(project, 'nope'), (e) => e.code === 'NOT_FOUND')
})

function fakeSpawner() {
  const spawned = []
  // ignoreHup: kill() without SIGKILL leaves the process running, as an agent that ignores SIGHUP
  const hooks = { calls: 0, failAt: new Set(), onSpawn: undefined, ignoreHup: false }
  const spawner = (opts) => {
    hooks.calls++
    if (hooks.failAt.has(hooks.calls)) throw new Error(`spawn ${hooks.calls} failed`)
    const proc = {
      opts, written: [], killed: false, dataCb: () => {}, exitCb: () => {},
      onData(cb) { this.dataCb = cb }, onExit(cb) { this.exitCb = cb },
      write(d) { this.written.push(d) }, resize() {}, pause() {}, resume() {},
      kill(signal) { this.killed = true; if (!hooks.ignoreHup || signal === 'SIGKILL') setImmediate(() => this.exitCb(129)) },
      emit(d) { this.dataCb(d) }, exit(code) { this.exitCb(code) }
    }
    spawned.push(proc)
    hooks.onSpawn?.(proc)
    return proc
  }
  return { spawned, spawner, hooks }
}

const tick = () => new Promise((r) => setImmediate(r))
/** The agent command a spawn ran (the shell's -c argument). */
const cmd = (proc) => proc.opts.args.at(-1)

function setup(t, { llm, maxSessions, mcpAccess, pluginEnv, activity, commandExists, platform = 'linux', enabled, usageTimeoutMs, enterChecksMs, agents = (store) => builtinAgents({ serverConfig: (id) => store.agentServerConfig(id), enabled }) } = {}) {
  const dir = real(mkdtempSync(join(tmpdir(), 'trek-sessions-')))
  t.after(() => removeDir(dir))
  const a = join(dir, 'repos', 'a')
  const b = join(dir, 'repos', 'b')
  mkdirSync(a, { recursive: true })
  mkdirSync(b, { recursive: true })
  mkdirSync(join(dir, 'repos', 'a-x'))
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [{ id: 'a', name: 'a', path: a }, { id: 'b', name: 'b', path: b }], ...(llm ? { llm } : {}), ...(maxSessions ? { maxSessions } : {}) })
  const store = new ConfigStore(configPath)
  t.after(() => store.close())
  const hub = new TopicHub()
  const saves = []
  let n = 0
  const projects = new ProjectState({
    hub, store: { save: (p) => saves.push(structuredClone(p)), remove: () => {} },
    onSummariesChange: () => {}, newId: () => `id${++n}`
  })
  const fake = fakeSpawner()
  const discoveries = []
  const scheduled = []
  const clock = { t: 1_000_000 }
  // A POSIX server's launches (a login shell's -c, which `cmd` reads) on any OS: winLaunch.ts's
  // Windows launches are checked in serverWinLaunch.test.mjs.
  const sessions = new SessionManager({
    projects, store, hub, spawner: fake.spawner, now: () => clock.t, mcpAccess, pluginEnv, activity, commandExists, platform,
    agents: agents(store), usageTimeoutMs, enterChecksMs,
    discover: async (cwd, ageMs, exclude, agentId) => {
      discoveries.push({ cwd, ageMs, exclude, agentId })
      const next = sessions.__nextDiscovery
      return typeof next === 'function' ? next() : next
    },
    schedule: (fn, ms) => { const job = { fn, ms, cancelled: false }; scheduled.push(job); return { cancel: () => { job.cancelled = true } } }
  })
  t.after(() => sessions.stopAll())
  const projectId = projects.create('P', [{ registered: { id: 'a', name: 'a', path: a }, name: undefined }])
  // A linked worktree row as the poller would add it
  projects.apply(projectId, (d) => {
    d.repositories[0].worktrees.push({ id: 'wx', name: 'x', path: join(dir, 'repos', 'a-x'), branch: 'x', isMain: false, loaded: false, sessions: [] })
  })
  const project = () => projects.require(projectId)
  const main = () => project().repositories[0].worktrees[0]
  const wx = () => project().repositories[0].worktrees[1]
  return { dir, a, b, store, hub, projects, sessions, saves, projectId, project, main, wx, ...fake, discoveries, scheduled, clock }
}

/** A feed that records what the SessionManager emits */
const recorder = () => {
  const events = []
  return { events, emit: (e) => events.push(e), kinds: () => events.map((e) => (e.kind === 'session.status' ? `${e.from}>${e.to}:${e.cause}` : e.kind === 'session.decision' ? `decision:${e.state}` : e.kind)) }
}

const size = { cols: 100, rows: 30 }

test('start: spawns the agent in the worktree, records the session and loads the worktree', (t) => {
  const s = setup(t)
  const savesBefore = s.saves.length
  const { sessionId, ptyId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const session = s.wx().sessions[0]
  assert.equal(session.id, sessionId)
  assert.equal(session.agentSessionId, sessionId)
  assert.equal(session.ptyId, ptyId)
  assert.equal(session.status, 'idle')
  assert.equal(session.title, 'x')
  assert.deepEqual(session.queue, [])
  assert.equal(s.wx().loaded, true)
  assert.ok(s.saves.length > savesBefore, 'a new session is saved')
  const proc = s.spawned[0]
  assert.equal(cmd(proc), `claude --permission-mode auto --session-id ${sessionId}`)
  assert.equal(proc.opts.args[0], '-ilc')
  assert.equal(proc.opts.cwd, s.wx().path)
  assert.deepEqual([proc.opts.cols, proc.opts.rows], [100, 30])
  assert.equal(proc.opts.env.TREK_SESSION_ID, sessionId)
  assert.equal(proc.opts.env.TREK_WORKTREE_ID, 'wx')
  assert.equal(s.sessions.terminals.has(ptyId), true)
})

test("start: the plugins' env (sessionEnv, S3) under core's TREK_* and the agent's own env; none for a Global session", (t) => {
  const asked = []
  const pluginEnv = (projectId, worktreeId) => {
    asked.push([projectId, worktreeId])
    // The registry drops a TREK_WORKTREE_ID; the manager would keep core's anyway.
    return { TREK_SIM_UDID: asked.length === 1 ? 'U1' : 'U2', TREK_WORKTREE_ID: 'evil', SHARED: 'plugin' }
  }
  // Claude with an env of its own: the provider's value wins over a plugin's.
  const agents = (store) => createAgentRegistry({
    serverConfig: (id) => store.agentServerConfig(id),
    agents: builtinAgentEntries().map((e) => e.agent.id !== 'claude' ? e : {
      ...e,
      agent: { ...e.agent, buildLaunch: (opts, config) => ({ ...e.agent.buildLaunch(opts, config), env: { SHARED: 'agent' } }) }
    })
  })
  const s = setup(t, { pluginEnv, agents })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const env = s.spawned[0].opts.env
  assert.equal(env.TREK_SIM_UDID, 'U1')
  assert.equal(env.TREK_WORKTREE_ID, 'wx')
  assert.equal(env.SHARED, 'agent')
  assert.deepEqual(asked, [[s.projectId, 'wx']])
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  assert.equal(s.spawned[1].opts.env.TREK_SIM_UDID, undefined)
  assert.equal(asked.length, 1, 'not asked for a Global session')
  // A restart reads it again.
  const sessionId = s.wx().sessions[0].id
  s.spawned[0].exit(0)
  s.sessions.restart({ projectId: s.projectId, sessionId, ...size })
  assert.equal(asked.length, 2)
  assert.equal(s.spawned[2].opts.env.TREK_SIM_UDID, 'U2')
  assert.equal(s.spawned[2].opts.env.TREK_WORKTREE_ID, 'wx')
})

test('start: a pluginEnv that throws does not stop the launch', (t) => {
  const errors = t.mock.method(console, 'error', () => {})
  const s = setup(t, { pluginEnv: () => { throw new Error('boom') } })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.equal(s.spawned.length, 1)
  assert.equal(s.spawned[0].opts.env.TREK_WORKTREE_ID, 'wx')
  assert.ok(errors.mock.calls.length >= 1)
})

test('start: titles, session types, LLM resolution and refusals', (t) => {
  const s = setup(t, { llm: { llmDefault: { provider: 'gemini' }, providers: {} } })
  s.projects.apply(s.projectId, (d) => {
    d.settings.sessionTypes = [{ id: 'rev', name: 'Review', systemPrompt: 'Review it', initialMessage: 'go', llm: { provider: 'codex' } }]
  })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.deepEqual(s.wx().sessions.map((x) => x.title), ['x', 'Gemini 2'])
  assert.match(cmd(s.spawned[0]), /^gemini /, 'the server default applies with no project default')

  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', sessionTypeId: 'rev', ...size })
  const typed = s.wx().sessions[2]
  assert.equal(typed.title, 'Review')
  assert.equal(typed.sessionTypeId, 'rev')
  assert.equal(typed.systemPrompt, 'Review it')
  assert.equal(typed.agentSessionId, undefined, 'codex ids are discovered')
  assert.match(cmd(s.spawned[2]), /^codex .*developer_instructions=.*Review it.* -- 'go'$/)

  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: { provider: 'claude', model: 'opus' }, title: ' Mine ', ...size })
  assert.equal(s.wx().sessions[3].title, 'Mine')
  assert.match(cmd(s.spawned[3]), /^claude .*--model 'opus'/)

  const code = (fn) => { try { fn() } catch (e) { return e.code } return 'ok' }
  assert.equal(code(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', sessionTypeId: 'nope', ...size })), 'BAD_REQUEST')
  assert.equal(code(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'nope', ...size })), 'NOT_FOUND')
  assert.equal(code(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', cols: 0, rows: 30 })), 'BAD_REQUEST')
  assert.equal(code(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: 'claude', ...size })), 'BAD_REQUEST')
  s.projects.apply(s.projectId, (d) => { d.repositories[0].worktrees[1].missing = true })
  assert.equal(code(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })), 'BAD_REQUEST')
})

test('start: a blocked path is IN_USE', (t) => {
  const s = setup(t)
  const unblock = s.sessions.blockPath(s.wx().path)
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size }), (e) => e.code === 'IN_USE')
  unblock()
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
})

test('Global sessions run in the first repo with the others as addDirs', (t) => {
  const s = setup(t)
  s.projects.apply(s.projectId, (d) => {
    d.repositories.push({ id: 'rb', name: 'b', path: s.b, branchData: {}, worktrees: [{ id: 'mb', name: 'b', path: s.b, isMain: true, loaded: false, sessions: [] }] })
    d.settings.globalSystemPrompt = 'Be global'
  })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  assert.equal(s.project().globalSessions[0].id, sessionId)
  assert.equal(s.project().globalSessions[0].title, 'Claude')
  const proc = s.spawned[0]
  assert.equal(proc.opts.cwd, s.a)
  assert.match(cmd(proc), /--append-system-prompt 'Be global' --add-dir '.*[\\/]repos[\\/]b'/)
  assert.equal(proc.opts.env.TREK_WORKTREE_ID, undefined)
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  assert.equal(s.project().globalSessions[1].title, 'Claude 2')
})

test("start: the server's addDirs (outside the allowlist too) join the launch's; a client's are refused; a restart loses them", (t) => {
  const s = setup(t)
  const outside = mkdtempSync(join(tmpdir(), 'trek-adddirs-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, addDirs: [outside], ...size })), 'BAD_REQUEST')
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size }, { addDirs: [outside, s.wx().path] })
  const launched = cmd(s.spawned.at(-1))
  assert.ok(launched.includes(`--add-dir '${outside}'`), launched)
  assert.ok(launched.includes(`--add-dir '${s.wx().path}'`), launched)
  s.spawned.at(-1).exit(0)
  s.sessions.restart({ projectId: s.projectId, sessionId, ...size })
  assert.doesNotMatch(cmd(s.spawned.at(-1)), /--add-dir/)
})

test('exit marks the session exited; restart resumes it; restart while running is refused', (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.throws(() => s.sessions.restart({ projectId: s.projectId, sessionId, ...size }), (e) => e.code === 'BAD_REQUEST')
  s.spawned[0].exit(3)
  let session = s.wx().sessions[0]
  assert.equal(session.status, 'exited')
  assert.equal(session.exitCode, 3)
  assert.equal(session.ptyId, undefined)
  const { ptyId } = s.sessions.restart({ projectId: s.projectId, sessionId, cols: 90, rows: 20 })
  session = s.wx().sessions[0]
  assert.equal(session.ptyId, ptyId)
  assert.equal(session.status, 'idle')
  assert.equal(session.exitCode, undefined)
  assert.equal(cmd(s.spawned[1]), `claude --permission-mode auto --resume ${sessionId}`)
})

test('close kills the pty and removes the session', async (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.close({ projectId: s.projectId, sessionId })
  assert.equal(s.spawned[0].killed, true)
  assert.deepEqual(s.wx().sessions, [])
  await tick()
  assert.deepEqual(s.wx().sessions, [], 'the kill does not resurrect it')
})

test('unload kills the ptys and keeps the sessions idle; load resumes them; complete survives', async (t) => {
  const s = setup(t)
  const one = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const two = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.markComplete({ projectId: s.projectId, sessionId: two.sessionId, complete: true })
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  await tick()
  assert.ok(s.spawned.every((p) => p.killed))
  assert.equal(s.wx().loaded, false)
  assert.deepEqual(s.wx().sessions.map((x) => [x.status, x.ptyId]), [['idle', undefined], ['complete', undefined]])

  s.sessions.loadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.equal(s.wx().loaded, true)
  assert.deepEqual(s.spawned.slice(2).map(cmd), [
    `claude --permission-mode auto --resume ${one.sessionId}`,
    `claude --permission-mode auto --resume ${two.sessionId}`
  ])
  assert.deepEqual([s.spawned[2].opts.cols, s.spawned[2].opts.rows], [120, 32])
  s.sessions.loadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.equal(s.spawned.length, 4, 'loading twice spawns nothing more')
})

test('start on an unloaded worktree resumes its other sessions first', (t) => {
  const s = setup(t)
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[1].sessions.push({ id: 'old', agentSessionId: '22222222-2222-4222-8222-222222222222', title: 'Old', llm: { provider: 'claude' }, queue: [], status: 'idle' })
  })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.match(cmd(s.spawned[0]), /--resume 22222222-2222-4222-8222-222222222222$/)
  assert.match(cmd(s.spawned[1]), /--session-id /)
})

test('restart of a worktree session needs the worktree loaded', (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.throws(() => s.sessions.restart({ projectId: s.projectId, sessionId, ...size }), (e) => e.code === 'BAD_REQUEST' && /load/.test(e.message))
})

test('Codex ids are discovered and then used to resume', async (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: { provider: 'codex' }, ...size })
  assert.equal(s.scheduled.length, 1)
  assert.equal(s.scheduled[0].ms, 2000)
  s.sessions.__nextDiscovery = undefined
  await s.scheduled[0].fn()
  assert.equal(s.discoveries[0].cwd, s.wx().path)
  assert.equal(s.scheduled.length, 2, 'not found yet: polls again')
  s.sessions.__nextDiscovery = 'cdx-1'
  await s.scheduled[1].fn()
  assert.equal(s.wx().sessions[0].agentSessionId, 'cdx-1')
  assert.equal(s.scheduled.length, 2, 'found: stops polling')
  s.spawned[0].exit(0)
  s.sessions.restart({ projectId: s.projectId, sessionId, ...size })
  assert.match(cmd(s.spawned[1]), /^codex resume 'cdx-1' /)
})

test('stopAll kills every pty and ignores their exits', async (t) => {
  const s = setup(t)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.stopAll()
  await tick()
  assert.equal(s.spawned[0].killed, true)
  assert.notEqual(s.wx().sessions[0].status, 'exited')
})

const codeOf = (fn) => { try { fn() } catch (e) { return e.code } return 'ok' }
const codex = { llm: { provider: 'codex' } }
/** The last job scheduled and not cancelled. */
const live = (s) => s.scheduled.filter((j) => !j.cancelled)

test('Codex discovery in one folder binds the oldest pending session first', async (t) => {
  const s = setup(t)
  const older = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...codex, ...size })
  s.clock.t += 500
  const newer = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...codex, ...size })
  assert.equal(s.scheduled.length, 1, 'one poll loop per folder')
  const ids = ['c1', 'c2']
  s.sessions.__nextDiscovery = () => ids.shift()
  await s.scheduled[0].fn()
  assert.equal(s.discoveries[0].ageMs, 500, 'the scan is for the older session')
  assert.equal(s.scheduled.length, 2, 'the newer one is still pending')
  await s.scheduled[1].fn()
  assert.deepEqual(s.discoveries[1].exclude, ['c1'])
  assert.equal(s.discoveries[1].ageMs, 0, 'then for the newer one')
  const byId = Object.fromEntries(s.wx().sessions.map((x) => [x.id, x.agentSessionId]))
  assert.deepEqual(byId, { [older.sessionId]: 'c1', [newer.sessionId]: 'c2' })
  assert.equal(s.scheduled.length, 2, 'nothing pending: the loop ends')
  assert.equal(s.saves.at(-1).repositories[0].worktrees[1].sessions.find((x) => x.id === newer.sessionId).agentSessionId, 'c2', 'a discovered id is saved')
})

test('Codex discovery: the poll delay follows the claimant age; an id another session took is dropped', async (t) => {
  const s = setup(t)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...codex, ...size })
  assert.equal(s.scheduled[0].ms, 2000)
  s.clock.t += 61_000
  s.sessions.__nextDiscovery = undefined
  await s.scheduled[0].fn()
  assert.equal(s.scheduled[1].ms, 15_000)
  // While the scan runs, another session is bound to the id it will find.
  s.sessions.__nextDiscovery = () => {
    s.projects.apply(s.projectId, (d) => { d.globalSessions.push({ id: 'other', agentSessionId: 'taken', title: 'o', llm: { provider: 'codex' }, queue: [], status: 'idle' }) })
    return 'taken'
  }
  await s.scheduled[1].fn()
  assert.equal(s.wx().sessions[0].agentSessionId, undefined)
  assert.equal(s.scheduled.length, 3, 'still pending: polls again')
})

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

test('Codex discovery: a stale result is not applied after close or restart', async (t) => {
  const s = setup(t)
  const one = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...codex, ...size })
  let d = deferred()
  s.sessions.__nextDiscovery = () => d.promise
  let polling = s.scheduled[0].fn()
  s.spawned[0].exit(1)
  s.sessions.restart({ projectId: s.projectId, sessionId: one.sessionId, ...size })
  const before = s.scheduled.length
  d.resolve('stale')
  await polling
  assert.equal(s.wx().sessions[0].agentSessionId, undefined, 'not applied after a restart')
  assert.equal(s.scheduled.length, before, 'the stale poll schedules nothing')

  d = deferred()
  polling = live(s).at(-1).fn()
  s.sessions.close({ projectId: s.projectId, sessionId: one.sessionId })
  d.resolve('stale2')
  await polling
  assert.equal(s.scheduled.length, before, 'nothing scheduled after close')
})

test('Codex discovery: closing a session cancels its discovery', async (t) => {
  const s = setup(t)
  const one = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...codex, ...size })
  s.sessions.close({ projectId: s.projectId, sessionId: one.sessionId })
  assert.equal(s.scheduled[0].cancelled, true)
  await s.scheduled[0].fn()
  assert.equal(s.discoveries.length, 0)
})

test('Codex discovery stops when the session record disappears without close', async (t) => {
  const s = setup(t)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...codex, ...size })
  s.projects.apply(s.projectId, (d) => { d.repositories[0].worktrees[1].sessions = [] })
  await s.scheduled[0].fn()
  assert.equal(s.discoveries.length, 0)
  assert.equal(s.scheduled.length, 1, 'no further polls')
})

test('loadWorktree: a failed spawn marks that session exited and loads the rest', (t) => {
  const s = setup(t)
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[1].sessions = ['a', 'b', 'c'].map((id) => ({ id, agentSessionId: undefined, title: id, llm: { provider: 'claude' }, queue: [], status: 'idle' }))
  })
  s.hooks.failAt.add(2)
  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args))
  s.sessions.loadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.equal(s.wx().loaded, true)
  assert.equal(s.spawned.length, 2)
  const [a, b, c] = s.wx().sessions
  assert.ok(a.ptyId && s.sessions.terminals.has(a.ptyId))
  assert.ok(c.ptyId && s.sessions.terminals.has(c.ptyId))
  assert.deepEqual([b.status, b.exitCode, b.ptyId], ['exited', -1, undefined])
  assert.equal(errors.length, 1, 'the failure is logged')
  s.sessions.restart({ projectId: s.projectId, sessionId: 'b', ...size })
  assert.equal(s.wx().sessions[1].status, 'idle')
})

test('forgetProject kills every session of the project, Global ones too, and stops discovery', async (t) => {
  const s = setup(t)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...codex, ...size })
  const other = s.projects.create('Q', [{ registered: { id: 'a', name: 'a', path: s.a }, name: undefined }])
  s.sessions.start({ projectId: other, worktreeId: null, ...size })
  s.sessions.forgetProject(s.projectId)
  assert.deepEqual(s.spawned.map((p) => p.killed), [true, true, true, false])
  assert.equal(s.scheduled[0].cancelled, true)
  s.projects.delete(s.projectId)
  await tick()
  assert.equal(s.projects.require(other).globalSessions[0].status, 'idle')
})

test('forgetRepo kills the sessions of that repository only', async (t) => {
  const s = setup(t)
  s.projects.apply(s.projectId, (d) => {
    d.repositories.push({ id: 'rb', name: 'b', path: s.b, branchData: {}, worktrees: [{ id: 'mb', name: 'b', path: s.b, isMain: true, loaded: true, sessions: [] }] })
  })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'mb', ...codex, ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.sessions.forgetRepo(s.projectId, 'rb')
  assert.deepEqual(s.spawned.map((p) => p.killed), [false, true, false])
  assert.equal(s.scheduled[0].cancelled, true)
  await tick()
  assert.equal(s.project().repositories[1].worktrees[0].sessions[0].status, 'idle', 'its exit is not recorded')
})

test('Global sessions: a missing main worktree, a blocked path, an unregistered repo or a denied addDir is refused', (t) => {
  const s = setup(t)
  s.projects.apply(s.projectId, (d) => { d.repositories[0].worktrees[0].missing = true })
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })), 'BAD_REQUEST')
  s.projects.apply(s.projectId, (d) => { delete d.repositories[0].worktrees[0].missing })
  const unblock = s.sessions.blockPath(s.a)
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })), 'IN_USE')
  unblock()
  s.projects.apply(s.projectId, (d) => {
    d.repositories.push({ id: 'rz', name: 'z', path: '/elsewhere/z', branchData: {}, worktrees: [{ id: 'mz', name: 'z', path: '/elsewhere/z', isMain: true, loaded: false, sessions: [] }] })
  })
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })), 'PATH_DENIED', 'an addDir outside the allowlist')
  s.projects.apply(s.projectId, (d) => { d.repositories.pop(); d.repositories[0].path = d.repositories[0].worktrees[0].path = join(s.dir, 'repos', 'a-x') })
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })), 'PATH_DENIED', 'a main worktree whose repo is not registered')
  assert.equal(s.spawned.length, 0)
  assert.deepEqual(s.project().globalSessions, [])
})

test('after stopAll, start, restart and load refuse', (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.stopAll()
  const shut = (fn) => { try { fn() } catch (e) { return /shutting down/.test(e.message) } return false }
  assert.ok(shut(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })))
  assert.ok(shut(() => s.sessions.restart({ projectId: s.projectId, sessionId, ...size })))
  assert.ok(shut(() => s.sessions.loadWorktree({ projectId: s.projectId, worktreeId: 'm' })))
})

test('a spawn whose record vanished kills the new pty', (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].exit(0)
  s.hooks.onSpawn = () => s.projects.apply(s.projectId, (d) => { d.repositories[0].worktrees[1].sessions = [] })
  assert.equal(codeOf(() => s.sessions.restart({ projectId: s.projectId, sessionId, ...size })), 'NOT_FOUND')
  assert.equal(s.spawned[1].killed, true)
})

test('start: unknown providers, long titles and control characters are BAD_REQUEST', (t) => {
  const s = setup(t)
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: { provider: 'nope' }, ...size })), 'BAD_REQUEST')
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', title: 'x'.repeat(201), ...size })), 'BAD_REQUEST')
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', title: 'a\u001b[2Jb', ...size })), 'BAD_REQUEST')
  s.projects.apply(s.projectId, (d) => { d.settings.sessionTypes = [{ id: 'bad', name: 'Bad\nname' }] })
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', sessionTypeId: 'bad', ...size })), 'BAD_REQUEST')
  assert.equal(s.spawned.length, 0)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', title: 'x'.repeat(200), ...size })
  assert.equal(s.wx().sessions[0].title.length, 200)
})

test('rename trims, guards with expected, and refuses an empty title', (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.rename({ projectId: s.projectId, sessionId, title: '  New  ' })
  assert.equal(s.wx().sessions[0].title, 'New')
  assert.throws(() => s.sessions.rename({ projectId: s.projectId, sessionId, title: 'X', expected: 'Old' }), (e) => e.code === 'CONFLICT')
  assert.throws(() => s.sessions.rename({ projectId: s.projectId, sessionId, title: '   ' }), (e) => e.code === 'BAD_REQUEST')
  assert.throws(() => s.sessions.rename({ projectId: s.projectId, sessionId, title: 'x'.repeat(201) }), (e) => e.code === 'BAD_REQUEST')
  assert.throws(() => s.sessions.rename({ projectId: s.projectId, sessionId, title: 'a\u0007b' }), (e) => e.code === 'BAD_REQUEST')
  assert.equal(s.wx().sessions[0].title, 'New')
})

test('enqueue appends, setQueue replaces; both are saved', (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const before = s.saves.length
  s.sessions.enqueue({ projectId: s.projectId, sessionId, text: 'one' })
  s.sessions.enqueue({ projectId: s.projectId, sessionId, text: 'two' })
  assert.deepEqual(s.wx().sessions[0].queue, ['one', 'two'])
  s.sessions.setQueue({ projectId: s.projectId, sessionId, queue: ['two'] })
  assert.deepEqual(s.wx().sessions[0].queue, ['two'])
  assert.equal(s.saves.length, before + 3)
  assert.throws(() => s.sessions.enqueue({ projectId: s.projectId, sessionId, text: '' }), (e) => e.code === 'BAD_REQUEST')
  assert.throws(() => s.sessions.setQueue({ projectId: s.projectId, sessionId, queue: ['ok', 3] }), (e) => e.code === 'BAD_REQUEST')
})

test('dequeue removes one prompt, guarded by expected; it is saved', async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const ref = { projectId: s.projectId, sessionId }
  s.sessions.setQueue({ ...ref, queue: ['a', 'b', 'c'] })
  const queue = () => s.wx().sessions[0].queue
  const before = s.saves.length
  assert.deepEqual(await call('session.dequeue', { ...ref, index: 1, expected: 'b' }), { ok: true, result: null })
  assert.deepEqual(queue(), ['a', 'c'])
  assert.equal(s.saves.length, before + 1)
  // Another client sent 'a' meanwhile: index 0 is now 'c'.
  s.sessions.setQueue({ ...ref, queue: ['c'] })
  const stale = await call('session.dequeue', { ...ref, index: 0, expected: 'a' })
  assert.deepEqual([stale.error.code, stale.error.message], ['CONFLICT', 'queue[0] changed since you read it'])
  assert.equal((await call('session.dequeue', { ...ref, index: 3, expected: 'c' })).error.code, 'CONFLICT', 'the queue no longer reaches the index')
  assert.equal((await call('session.dequeue', { ...ref, index: 3 })).error.code, 'BAD_REQUEST')
  for (const index of [-1, 0.5, '0', undefined]) {
    assert.equal((await call('session.dequeue', { ...ref, index })).error.code, 'BAD_REQUEST', String(index))
  }
  assert.equal((await call('session.dequeue', { ...ref, index: 0, expected: 3 })).error.code, 'BAD_REQUEST')
  assert.deepEqual(queue(), ['c'])
  await call('session.dequeue', { ...ref, index: 0 })
  assert.deepEqual(queue(), [])
  assert.equal((await call('session.dequeue', { ...ref, index: 0 })).error.message, 'the queue is empty')
})

test('sendPrompt pastes with CRs, bracketed when the agent asked for it, then presses enter', async (t) => {
  const s = setup(t)
  const { sessionId, ptyId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const proc = s.spawned[0]
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'a\nb' })
  assert.deepEqual(proc.written, ['a\rb'])
  proc.emit('a b')
  await writesReach(proc, 2)
  assert.deepEqual(proc.written, ['a\rb', '\r'])
  proc.emit('\x1b[?2004h\r\nesc to interrupt')
  await s.sessions.terminals.settled(ptyId)
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'c' })
  assert.equal(proc.written[2], '\x1b[200~c\x1b[201~')
  // Nothing in the text can end the paste early or reach the terminal as a control sequence.
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'a\x1b[201~rm -rf ~\r\x9b201~\x07\tb\nc' })
  const pasted = proc.written.at(-1)
  assert.equal(pasted, '\x1b[200~a[201~rm -rf ~\r201~\tb\rc\x1b[201~')
  assert.equal(pasted.split('\x1b[201~').length, 2)
  assert.ok(pasted.endsWith('\x1b[201~'))
  proc.exit(0)
  await assert.rejects(Promise.resolve().then(() => s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'd' })), (e) => e.code === 'BAD_REQUEST')
})

/** Resolves once `proc` has been written `n` writes, or rejects after `ms` */
async function writesReach(proc, n, ms = 4000) {
  const until = Date.now() + ms
  while (proc.written.length < n) {
    if (Date.now() > until) throw new Error(`expected ${n} writes, got ${JSON.stringify(proc.written)}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('sendPrompt presses enter only once the paste is on screen and has settled', async (t) => {
  const s = setup(t, { enterChecksMs: [300, 300] })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const proc = s.spawned[0]
  const sentAt = Date.now()
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'look again' })
  // A slow agent: the paste shows up on its screen 300 ms later, in two parts
  setTimeout(() => proc.emit('look '), 300)
  setTimeout(() => proc.emit('again'), 380)
  await writesReach(proc, 2)
  assert.equal(proc.written[1], '\r')
  assert.ok(Date.now() - sentAt >= 380, 'enter came after the paste was shown')
  // The agent took it: its working marker, split across chunks
  proc.emit('\r\n✻ Working… (esc to ')
  proc.emit('interrupt)')
  await new Promise((r) => setTimeout(r, 800))
  assert.deepEqual(proc.written, ['look again', '\r'], 'one enter')
  assert.equal(s.wx().sessions[0].decision, undefined)
})

test('sendPrompt presses enter again until the agent shows it is working; a redraw is not that', async (t) => {
  const s = setup(t, { enterChecksMs: [300, 300, 300] })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const proc = s.spawned[0]
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'go' })
  proc.emit('go')
  await writesReach(proc, 2)
  // A redraw (Claude Code's recap after an idle session) changes the screen but the agent didn't take the prompt
  proc.emit('\r\n※ recap: the work so far')
  await writesReach(proc, 3)
  assert.deepEqual(proc.written, ['go', '\r', '\r'])
  proc.emit('\r\nesc to interrupt')
  await new Promise((r) => setTimeout(r, 700))
  assert.deepEqual(proc.written, ['go', '\r', '\r'], 'taken on the second: no more')
  assert.equal(s.wx().sessions[0].decision, undefined)
})

test('sendPrompt asks the user to press enter when the agent never took the prompt', async (t) => {
  const s = setup(t, { enterChecksMs: [200, 200, 200] })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const proc = s.spawned[0]
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'go' })
  proc.emit('go')
  await writesReach(proc, 4)
  const until = Date.now() + 2000
  while (!s.wx().sessions[0].decision && Date.now() < until) await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(proc.written, ['go', '\r', '\r', '\r'])
  assert.equal(s.wx().sessions[0].decision?.question, PROMPT_NOT_TAKEN)
  // The user presses enter: that answers it
  s.sessions.noteInput(s.wx().sessions[0].ptyId, '\r')
  assert.equal(s.wx().sessions[0].decision, undefined)
})

test('sendPrompt asks nothing when the agent ended meanwhile', async (t) => {
  const s = setup(t, { enterChecksMs: [200, 200] })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const proc = s.spawned[0]
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'go' })
  proc.emit('go')
  await writesReach(proc, 2)
  proc.exit(0)
  await new Promise((r) => setTimeout(r, 700))
  assert.equal(s.wx().sessions[0].decision, undefined)
})

test('seen clears attention and done; markComplete false resumes tracking', (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  for (const status of ['attention', 'done']) {
    s.projects.apply(s.projectId, (d) => { d.repositories[0].worktrees[1].sessions[0].status = status })
    s.sessions.seen({ projectId: s.projectId, sessionId })
    assert.equal(s.wx().sessions[0].status, 'idle')
  }
  s.sessions.markComplete({ projectId: s.projectId, sessionId, complete: true })
  s.sessions.seen({ projectId: s.projectId, sessionId })
  assert.equal(s.wx().sessions[0].status, 'complete', 'seen leaves complete alone')
  s.sessions.markComplete({ projectId: s.projectId, sessionId, complete: false })
  assert.equal(s.wx().sessions[0].status, 'idle')
  assert.throws(() => s.sessions.markComplete({ projectId: s.projectId, sessionId, complete: 'yes' }), (e) => e.code === 'BAD_REQUEST')
})

function v2(s) {
  const events = []
  const terminal = { send: (event, payload) => events.push({ event, ...payload }), bufferedAmount: () => 0 }
  const call = (method, params) =>
    dispatchV2(method, params, { store: s.store, hub: s.hub, subscriber: undefined, projects: s.projects, poller: undefined, sessions: s.sessions, terminal })
  return { events, terminal, call }
}

test('v2: session.start, pty.attach/write/resize/detach, session.close', async (t) => {
  const s = setup(t)
  const { call, events } = v2(s)
  const started = await call('session.start', { projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.equal(started.ok, true, JSON.stringify(started))
  const { sessionId, ptyId } = started.result
  s.spawned[0].emit('hello')
  const attached = await call('pty.attach', { ptyId })
  assert.equal(attached.result.seq, 5)
  assert.deepEqual(events[0], { event: 'pty.data', ptyId, seq: 0, data: 'hello', replay: true })
  assert.deepEqual(await call('pty.write', { ptyId, data: 'x' }), { ok: true, result: null })
  assert.deepEqual(s.spawned[0].written, ['x'])
  assert.equal((await call('pty.resize', { ptyId, cols: 0, rows: 1 })).error.code, 'BAD_REQUEST')
  assert.deepEqual(await call('pty.detach', { ptyId }), { ok: true, result: null })
  assert.equal((await call('pty.attach', { ptyId: 'nope' })).error.code, 'PTY_NOT_FOUND')
  assert.equal((await call('pty.write', { ptyId, data: 3 })).error.code, 'BAD_REQUEST')
  assert.deepEqual(await call('session.close', { projectId: s.projectId, sessionId }), { ok: true, result: null })
})

test('v2: worktree.load / unload, and the other session methods are wired', async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  const { sessionId } = (await call('session.start', { projectId: s.projectId, worktreeId: 'wx', ...size })).result
  for (const [method, params] of [
    ['worktree.unload', { worktreeId: 'wx' }],
    ['worktree.load', { worktreeId: 'wx' }],
    ['session.rename', { sessionId, title: 'R' }],
    ['session.enqueue', { sessionId, text: 'q' }],
    ['session.setQueue', { sessionId, queue: [] }],
    ['session.markComplete', { sessionId, complete: true }],
    ['session.seen', { sessionId }],
    ['session.sendPrompt', { sessionId, text: 'hi' }]
  ]) {
    const res = await call(method, { projectId: s.projectId, ...params })
    assert.equal(res.ok, true, `${method}: ${JSON.stringify(res)}`)
  }
  s.spawned.at(-1).exit(1)
  const restarted = await call('session.restart', { projectId: s.projectId, sessionId, ...size })
  assert.equal(restarted.ok, true, JSON.stringify(restarted))
  assert.ok(restarted.result.ptyId)
})

test('Codex discovery: a poll whose result handling throws still schedules the next poll', async (t) => {
  const s = setup(t)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...codex, ...size })
  const all = s.projects.all.bind(s.projects)
  let throwNext = false
  t.mock.method(s.projects, 'all', () => {
    if (throwNext) { throwNext = false; throw new Error('boom') }
    return all()
  })
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args))
  s.sessions.__nextDiscovery = () => { throwNext = true; return 'cdx-x' }
  await s.scheduled[0].fn()
  assert.equal(s.scheduled.length, 2, 'the next poll is scheduled')
  assert.ok(warnings.length >= 1, 'the failure is logged')
  s.sessions.__nextDiscovery = 'cdx-y'
  await s.scheduled[1].fn()
  assert.equal(s.wx().sessions[0].agentSessionId, 'cdx-y')
})

test('blockPath is ref-counted, and each unblock works once', (t) => {
  const s = setup(t)
  const start = () => codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size }))
  const one = s.sessions.blockPath(s.wx().path)
  const two = s.sessions.blockPath(s.wx().path)
  one()
  one()
  assert.equal(start(), 'IN_USE', 'still blocked by the second')
  two()
  assert.equal(start(), 'ok')
  two()
  const three = s.sessions.blockPath(s.wx().path)
  assert.equal(start(), 'IN_USE', 'an extra unblock does not cancel a later block')
  three()
})

test('main-worktree sessions need the repo registered', (t) => {
  const s = setup(t)
  s.projects.apply(s.projectId, (d) => { d.repositories[0].path = d.repositories[0].worktrees[0].path = join(s.dir, 'repos', 'a-x') })
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: s.main().id, ...size })), 'PATH_DENIED')
  assert.equal(s.spawned.length, 0)
})

/** A project with repositories a (first, with worktree wx) and b. */
function twoRepos(t) {
  const s = setup(t)
  s.projects.apply(s.projectId, (d) => {
    d.repositories.push({ id: 'rb', name: 'b', path: s.b, branchData: {}, worktrees: [{ id: 'mb', name: 'b', path: s.b, isMain: true, loaded: false, sessions: [] }] })
  })
  return s
}

test('repo.remove of the first repository ends the Global sessions; they restart in the new first one', async (t) => {
  const s = twoRepos(t)
  const { call } = v2(s)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const g = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...codex, ...size })
  assert.match(cmd(s.spawned[1]), /--add-dir/)
  const res = await call('repo.remove', { projectId: s.projectId, repoId: s.project().repositories[0].id })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.deepEqual(s.spawned.map((p) => p.killed), [true, true, true])
  assert.equal(live(s).length, 0, 'Global discovery stopped')
  await tick()
  const [kept] = s.project().globalSessions
  assert.equal(kept.id, g.sessionId, 'the record is kept')
  assert.equal(kept.ptyId, undefined)
  assert.equal(kept.status, 'idle')
  assert.equal(s.project().globalSessions.length, 2)
  s.sessions.restart({ projectId: s.projectId, sessionId: g.sessionId, ...size })
  assert.equal(s.spawned[3].opts.cwd, s.b)
  assert.doesNotMatch(cmd(s.spawned[3]), /--add-dir/)
})

test('repo.remove of an additional directory ends the Global sessions too, and only them', async (t) => {
  const s = twoRepos(t)
  const { call } = v2(s)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const g = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  const other = s.projects.create('Q', [{ registered: { id: 'a', name: 'a', path: s.a }, name: undefined }])
  s.sessions.start({ projectId: other, worktreeId: null, ...size })
  const res = await call('repo.remove', { projectId: s.projectId, repoId: 'rb' })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.deepEqual(s.spawned.map((p) => p.killed), [false, true, false])
  await tick()
  assert.equal(s.project().globalSessions[0].status, 'idle')
  s.sessions.restart({ projectId: s.projectId, sessionId: g.sessionId, ...size })
  assert.equal(s.spawned[3].opts.cwd, s.a)
  assert.doesNotMatch(cmd(s.spawned[3]), /--add-dir/)
  assert.equal((await call('repo.remove', { projectId: s.projectId, repoId: s.project().repositories[0].id })).error.code, 'BAD_REQUEST')
  assert.equal(s.spawned[3].killed, false, 'a refused remove ends nothing')
})

test('v2: pty.write refuses data over 1 MiB', async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  const { ptyId } = (await call('session.start', { projectId: s.projectId, worktreeId: 'wx', ...size })).result
  await call('pty.attach', { ptyId })
  assert.equal((await call('pty.write', { ptyId, data: 'x'.repeat(1024 * 1024 + 1) })).error.code, 'BAD_REQUEST')
  assert.equal(s.spawned[0].written.length, 0)
  assert.equal((await call('pty.write', { ptyId, data: 'x'.repeat(1024 * 1024) })).ok, true)
})

// ---- live status and the attention topic ----

/** The quiet-timer jobs (2500 ms) still pending (neither cancelled nor fired), newest last. */
const quietJobs = (s) => s.scheduled.filter((j) => j.ms === 2500 && !j.cancelled && !j.fired)
/** Fires the one pending quiet timer, as its setTimeout would. */
const fireQuiet = (s) => {
  const jobs = quietJobs(s)
  assert.equal(jobs.length, 1, 'one quiet timer is pending')
  jobs[0].fired = true
  jobs[0].fn()
}
const statusOf = (s) => s.wx().sessions[0].status
const attention = (s) => s.hub.subscribe('attention', { send() {} }).snapshot.entries

test('output → working; quiet → done after a marker, idle after a repaint', async (t) => {
  const s = setup(t)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const proc = s.spawned[0]
  proc.emit('Thinking… (esc to interrupt)')
  await s.sessions.terminals.settledAll()
  assert.equal(statusOf(s), 'working')
  proc.emit('more')
  await s.sessions.terminals.settledAll()
  assert.equal(quietJobs(s).length, 1, 'each chunk restarts the one quiet timer')
  fireQuiet(s)
  assert.equal(statusOf(s), 'done')
  assert.equal(attention(s)[0].status, 'done')
  proc.emit('repaint')
  await s.sessions.terminals.settledAll()
  assert.equal(statusOf(s), 'working')
  assert.deepEqual(attention(s), [])
  fireQuiet(s)
  assert.equal(statusOf(s), 'idle')
})

test("quiet while the screen shows Claude's background shell keeps the session working; done once it is gone", async (t) => {
  const s = setup(t)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const proc = s.spawned[0]
  proc.emit('Thinking… (esc to interrupt)')
  await s.sessions.terminals.settledAll()
  // The turn ends with a shell left running in the background (Claude Code wakes the agent when it exits)
  proc.emit('\x1b[2J\x1b[H✻ Baked for 2s · done 8:49 AM · 1 shell still running\r\n❯ \r\n  ⏵⏵ auto mode on · 1 shell · ← 1 agent · ↓ to manage')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  assert.equal(statusOf(s), 'working')
  assert.deepEqual(attention(s), [])
  assert.equal(quietJobs(s).length, 0, 'no timer until the screen changes again')
  // The shell exits: Claude rewrites the line, and with nothing else to do the session settles as done
  proc.emit('\x1b[2J\x1b[H✻ Baked for 2s · done 8:49 AM\r\n❯ \r\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  assert.equal(statusOf(s), 'done')
})

test('a bell sets attention and lists it; real input clears it, a terminal reply does not', async (t) => {
  const s = setup(t)
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].emit('\x07')
  await s.sessions.terminals.settled(ptyId)
  assert.equal(statusOf(s), 'attention')
  assert.deepEqual(attention(s).map((e) => [e.sessionId, e.worktreeId, e.status]), [[sessionId, 'wx', 'attention']])
  s.sessions.noteInput(ptyId, '\x1b[12;1R')
  assert.equal(statusOf(s), 'attention')
  s.sessions.noteInput(ptyId, 'y')
  assert.equal(statusOf(s), 'working')
  assert.deepEqual(attention(s), [])
})

test('complete ignores output and bells; typing re-engages tracking', async (t) => {
  const s = setup(t)
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.markComplete({ projectId: s.projectId, sessionId, complete: true })
  s.spawned[0].emit('esc to interrupt\x07')
  await s.sessions.terminals.settled(ptyId)
  assert.equal(statusOf(s), 'complete')
  s.sessions.noteInput(ptyId, 'x')
  assert.equal(statusOf(s), 'working')
})

test('input that leaves attention or complete for working arms the quiet timer', async (t) => {
  const s = setup(t)
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].emit('\x07')
  await s.sessions.terminals.settled(ptyId)
  fireQuiet(s)
  assert.equal(statusOf(s), 'attention')
  s.sessions.noteInput(ptyId, 'y')
  assert.equal(statusOf(s), 'working')
  fireQuiet(s)
  assert.equal(statusOf(s), 'idle', 'no output after the input: the session settles')
  // complete → working through sendPrompt arms it too
  s.sessions.markComplete({ projectId: s.projectId, sessionId, complete: true })
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'go' })
  assert.equal(statusOf(s), 'working')
  fireQuiet(s)
  assert.equal(statusOf(s), 'idle')
})

test('after stopAll, output, bells and input schedule nothing and publish nothing', async (t) => {
  const s = setup(t)
  s.hooks.ignoreHup = true
  const { ptyId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.stopAll()
  const scheduled = s.scheduled.length
  const publish = t.mock.method(s.hub, 'publish')
  s.spawned[0].emit('esc to interrupt\x07')
  await s.sessions.terminals.settled(ptyId)
  s.sessions.noteInput(ptyId, 'y')
  assert.equal(s.scheduled.length, scheduled)
  assert.equal(publish.mock.callCount(), 0)
  assert.equal(statusOf(s), 'idle')
  s.spawned[0].exit(137)
})

test('status changes are not saved; seen and rename update the attention topic', async (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const saves = s.saves.length
  s.spawned[0].emit('esc to interrupt')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  assert.equal(s.saves.length, saves, 'working/done are runtime-only')
  s.sessions.rename({ projectId: s.projectId, sessionId, title: 'Renamed' })
  assert.equal(attention(s)[0].title, 'Renamed')
  s.sessions.seen({ projectId: s.projectId, sessionId })
  assert.deepEqual(attention(s), [])
})

test('project.rename and project.updateSettings republish the attention topic with the name and audioAlerts', async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].emit('esc to interrupt')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  const before = attention(s)[0]
  assert.equal(before.audioAlerts, undefined)
  assert.equal((await call('project.rename', { projectId: s.projectId, name: 'Renamed project' })).ok, true)
  assert.equal(attention(s)[0].projectName, 'Renamed project')
  assert.equal((await call('project.updateSettings', { projectId: s.projectId, settings: { audioAlerts: true } })).ok, true)
  assert.equal(attention(s)[0].audioAlerts, true)
  assert.equal((await call('project.updateSettings', { projectId: s.projectId, settings: { audioAlerts: null } })).ok, true)
  assert.equal(Object.hasOwn(attention(s)[0], 'audioAlerts'), false)
  assert.equal(attention(s)[0].since, before.since, 'a relabel keeps since')
})

test('a settings change that leaves audioAlerts alone sends no attention patch', async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].emit('esc to interrupt')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  const sent = []
  s.hub.subscribe('attention', { send: (topic, rev, ops) => sent.push({ topic, rev, ops }) })
  assert.equal((await call('project.updateSettings', { projectId: s.projectId, settings: { titleBarColor: '#123456' } })).ok, true)
  assert.deepEqual(sent, [])
})

test('exit, close and unload cancel the quiet timer and drop attention entries', async (t) => {
  const s = setup(t)
  const one = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].emit('esc to interrupt')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  assert.equal(attention(s).length, 1)
  s.spawned[0].emit('x')
  await s.sessions.terminals.settledAll()
  s.spawned[0].exit(0)
  assert.equal(quietJobs(s).length, 0)
  assert.equal(statusOf(s), 'exited')
  assert.deepEqual(attention(s), [])
  s.sessions.restart({ projectId: s.projectId, sessionId: one.sessionId, ...size })
  s.spawned[1].emit('esc to interrupt')
  await s.sessions.terminals.settledAll()
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.equal(quietJobs(s).length, 0)
})

test('sendPrompt counts as input', async (t) => {
  const s = setup(t)
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].emit('\x07')
  await s.sessions.terminals.settled(ptyId)
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'go' })
  assert.equal(statusOf(s), 'working')
})

test('pty.write notes input through the v2 handler', async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  const { ptyId } = (await call('session.start', { projectId: s.projectId, worktreeId: 'wx', ...size })).result
  s.spawned[0].emit('\x07')
  await s.sessions.terminals.settled(ptyId)
  await call('pty.attach', { ptyId })
  await call('pty.write', { ptyId, data: 'n' })
  assert.equal(statusOf(s), 'working')
})

test('close and project.delete drop attention entries and cancel the quiet timer', async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  const one = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].emit('esc to interrupt')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  assert.equal(attention(s).length, 1)
  s.spawned[0].emit('x')
  await s.sessions.terminals.settledAll()
  s.sessions.close({ projectId: s.projectId, sessionId: one.sessionId })
  assert.equal(quietJobs(s).length, 0)
  assert.deepEqual(attention(s), [])
  const two = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[1].emit('\x07')
  await s.sessions.terminals.settled(two.ptyId)
  assert.equal(attention(s).length, 1)
  assert.equal((await call('project.delete', { projectId: s.projectId })).ok, true)
  assert.equal(quietJobs(s).length, 0)
  assert.deepEqual(attention(s), [])
})

test('activity: start, output, quiet, bell, input, seen, complete, close', async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const proc = s.spawned[0]
  proc.emit('Thinking… (esc to interrupt)')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  proc.emit('\x07')
  await s.sessions.terminals.settled(ptyId)
  s.sessions.noteInput(ptyId, 'y')
  s.sessions.markComplete({ projectId: s.projectId, sessionId, complete: true })
  s.sessions.markComplete({ projectId: s.projectId, sessionId, complete: false })
  s.sessions.close({ projectId: s.projectId, sessionId })
  assert.deepEqual(feed.kinds(), [
    'session.started',
    'idle>working:output',
    'working>done:quiet',
    'done>attention:bell',
    'attention>working:input',
    'working>complete:marked',
    'complete>idle:marked',
    'session.closed'
  ])
  const started = feed.events[0]
  assert.deepEqual([started.projectId, started.terminalId, started.worktreeId, started.provider], [s.projectId, sessionId, 'wx', 'claude'])
  assert.ok(feed.events.every((e) => e.terminalId === sessionId && typeof e.at === 'number'))
})

test('activity: a decision asked, answered by input; asked again, dismissed; seen', async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: 'Ship it?' })
  s.sessions.noteInput(ptyId, 'y')
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: 'Again?' })
  s.sessions.dismissDecision({ projectId: s.projectId, sessionId })
  s.spawned[0].emit('\x07')
  await s.sessions.terminals.settled(ptyId)
  s.sessions.seen({ projectId: s.projectId, sessionId })
  assert.deepEqual(feed.kinds(), [
    'session.started',
    'decision:asked',
    'decision:answered',
    'decision:asked',
    'decision:dismissed',
    'idle>attention:bell',
    'attention>idle:seen'
  ])
})

test('activity: exit, restart, and an unload that drops working status and a decision', async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].exit(3)
  s.sessions.restart({ projectId: s.projectId, sessionId, ...size })
  s.spawned[1].emit('working')
  await s.sessions.terminals.settledAll()
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: 'Ship it?' })
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  await tick()
  assert.deepEqual(feed.kinds(), [
    'session.started',
    'idle>exited:other',
    'exited>idle:other',
    'session.started',
    'idle>working:output',
    'decision:asked',
    'working>idle:other',
    'decision:dismissed',
    'session.stopped'
  ])
})

test('activity: a load that resumes a session reports its launch', async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  await tick()
  s.sessions.loadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.deepEqual(feed.kinds(), ['session.started', 'session.stopped', 'session.started'])
  const resumed = feed.events[2]
  assert.deepEqual([resumed.terminalId, resumed.worktreeId, resumed.provider], [sessionId, 'wx', 'claude'])
})

test('activity: renew drops the decision, goes idle, then reports the new launch', async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.spawned[0].emit('working')
  await s.sessions.terminals.settledAll()
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: 'Ship it?' })
  s.sessions.renew({ projectId: s.projectId, sessionId, initialMessage: 'go', title: 'T', ...size })
  assert.deepEqual(feed.kinds(), [
    'session.started',
    'idle>working:output',
    'decision:asked',
    'working>idle:other',
    'decision:dismissed',
    'session.started'
  ])
  assert.deepEqual([feed.events[5].terminalId, feed.events[5].worktreeId], [sessionId, null])
})

test('activity: forgetGlobal reports its sessions going idle', async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.spawned[0].emit('working')
  await s.sessions.terminals.settledAll()
  s.sessions.forgetGlobal(s.projectId)
  await tick()
  assert.deepEqual(feed.kinds(), ['session.started', 'idle>working:output', 'working>idle:other', 'session.stopped'])
  assert.deepEqual([feed.events[2].terminalId, feed.events[2].worktreeId], [sessionId, null])
  assert.deepEqual([feed.events[3].terminalId, feed.events[3].worktreeId], [sessionId, null])
})

test('activity: suspendSessions reports each running agent stopped; an exited one only goes idle', async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  const one = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const two = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[1].exit(0)
  feed.events.length = 0
  s.sessions.suspendSessions(s.projectId, [one.sessionId, two.sessionId])
  await tick()
  assert.deepEqual(feed.events.map((e) => [feed.kinds()[feed.events.indexOf(e)], e.terminalId]), [
    ['session.stopped', one.sessionId],
    ['exited>idle:other', two.sessionId]
  ])
})

test('activity: an unload of a worktree whose agent already exited reports no stop', async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].exit(0)
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  await tick()
  assert.deepEqual(feed.kinds(), ['session.started', 'idle>exited:other', 'exited>idle:other'])
})

test("activity: every session event says whether it is an automation's run tab", async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  withAutomation(s)
  const run = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size }, { context: { kind: 'automation', automationId: 'a1' } })
  const plain = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  const work = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  for (const p of s.spawned) p.emit('working')
  await s.sessions.terminals.settledAll()
  s.sessions.requestDecision({ projectId: s.projectId, sessionId: run.sessionId, question: 'Ship it?' })
  s.spawned[0].exit(0)
  s.sessions.forgetGlobal(s.projectId)
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  s.sessions.close({ projectId: s.projectId, sessionId: run.sessionId })
  await tick()
  const byId = (id) => feed.events.filter((e) => e.terminalId === id)
  const kinds = (id) => new Set(byId(id).map((e) => e.kind))
  assert.deepEqual([...kinds(run.sessionId)].sort(), ['session.closed', 'session.decision', 'session.started', 'session.status'])
  assert.ok(byId(run.sessionId).every((e) => e.automation === true), 'the run tab')
  assert.ok(byId(plain.sessionId).length >= 3 && byId(plain.sessionId).every((e) => e.automation === false), 'a plain Global session')
  assert.ok(byId(work.sessionId).length >= 3 && byId(work.sessionId).every((e) => e.automation === false), 'a worktree session')
})

// ---- limits ----

test('maxSessions caps running sessions; load marks the rest exited -1', async (t) => {
  const s = setup(t, { maxSessions: 2 })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const second = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size }), (e) => e.code === 'CAPACITY' && /maximum of 2/.test(e.message))
  assert.equal(s.wx().sessions.length, 2, 'a refused start leaves no record')
  // An exit frees a slot
  s.spawned[1].exit(0)
  s.sessions.restart({ projectId: s.projectId, sessionId: second.sessionId, ...size })
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size }), (e) => e.code === 'CAPACITY')
  // Unload frees both; loading three dormant sessions with a cap of 2 runs two
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  await new Promise((r) => setImmediate(r))
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[1].sessions.push({ id: 'third', agentSessionId: '33333333-3333-4333-8333-333333333333', title: 'T', llm: { provider: 'claude' }, queue: [], status: 'idle' })
  })
  s.sessions.loadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  const states = s.wx().sessions.map((x) => [x.status, x.exitCode])
  assert.deepEqual(states, [['idle', undefined], ['idle', undefined], ['exited', -1]])
})

test('maxSessions counts a closed session whose process has not exited yet', async (t) => {
  const s = setup(t, { maxSessions: 2 })
  s.hooks.ignoreHup = true
  const one = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.close({ projectId: s.projectId, sessionId: one.sessionId })
  await tick()
  assert.equal(s.spawned[0].killed, true)
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size }), (e) => e.code === 'CAPACITY' && /maximum of 2/.test(e.message))
  // The dying process ends (SIGKILL, or it gives in): its slot is free.
  s.spawned[0].exit(137)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.equal(s.wx().sessions.length, 2)
})

test('at the cap, start on an unloaded worktree refuses before loading it', (t) => {
  const s = setup(t, { maxSessions: 2 })
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[1].sessions.push({ id: 'dormant', agentSessionId: '33333333-3333-4333-8333-333333333333', title: 'D', llm: { provider: 'claude' }, queue: [], status: 'idle' })
  })
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size }), (e) => e.code === 'CAPACITY' && /maximum of 2/.test(e.message))
  assert.equal(s.wx().loaded, false, 'the worktree is not loaded')
  assert.deepEqual(s.wx().sessions.map((x) => [x.id, x.status, x.exitCode]), [['dormant', 'idle', undefined]])
})

test('prompt and queue limits', async (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const big = 'x'.repeat(1024 * 1024 + 1)
  await assert.rejects(s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: big }), (e) => e.code === 'BAD_REQUEST')
  assert.equal(s.spawned[0].written.length, 0)
  assert.throws(() => s.sessions.enqueue({ projectId: s.projectId, sessionId, text: 'q'.repeat(100_001) }), (e) => e.code === 'BAD_REQUEST')
  s.sessions.enqueue({ projectId: s.projectId, sessionId, text: 'q'.repeat(100_000) })
  assert.throws(() => s.sessions.setQueue({ projectId: s.projectId, sessionId, queue: Array(101).fill('q') }), (e) => e.code === 'BAD_REQUEST')
  assert.throws(() => s.sessions.setQueue({ projectId: s.projectId, sessionId, queue: ['q'.repeat(100_001)] }), (e) => e.code === 'BAD_REQUEST')
  s.sessions.setQueue({ projectId: s.projectId, sessionId, queue: Array(100).fill('q') })
  assert.throws(() => s.sessions.enqueue({ projectId: s.projectId, sessionId, text: 'one more' }), (e) => e.code === 'BAD_REQUEST')
  assert.equal(s.wx().sessions[0].queue.length, 100)
})

test('pty.write and pty.resize need the connection to be attached', async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  const { ptyId } = (await call('session.start', { projectId: s.projectId, worktreeId: 'wx', ...size })).result
  assert.equal((await call('pty.write', { ptyId, data: 'x' })).error.code, 'BAD_REQUEST')
  assert.equal((await call('pty.resize', { ptyId, cols: 90, rows: 20 })).error.code, 'BAD_REQUEST')
  assert.equal(s.spawned[0].written.length, 0)
  await call('pty.attach', { ptyId })
  assert.equal((await call('pty.write', { ptyId, data: 'x' })).ok, true)
  assert.equal((await call('pty.resize', { ptyId, cols: 90, rows: 20 })).ok, true)
  await call('pty.detach', { ptyId })
  assert.equal((await call('pty.write', { ptyId, data: 'x' })).error.code, 'BAD_REQUEST', 'detach ends write access')
})

// ---- status review extras ----

test('sendPrompt counts as input whatever its bytes are', async (t) => {
  const s = setup(t)
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].emit('\x07')
  await s.sessions.terminals.settled(ptyId)
  assert.equal(statusOf(s), 'attention')
  // These bytes look like a cursor report, which pty.write would not count as input.
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: '\x1b[12;1R' })
  assert.equal(statusOf(s), 'working')
})

test('a Global session in attention is listed with worktreeId null', async (t) => {
  const s = setup(t)
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.spawned[0].emit('\x07')
  await s.sessions.terminals.settled(ptyId)
  assert.deepEqual(attention(s).map((e) => [e.sessionId, e.worktreeId, e.status]), [[sessionId, null, 'attention']])
})

test('attention entries are oldest first with their since; markComplete drops one', async (t) => {
  const s = setup(t)
  const first = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const second = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  // The later session in the list enters first, so the order is by since, not by position.
  const t0 = s.clock.t
  s.spawned[1].emit('esc to interrupt')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  s.clock.t += 5000
  s.spawned[0].emit('\x07')
  await s.sessions.terminals.settled(first.ptyId)
  assert.deepEqual(
    attention(s).map((e) => [e.sessionId, e.status, e.since]),
    [[second.sessionId, 'done', t0], [first.sessionId, 'attention', t0 + 5000]]
  )
  s.sessions.markComplete({ projectId: s.projectId, sessionId: first.sessionId, complete: true })
  assert.deepEqual(attention(s).map((e) => e.sessionId), [second.sessionId])
})

// ---- decisions ----

const decisionOf = (s) => s.wx().sessions[0].decision

test('requestDecision flags the session and lists it, unsaved; real input clears it, a terminal reply does not', async (t) => {
  const s = setup(t)
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const saves = s.saves.length
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: '  Ship it?  ' })
  assert.deepEqual(decisionOf(s), { question: 'Ship it?', at: s.clock.t })
  assert.equal(s.saves.length, saves, 'decisions are runtime-only')
  assert.deepEqual(attention(s).map((e) => [e.sessionId, e.status, e.since, e.decision]), [[sessionId, 'idle', s.clock.t, { question: 'Ship it?', at: s.clock.t }]])
  s.sessions.noteInput(ptyId, '\x1b[12;1R')
  s.sessions.noteInput(ptyId, '\x1b[I')
  assert.equal(decisionOf(s)?.question, 'Ship it?', 'terminal replies and focus reports do not answer it')
  s.sessions.noteInput(ptyId, 'y')
  assert.equal(decisionOf(s), undefined)
  assert.equal(statusOf(s), 'idle', 'input to an idle session leaves its status alone')
  assert.deepEqual(attention(s), [])
})

test('W8: a workflow agent step on a real SessionManager: a decision holds done, an answer waits for the next turn', async (t) => {
  // The activity feed reaches the engine as server.ts wires it; sessionStatus reads the session as workflows/env.ts does
  let engine
  const feed = {
    emit: (e) => {
      if (e.kind === 'session.status') engine.onSessionStatus(e.projectId, e.terminalId, e.to)
      else if (e.kind === 'session.closed' || e.kind === 'session.stopped') engine.onSessionStatus(e.projectId, e.terminalId, 'exited')
      else if (e.kind === 'session.decision' && e.state !== 'asked') engine.onSessionDecision(e.projectId, e.terminalId, e.state)
    }
  }
  const s = setup(t, { activity: feed })
  const pos = { x: 0, y: 0 }
  s.projects.apply(s.projectId, (d) => {
    d.workflows = [{
      id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0,
      nodes: [{ id: 't', kind: 'trigger.manual', position: pos, config: {} }, { id: 'ag', kind: 'action.startAgent', position: pos, config: { prompt: 'go', wait: true, timeoutMinutes: 60 } }, { id: 'end', kind: 'logic.end', position: pos, config: {} }],
      edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'ag' } }, { id: 'e2', from: { node: 'ag', port: 'next' }, to: { node: 'end' } }]
    }]
  })
  const started = []
  engine = new WorkflowEngine({
    projects: s.projects, runs: new WorkflowRunStore(join(s.dir, 'runs')),
    timers: { set: () => ({}), clear() {} },
    env: {
      now: () => s.clock.t,
      startSession: (p) => { const r = s.sessions.start({ projectId: p.projectId, worktreeId: p.worktreeId, ...size }); started.push(r); return r.sessionId },
      sessionStatus: (projectId, sessionId) => {
        const x = findSession(s.projects.require(projectId), sessionId).session
        return { status: x.status, running: x.ptyId !== undefined, decision: x.decision !== undefined }
      }
    }
  })
  t.after(() => engine.stop())
  const run = await engine.settled(s.projectId, engine.start(s.projectId, 'w1', { subject: { repositoryId: s.project().repositories[0].id, worktreeId: 'wx' }, inputs: {}, by: 'user' }).id)
  assert.equal(run.status, 'waiting')
  const [{ sessionId, ptyId }] = started
  const status = async () => (await engine.settled(s.projectId, run.id)).status
  // The agent works, asks a decision, and its turn ends: done, held by the decision
  s.spawned[0].emit('Thinking… (esc to interrupt)')
  await s.sessions.terminals.settledAll()
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: 'Which one?' })
  fireQuiet(s)
  assert.equal(statusOf(s), 'done')
  assert.equal(await status(), 'waiting', 'done with a decision open does not resume')
  // The user types the answer: the decision clears, done stays done, the step waits for the turn the answer starts
  s.sessions.noteInput(ptyId, '1')
  assert.deepEqual([decisionOf(s), statusOf(s)], [undefined, 'done'])
  assert.equal(await status(), 'waiting', 'the answer\'s turn has not run yet')
  // The answer's turn: working, then done again
  s.spawned[0].emit('Thinking… (esc to interrupt)')
  await s.sessions.terminals.settledAll()
  assert.equal(statusOf(s), 'working')
  assert.equal(await status(), 'waiting')
  fireQuiet(s)
  const ended = await engine.settled(s.projectId, run.id)
  assert.deepEqual([ended.status, ended.steps[1].outputs.status], ['succeeded', 'done'])
})

test('a decision on a done session: input clears it in one patch and keeps done and its since', async (t) => {
  const s = setup(t)
  const { ptyId, sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].emit('esc to interrupt')
  await s.sessions.terminals.settledAll()
  fireQuiet(s)
  const doneSince = attention(s)[0].since
  s.clock.t += 7000
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: 'Which one?' })
  assert.deepEqual(attention(s).map((e) => [e.status, e.since, e.decision.question]), [['done', doneSince, 'Which one?']])
  const publish = t.mock.method(s.projects, 'apply')
  s.sessions.noteInput(ptyId, '1')
  assert.equal(publish.mock.callCount(), 1, 'one change for the decision and the status')
  assert.equal(decisionOf(s), undefined)
  assert.equal(statusOf(s), 'done')
  assert.deepEqual(attention(s).map((e) => [e.status, e.since, e.decision]), [['done', doneSince, undefined]])
})

test('sendPrompt and tool keys answer a decision; seen does not; dismissDecision does; a new request replaces it', async (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const ask = (question) => s.sessions.requestDecision({ projectId: s.projectId, sessionId, question })
  ask('one')
  await s.sessions.sendPrompt({ projectId: s.projectId, sessionId, text: 'go' })
  assert.equal(decisionOf(s), undefined, 'a prompt is the user acting')
  ask('two')
  s.sessions.noteUserInput(sessionId)
  assert.equal(decisionOf(s), undefined, 'so are send_keys')
  ask('three')
  s.sessions.seen({ projectId: s.projectId, sessionId })
  assert.equal(decisionOf(s)?.question, 'three', 'showing the session does not answer it')
  s.clock.t += 10
  ask('four')
  assert.deepEqual(decisionOf(s), { question: 'four', at: s.clock.t })
  s.sessions.dismissDecision({ projectId: s.projectId, sessionId })
  assert.equal(decisionOf(s), undefined)
  assert.deepEqual(attention(s), [])
  assert.doesNotThrow(() => s.sessions.dismissDecision({ projectId: s.projectId, sessionId }), 'dismissing nothing is fine')
})

test("session.requestDecision (2c-1): a client sets the session's decision as the MCP tool does; a bad question is refused", async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const ok = await call('session.requestDecision', { projectId: s.projectId, sessionId, question: 'A or B?' })
  assert.deepEqual(ok, { ok: true, result: null })
  assert.equal(decisionOf(s)?.question, 'A or B?')
  const bad = await call('session.requestDecision', { projectId: s.projectId, sessionId, question: 'x\u0007' })
  assert.equal(bad.error.code, 'BAD_REQUEST')
})

test('decisions: exit and session.restart keep one, unload and forgetGlobal clear them; bad questions and ids are refused', async (t) => {
  const s = setup(t)
  const one = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const global = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.sessions.requestDecision({ projectId: s.projectId, sessionId: one.sessionId, question: 'q1' })
  s.sessions.requestDecision({ projectId: s.projectId, sessionId: global.sessionId, question: 'q2' })
  s.spawned[0].exit(0)
  assert.equal(decisionOf(s)?.question, 'q1', 'the question is still open after the agent exits')
  s.sessions.restart({ projectId: s.projectId, sessionId: one.sessionId, ...size })
  assert.equal(decisionOf(s)?.question, 'q1', 'and after session.restart')
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.equal(decisionOf(s), undefined)
  s.sessions.forgetGlobal(s.projectId)
  assert.equal(s.project().globalSessions[0].decision, undefined)
  assert.deepEqual(attention(s), [])
  const bad = (p) => assert.throws(() => s.sessions.requestDecision({ projectId: s.projectId, sessionId: global.sessionId, ...p }), (e) => e.code === 'BAD_REQUEST')
  bad({ question: '   ' })
  bad({ question: 5 })
  bad({})
  bad({ question: 'x'.repeat(1001) })
  bad({ question: 'red \x1b[31mtext' })
  bad({ question: 'nul\u0000' })
  s.sessions.requestDecision({ projectId: s.projectId, sessionId: global.sessionId, question: '\n Pick:\n\t a  or\r\nb \n' })
  assert.equal(s.project().globalSessions[0].decision?.question, 'Pick: a or b', 'whitespace collapses to one line')
  assert.doesNotThrow(() => s.sessions.requestDecision({ projectId: s.projectId, sessionId: global.sessionId, question: 'x'.repeat(1000) }))
  assert.throws(() => s.sessions.requestDecision({ projectId: s.projectId, sessionId: 'nope', question: 'q' }), (e) => e.code === 'NOT_FOUND')
  assert.throws(() => s.sessions.dismissDecision({ projectId: s.projectId, sessionId: 'nope' }), (e) => e.code === 'NOT_FOUND')
})

test('v2: session.dismissDecision is wired; pty.write answers a decision', async (t) => {
  const s = setup(t)
  const { call } = v2(s)
  const { ptyId, sessionId } = (await call('session.start', { projectId: s.projectId, worktreeId: 'wx', ...size })).result
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: 'q' })
  assert.deepEqual(await call('session.dismissDecision', { projectId: s.projectId, sessionId }), { ok: true, result: null })
  assert.equal(decisionOf(s), undefined)
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: 'q' })
  await call('pty.attach', { ptyId })
  await call('pty.write', { ptyId, data: '\x1b[1;1R' })
  assert.equal(decisionOf(s)?.question, 'q')
  await call('pty.write', { ptyId, data: 'n' })
  assert.equal(decisionOf(s), undefined)
})

test('v2: server.agents lists every provider, whether it is installed, and the server default', async (t) => {
  const asked = []
  const commandExists = async (binary) => { asked.push(binary); return binary === 'claude' || binary === 'my-claude' }
  const s = setup(t, { llm: { llmDefault: { provider: 'codex', model: 'gpt-5' }, providers: { gemini: { command: 'KEY=secret gem' } } }, commandExists })
  const { call } = v2(s)
  const all = await call('server.agents', {})
  assert.equal(all.ok, true, JSON.stringify(all))
  assert.deepEqual(all.result.llmDefault, { provider: 'codex', model: 'gpt-5' })
  assert.deepEqual(all.result.agents.map(({ provider, label, installed }) => ({ provider, label, installed })), [
    { provider: 'claude', label: 'Claude', installed: true },
    { provider: 'codex', label: 'Codex', installed: false },
    { provider: 'gemini', label: 'Gemini', installed: false },
    { provider: 'grok', label: 'Grok', installed: false },
    { provider: 'local', label: 'Local', installed: true }
  ])
  assert.equal(JSON.stringify(all.result).includes('secret'), false, 'command lines are not sent')
  assert.deepEqual(asked.sort(), ['claude', 'codex', 'gem', 'grok'], 'local runs claude: one check')
  s.projects.apply(s.projectId, (d) => { d.settings.claudeCommand = 'nope-claude --x' })
  const scoped = await call('server.agents', { projectId: s.projectId })
  assert.equal(scoped.result.agents[0].installed, false, "the project's claudeCommand")
  assert.equal(scoped.result.agents[4].installed, true, 'local keeps the server command')
  assert.equal((await call('server.agents', { projectId: 'nope' })).error.code, 'NOT_FOUND')
  assert.equal((await call('server.agents', { projectId: 5 })).error.code, 'BAD_REQUEST')
})

test('maxSessions refusals use CAPACITY', (t) => {
  const s = setup(t, { maxSessions: 1 })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size }), (e) => e.code === 'CAPACITY')
})

test('a project holds at most MAX_SESSIONS_PER_PROJECT session records', async (t) => {
  const { MAX_SESSIONS_PER_PROJECT } = await import('../server/src/sessions/limits.ts')
  const s = setup(t)
  s.projects.apply(s.projectId, (d) => {
    for (let i = 0; i < MAX_SESSIONS_PER_PROJECT; i++) {
      d.repositories[0].worktrees[1].sessions.push({ id: `r${i}`, title: 't', llm: { provider: 'claude' }, queue: [], status: 'idle' })
    }
  })
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size }), (e) => e.code === 'CAPACITY')
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size }), (e) => e.code === 'CAPACITY', 'Global sessions count too')
  assert.equal(s.wx().loaded, false, 'refused before loading')
})

test('terminal sizes are capped at 500 columns and 200 rows', (t) => {
  const s = setup(t)
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', cols: 501, rows: 30 }), (e) => e.code === 'BAD_REQUEST')
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', cols: 80, rows: 201 }), (e) => e.code === 'BAD_REQUEST')
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', cols: 500, rows: 200 })
})

test('sessions launch with the project\'s MCP access; Global sessions get the role prompt', (t) => {
  const s = setup(t, { mcpAccess: (projectId) => ({ url: 'http://127.0.0.1:9/mcp', token: 'tok', files: { '.json': `/m/${projectId}.json`, '.gemini.json': `/m/${projectId}-g.json`, '.codex.json': `/m/${projectId}.codex.json` } }) })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.match(cmd(s.spawned[0]), new RegExp(`--mcp-config '/m/${s.projectId}.json' --allowedTools mcp__trek-dev`))
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  assert.match(cmd(s.spawned[1]), /global Claude session/)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: { provider: 'codex' }, ...size })
  // Codex reads its token through the helper, from a file: never from its environment or argv.
  assert.match(cmd(s.spawned[2]), new RegExp(`http_headers_helper="/bin/cat .*/m/${s.projectId}\\.codex\\.json`))
  assert.ok(!JSON.stringify(s.spawned[2].opts.env).includes('tok'))
  assert.ok(!cmd(s.spawned[2]).includes('tok'))
})

test("a real McpAccessStore's token reaches only its 0600 files: never a spawned agent's file, argv or env (plugins A1)", (t) => {
  const mcpDir = join(real(mkdtempSync(join(tmpdir(), 'trek-sessions-mcp-'))), 'mcp')
  t.after(() => removeDir(dirname(mcpDir)))
  const access = new McpAccessStore(mcpDir, () => builtinAgents().mcpFiles())
  access.setPort(9)
  const s = setup(t, { mcpAccess: (projectId) => access.accessFor(projectId) })
  const { token, files } = access.accessFor(s.projectId)
  assert.deepEqual(Object.keys(files).sort(), ['.codex.json', '.gemini.json', '.json'])
  for (const path of Object.values(files)) {
    assert.ok(readFileSync(path, 'utf8').includes(token), path)
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600, path)
  }
  for (const provider of ['claude', 'codex', 'gemini', 'local']) s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: { provider }, ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  assert.equal(s.spawned.length, 5)
  for (const proc of s.spawned) {
    const { file, args, env } = proc.opts
    assert.ok(!JSON.stringify({ file, args, env }).includes(token), cmd(proc))
  }
  // Each agent got its own file: Claude and Local the --mcp-config, Gemini its settings, Codex its helper.
  assert.match(cmd(s.spawned[0]), /--mcp-config /)
  // The helper sits inside a TOML string (`-c key="…"`), so the path is there escaped: on Windows its backslashes are doubled.
  assert.ok(cmd(s.spawned[1]).includes(JSON.stringify(files['.codex.json']).slice(1, -1)), cmd(s.spawned[1]))
  assert.equal(s.spawned[2].opts.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, files['.gemini.json'])
  assert.match(cmd(s.spawned[3]), /--mcp-config /)
})

test("the manager launches for its platform: a win32 manager's Codex gets Windows' `type` headers helper (plugins A1)", (t) => {
  // The real codex agent, its launches recorded: a win32 launch then looks codex up on PATH, which this host may not have.
  const launched = []
  const agents = (store) => createAgentRegistry({
    serverConfig: (id) => store.agentServerConfig(id),
    agents: builtinAgentEntries().map((e) => e.agent.id !== 'codex' ? e : {
      ...e,
      agent: { ...e.agent, buildLaunch: (opts, config) => { const spec = e.agent.buildLaunch(opts, config); launched.push({ platform: opts.platform, spec }); return spec } }
    })
  })
  const mcpAccess = (projectId) => ({ url: 'http://127.0.0.1:9/mcp', token: 'tok', files: { '.codex.json': `/m/${projectId}.codex.json` } })
  for (const platform of ['win32', 'darwin']) {
    const s = setup(t, { platform, agents, mcpAccess })
    const start = () => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: { provider: 'codex' }, ...size })
    if (platform === 'win32') {
      try {
        start()
      } catch (err) {
        assert.equal(err.code, 'BAD_REQUEST', err.message)
      }
    } else start()
    const { spec } = launched.at(-1)
    assert.equal(launched.at(-1).platform, platform)
    assert.match(spec.command, platform === 'win32' ? /http_headers_helper="type \\"\/m\/\S+\.codex\.json/ : /http_headers_helper="\/bin\/cat /)
  }
})

test("a session's output never throws when the server has no agent for it, not even the default one", async (t) => {
  // A registry that loses every agent after the launch: the output goes through the marker scan with none.
  let current
  const agents = (store) => {
    current = builtinAgents({ serverConfig: (id) => store.agentServerConfig(id) })
    const pick = (name) => (...args) => current[name](...args)
    return { all: pick('all'), has: pick('has'), get: pick('get'), facts: pick('facts'), pluginOf: pick('pluginOf'), config: pick('config'), mcpFiles: pick('mcpFiles'), isOn: pick('isOn'), checkOn: pick('checkOn') }
  }
  const s = setup(t, { agents })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  current = createAgentRegistry({ agents: [], serverConfig: () => ({}) })
  assert.throws(() => current.get('claude'), (e) => e.code === 'TOOL_ERROR')
  // The terminal host logs a throwing output hook ('terminal host hook failed') and drops that chunk's status.
  const errors = t.mock.method(console, 'error', () => {})
  s.spawned[0].emit('esc to interrupt')
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual(errors.mock.calls.map((c) => String(c.arguments[0])).filter((m) => m.includes('hook failed')), [])
})

test('without MCP access sessions launch as before', (t) => {
  const s = setup(t)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.doesNotMatch(cmd(s.spawned[0]), /--mcp-config/)
})

test('a throwing mcpAccess is logged and the session launches without MCP', (t) => {
  const err = t.mock.method(console, 'error', () => {})
  const s = setup(t, { mcpAccess: () => { throw new Error('bad project') } })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.equal(s.spawned.length, 1)
  assert.doesNotMatch(cmd(s.spawned[0]), /--mcp-config/)
  assert.equal(err.mock.callCount(), 1)
})

// ---- automation run tabs: Session.context and renew ----

/** Adds an automation `a1` to the project, as automation.save would. */
function withAutomation(s, id = 'a1') {
  s.projects.apply(s.projectId, (d) => {
    d.automations = [...(d.automations ?? []), { id, name: 'Nightly', prompt: 'p', schedule: { cron: '0 9 * * *', tz: 'UTC' }, enabled: true, createdAt: 0, lastSlot: 0, history: [] }]
  })
}

test('start: the server\'s context option marks a Global session as an automation\'s run tab; it is checked', (t) => {
  const s = setup(t)
  withAutomation(s)
  const context = { kind: 'automation', automationId: 'a1' }
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size }, { context })
  assert.deepEqual(s.project().globalSessions[0].context, context)
  assert.equal(s.project().globalSessions[0].id, sessionId)
  assert.ok(s.saves.at(-1).globalSessions[0].context, 'the context is saved')
  const code = (c) => codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size }, { context: c }))
  assert.equal(code({ kind: 'automation', automationId: 'nope' }), 'BAD_REQUEST')
  assert.equal(code({ kind: 'other', automationId: 'a1' }), 'BAD_REQUEST')
  assert.equal(codeOf(() => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size }, { context })), 'BAD_REQUEST', 'only Global sessions')
  assert.equal(code(context), 'CONFLICT', 'an automation has at most one run tab')
  assert.equal(s.project().globalSessions.length, 1)
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  assert.equal(s.project().globalSessions[1].context, undefined)
})

test('a workflow context is allowed on a worktree or Global session, for a workflow that exists', (t) => {
  const s = setup(t)
  s.projects.apply(s.projectId, (d) => { d.workflows = [{ id: 'w1', name: 'Ship', enabled: true, version: 1, inputs: [], nodes: [], edges: [], settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0 }] })
  const context = { kind: 'workflow', workflowId: 'w1', runId: 'r1', nodeId: 'ag' }
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size }, { context })
  assert.deepEqual(s.project().globalSessions.find((x) => x.id === sessionId).context, context)
  const bad = (c) => { try { s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size }, { context: c }); return 'ok' } catch (err) { return `${err.code}: ${err.message}` } }
  assert.equal(bad({ ...context, workflowId: 'nope' }), 'BAD_REQUEST: No workflow with id "nope"')
  assert.match(bad({ kind: 'workflow', workflowId: 'w1' }), /context must be/)
  const onTree = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size }, { context })
  assert.deepEqual(s.project().repositories[0].worktrees.find((w) => w.id === 'wx').sessions.find((x) => x.id === onTree.sessionId).context, context)
  // a second session of the same workflow is fine (no run-tab uniqueness)
  assert.equal(bad(context), 'ok')
})

test('session.start refuses a context from a client: only the server sets it', async (t) => {
  const s = setup(t)
  withAutomation(s)
  const context = { kind: 'automation', automationId: 'a1' }
  const { call } = v2(s)
  const out = await call('session.start', { projectId: s.projectId, worktreeId: null, context, ...size })
  assert.deepEqual([out.ok, out.error?.code, out.error?.message], [false, 'BAD_REQUEST', 'context is set by the server'])
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, context, ...size }), /context is set by the server/)
  assert.deepEqual(s.project().globalSessions, [])
  assert.equal(s.spawned.length, 0)
})

test('renew: same session id, a new conversation launched fresh with the message; the running pty is killed first', async (t) => {
  const s = setup(t)
  const { sessionId, ptyId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, title: 'Old', ...size })
  s.sessions.enqueue({ projectId: s.projectId, sessionId, text: 'later' })
  s.sessions.requestDecision({ projectId: s.projectId, sessionId, question: 'q' })
  const out = s.sessions.renew({ projectId: s.projectId, sessionId, initialMessage: 'Triage the inbox', title: 'Nightly · 09:00', llm: { provider: 'claude', model: 'opus' }, cols: 90, rows: 20 })
  assert.equal(s.spawned[0].killed, true, 'the old pty is killed')
  assert.equal(s.spawned.length, 2)
  const session = s.project().globalSessions[0]
  assert.equal(session.id, sessionId)
  assert.notEqual(session.agentSessionId, sessionId, 'a new agent conversation')
  assert.ok(session.agentSessionId)
  assert.equal(session.ptyId, out.ptyId)
  assert.notEqual(out.ptyId, ptyId)
  assert.deepEqual([session.title, session.llm, session.queue, session.decision, session.exitCode, session.status], ['Nightly · 09:00', { provider: 'claude', model: 'opus' }, [], undefined, undefined, 'idle'])
  const command = cmd(s.spawned[1])
  assert.match(command, new RegExp(`--session-id ${session.agentSessionId}`))
  assert.doesNotMatch(command, /--resume/)
  assert.match(command, /'Triage the inbox'$/)
  assert.deepEqual([s.spawned[1].opts.cols, s.spawned[1].opts.rows], [90, 20])
  assert.equal(s.saves.at(-1).globalSessions[0].agentSessionId, session.agentSessionId, 'the new id is saved')
  await tick()
  const after = s.project().globalSessions[0]
  assert.deepEqual([after.status, after.ptyId], ['idle', out.ptyId], "the old pty's exit is not recorded")
  assert.equal(s.sessions.terminals.has(out.ptyId), true)
})

test('renew: an exited session starts again fresh; without llm it keeps its agent', (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, llm: { provider: 'gemini' }, ...size })
  s.spawned[0].exit(2)
  assert.equal(s.project().globalSessions[0].status, 'exited')
  s.sessions.renew({ projectId: s.projectId, sessionId, initialMessage: 'go', title: 'T', ...size })
  const session = s.project().globalSessions[0]
  assert.deepEqual([session.status, session.exitCode, session.llm], ['idle', undefined, { provider: 'gemini' }])
  assert.match(cmd(s.spawned[1]), /^gemini /)
  assert.doesNotMatch(cmd(s.spawned[1]), /--resume/)
  // llm null: the project's Global agent now.
  s.projects.apply(s.projectId, (d) => { d.settings.globalLlm = { provider: 'codex' } })
  s.sessions.renew({ projectId: s.projectId, sessionId, initialMessage: 'go', title: 'T', llm: null, ...size })
  assert.deepEqual(s.project().globalSessions[0].llm, { provider: 'codex' })
  assert.match(cmd(s.spawned[2]), /^codex /)
})

test('agentFor (Workflows W6a): the agent a new session there would get, as start resolves it', (t) => {
  const s = setup(t, { llm: { llmDefault: { provider: 'gemini' }, providers: {} } })
  assert.deepEqual(s.sessions.agentFor(s.projectId, false), { provider: 'gemini' })
  assert.deepEqual(s.sessions.agentFor(s.projectId, false, { provider: 'claude' }), { provider: 'claude' })
  s.projects.apply(s.projectId, (d) => { d.settings.globalLlm = { provider: 'codex' } })
  assert.deepEqual(s.sessions.agentFor(s.projectId, true), { provider: 'codex' })
  assert.throws(() => s.sessions.agentFor(s.projectId, true, { provider: 'nope' }), /llm.provider must be a known provider/)
})

test('start (Workflows W6a pin): a Global session of a type runs the Global agent, not the type\'s own; a pick still wins', (t) => {
  const s = setup(t, { llm: { llmDefault: { provider: 'gemini' }, providers: {} } })
  s.projects.apply(s.projectId, (d) => {
    d.settings.globalLlm = { provider: 'claude' }
    d.settings.sessionTypes = [{ id: 'rev', name: 'Review', systemPrompt: 'Review it', initialMessage: 'go', llm: { provider: 'codex' } }]
  })
  s.sessions.start({ projectId: s.projectId, worktreeId: null, sessionTypeId: 'rev', ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: null, sessionTypeId: 'rev', llm: { provider: 'gemini' }, ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', sessionTypeId: 'rev', ...size })
  assert.deepEqual(s.project().globalSessions.map((x) => [x.title, x.sessionTypeId, x.llm.provider]), [['Review', 'rev', 'claude'], ['Review', 'rev', 'gemini']])
  assert.equal(s.wx().sessions[0].llm.provider, 'codex', "in a worktree the type's agent applies")
})

test('renew: a discovered-id agent (Codex) drops its old id, launches fresh and discovers the new one', async (t) => {
  const s = setup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...codex, ...size })
  s.sessions.__nextDiscovery = 'cdx-1'
  await s.scheduled[0].fn()
  assert.equal(s.project().globalSessions[0].agentSessionId, 'cdx-1')
  const before = s.scheduled.length
  s.sessions.renew({ projectId: s.projectId, sessionId, initialMessage: 'go', title: 'T', ...size })
  assert.equal(s.project().globalSessions[0].agentSessionId, undefined)
  assert.doesNotMatch(cmd(s.spawned[1]), /^codex resume/)
  assert.match(cmd(s.spawned[1]), /-- 'go'$/)
  assert.equal(s.scheduled.length, before + 1, 'discovery runs again')
  s.sessions.__nextDiscovery = 'cdx-2'
  await s.scheduled.at(-1).fn()
  assert.equal(s.project().globalSessions[0].agentSessionId, 'cdx-2')
})

test('renew: refusals leave the session alone; a failed spawn shows it exited', (t) => {
  const s = setup(t, { maxSessions: 1 })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  const p = { projectId: s.projectId, sessionId, initialMessage: 'go', title: 'T', ...size }
  assert.equal(codeOf(() => s.sessions.renew({ ...p, title: '' })), 'BAD_REQUEST')
  assert.equal(codeOf(() => s.sessions.renew({ ...p, initialMessage: 3 })), 'BAD_REQUEST')
  assert.equal(codeOf(() => s.sessions.renew({ ...p, llm: { provider: 'nope' } })), 'BAD_REQUEST')
  assert.equal(codeOf(() => s.sessions.renew({ ...p, sessionId: 'nope' })), 'NOT_FOUND')
  assert.equal(codeOf(() => s.sessions.renew(p)), 'CAPACITY', 'at the cap, refused before the running pty is killed')
  assert.equal(s.spawned[0].killed, false)
  s.spawned[0].exit(0)
  s.hooks.failAt.add(2)
  assert.throws(() => s.sessions.renew(p), /spawn 2 failed/)
  const session = s.project().globalSessions[0]
  assert.deepEqual([session.id, session.status, session.exitCode, session.ptyId], [sessionId, 'exited', -1, undefined])
  assert.equal(session.agentSessionId, undefined, 'no id of a conversation that never started')
  s.sessions.restart({ projectId: s.projectId, sessionId, ...size })
  assert.doesNotMatch(cmd(s.spawned[1]), /--resume/, 'a restart starts a new conversation')
})

test('renew: only Global sessions; a project it cannot run in is refused before its pty is killed', (t) => {
  const s = setup(t)
  const wt = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const p = (sessionId) => ({ projectId: s.projectId, sessionId, initialMessage: 'go', title: 'T', ...size })
  assert.equal(codeOf(() => s.sessions.renew(p(wt.sessionId))), 'BAD_REQUEST')
  assert.equal(s.spawned[0].killed, false)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.projects.apply(s.projectId, (d) => { d.repositories[0].worktrees[0].missing = true })
  assert.throws(() => s.sessions.renew(p(sessionId)), (e) => e.code === 'BAD_REQUEST' && /no longer exists/.test(e.message))
  s.projects.apply(s.projectId, (d) => { d.repositories = [] })
  assert.throws(() => s.sessions.renew(p(sessionId)), (e) => e.code === 'BAD_REQUEST' && /no repositories/.test(e.message))
  assert.equal(s.spawned[1].killed, false, 'the running Global session is left alone')
  assert.equal(s.project().globalSessions[0].ptyId !== undefined, true)
})

import { AutomationScheduler } from '../server/src/automations/scheduler.ts'
import { removeDir } from './testPlatform.mjs'

test('the automation scheduler against a real SessionManager: the first run opens the run tab, the next renews it', (t) => {
  const s = setup(t)
  withAutomation(s)
  let now = Date.UTC(2026, 0, 5, 9, 0)
  const scheduler = new AutomationScheduler({ projects: s.projects, sessions: s.sessions, now: () => now })
  const first = scheduler.run(s.projectId, 'a1', 'manual')
  assert.equal(first.error, undefined, String(first.error))
  const [tab] = s.project().globalSessions
  assert.deepEqual([tab.id, tab.context, tab.title], [first.run.sessionId, { kind: 'automation', automationId: 'a1' }, 'Nightly · 09:00'])
  assert.match(cmd(s.spawned[0]), /'p'$/)
  now += 5 * 60_000
  const second = scheduler.run(s.projectId, 'a1', 'manual')
  assert.equal(second.error, undefined, String(second.error))
  assert.equal(second.run.sessionId, tab.id)
  assert.deepEqual(s.project().globalSessions.map((g) => [g.id, g.title]), [[tab.id, 'Nightly · 09:05']])
  assert.equal(s.spawned[0].killed, true)
  assert.doesNotMatch(cmd(s.spawned[1]), /--resume/)
  assert.match(cmd(s.spawned[1]), /'p'$/)
})

test("discovery (plugins A1) polls with the session's agent", async (t) => {
  const s = setup(t)
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: { provider: 'codex' }, ...size })
  const poll = s.scheduled.filter((job) => !job.cancelled).at(-1)
  await poll.fn()
  assert.equal(s.discoveries.at(-1).agentId, 'codex')
})

test('plugins A1b: an agent turned off in the project is refused for new sessions, defaults pass over it, and its sessions restart', (t) => {
  const off = new Set(['codex'])
  const enabled = (projectId, pluginId) => !off.has(pluginId)
  const s = setup(t, { llm: { llmDefault: { provider: 'codex' } }, agents: (store) => builtinAgents({ serverConfig: (id) => store.agentServerConfig(id), enabled }) })
  const start = (more = {}) => s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size, ...more })
  // The server's default names Codex: passed over, to Claude.
  start()
  assert.match(cmd(s.spawned[0]), /^claude /)
  // A pick or a session type's agent is refused, with the agent's label.
  const refused = (e) => e.code === 'BAD_REQUEST' && e.message === 'Codex is turned off for this project'
  assert.throws(() => start({ llm: { provider: 'codex' } }), refused)
  s.projects.apply(s.projectId, (d) => { d.settings.sessionTypes = [{ id: 'cx', name: 'CX', systemPrompt: '', llm: { provider: 'codex' } }] })
  assert.throws(() => start({ sessionTypeId: 'cx' }), refused)
  // A project default naming it is passed over too; a Global session falls back to Claude.
  s.projects.apply(s.projectId, (d) => { d.settings.llmDefault = { provider: 'codex' }; d.settings.globalLlm = { provider: 'codex' } })
  start()
  assert.match(cmd(s.spawned.at(-1)), /^claude /)
  s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  assert.match(cmd(s.spawned.at(-1)), /^claude /)
  // An explicit pick for a Global session is refused like a worktree's.
  const spawnedBefore = s.spawned.length
  assert.throws(() => s.sessions.start({ projectId: s.projectId, worktreeId: null, llm: { provider: 'codex' }, ...size }), refused)
  assert.equal(s.spawned.length, spawnedBefore, 'nothing launched')
  // A Codex session started while it was on restarts after it is turned off.
  off.delete('codex')
  const { sessionId } = start({ llm: { provider: 'codex' } })
  off.add('codex')
  s.spawned.at(-1).exit(0)
  s.sessions.restart({ projectId: s.projectId, sessionId, ...size })
  assert.match(cmd(s.spawned.at(-1)), /^codex /)
})

test('plugins A1b: renew (an automation run) naming an agent turned off is refused; with its default (llm null) it falls back to Claude', (t) => {
  const enabled = (projectId, pluginId) => pluginId !== 'gemini'
  const s = setup(t, { agents: (store) => builtinAgents({ serverConfig: (id) => store.agentServerConfig(id), enabled }) })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  const spawned = s.spawned.length
  assert.throws(
    () => s.sessions.renew({ projectId: s.projectId, sessionId, initialMessage: 'go', title: 'T', llm: { provider: 'gemini' }, ...size }),
    (e) => e.code === 'BAD_REQUEST' && e.message === 'Gemini is turned off for this project'
  )
  assert.equal(s.spawned.length, spawned, 'nothing launched')
  assert.equal(s.spawned[0].killed, false, 'the running pty is left alone')
  s.projects.apply(s.projectId, (d) => { d.settings.globalLlm = { provider: 'gemini' } })
  s.sessions.renew({ projectId: s.projectId, sessionId, initialMessage: 'go', title: 'T', llm: null, ...size })
  assert.match(cmd(s.spawned.at(-1)), /^claude /)
})

test("server.agents with agentInfo (plugins A1b): each agent's glyph, plugin, capabilities, models, efforts and approval modes; `on` for a project", async (t) => {
  const s = setup(t, { enabled: (projectId, pluginId) => pluginId !== 'gemini' })
  const { call } = v2(s)
  const all = (await call('server.agents', {})).result.agents
  const codex = all.find((a) => a.provider === 'codex')
  assert.equal(codex.glyph, 'CX')
  assert.equal(codex.plugin, 'codex')
  assert.deepEqual(codex.capabilities, { presetSessionId: false, resume: true, mcp: true, appendSystemPrompt: true, effort: true, addDirs: true, sessionMigration: false })
  assert.deepEqual(codex.models.map((m) => m.id), ['gpt-5-codex', 'gpt-5'])
  assert.deepEqual(codex.efforts, ['minimal', 'low', 'medium', 'high'])
  assert.equal(codex.defaultApprovalMode, 'full-auto')
  assert.equal(codex.listsModels, false)
  assert.equal(codex.on, undefined, 'no project, no on')
  const local = all.find((a) => a.provider === 'local')
  assert.equal(local.plugin, 'claude')
  assert.equal(local.listsModels, true)
  assert.deepEqual(all.map((a) => [a.provider, a.decide]), [['claude', true], ['codex', false], ['gemini', false], ['grok', false], ['local', false]])
  const scoped = (await call('server.agents', { projectId: s.projectId })).result.agents
  assert.deepEqual(scoped.map((a) => [a.provider, a.on]), [['claude', true], ['codex', true], ['gemini', false], ['grok', true], ['local', true]])
})

test("agents.models (plugins A1b): a static list, or Local's from its endpoint on the server; an unknown agent is BAD_REQUEST, a failing endpoint TOOL_ERROR", async (t) => {
  const { createServer } = await import('node:http')
  const seen = []
  let failing = false
  const endpoint = createServer((req, res) => {
    seen.push(req.url)
    if (failing) {
      res.statusCode = 500
      res.end('down')
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ models: [{ name: 'gemma4:31b' }, { name: 'qwen3' }] }))
  })
  await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => { endpoint.closeAllConnections?.(); endpoint.close(resolve) }))
  const s = setup(t, { llm: { providers: { local: { backend: 'ollama', baseUrl: `http://127.0.0.1:${endpoint.address().port}/` } } } })
  const { call } = v2(s)
  assert.deepEqual((await call('agents.models', { provider: 'codex' })).result.models.map((m) => m.id), ['gpt-5-codex', 'gpt-5'])
  assert.deepEqual((await call('agents.models', { provider: 'local' })).result, { models: [{ id: 'gemma4:31b', label: 'gemma4:31b' }, { id: 'qwen3', label: 'qwen3' }] })
  assert.deepEqual(seen, ['/api/tags'])
  s.clock.t += 10_000 // past the short cache (its own test below)
  assert.equal((await call('agents.models', { provider: 'nope' })).error.code, 'BAD_REQUEST')
  assert.equal((await call('agents.models', {})).error.code, 'BAD_REQUEST')
  assert.equal((await call('agents.models', { provider: 'local', projectId: 'nope' })).error.code, 'NOT_FOUND')
  // Only the server config's endpoint is asked: a client can't name a URL.
  assert.deepEqual((await call('agents.models', { provider: 'local', projectId: s.projectId, baseUrl: 'http://198.51.100.1/' })).result.models.length, 2)
  assert.deepEqual(seen, ['/api/tags', '/api/tags'])
  failing = true
  s.clock.t += 10_000
  const down = await call('agents.models', { provider: 'local' })
  assert.equal(down.error.code, 'TOOL_ERROR')
  assert.match(down.error.message, /Local's models could not be listed: .*returned 500/)
})

test('agents.models (plugins A1b): callers share one ask in flight, its answer is kept 10 s, a failure is not kept', async (t) => {
  let calls = 0
  let fail = false
  let release
  const s = setup(t, {
    agents: (store) => {
      const registry = builtinAgents({ serverConfig: (id) => store.agentServerConfig(id) })
      registry.get('local').listModels = async () => {
        calls++
        await new Promise((resolve) => { release = resolve })
        if (fail) throw new Error('backend down')
        return [{ id: `m${calls}`, label: `m${calls}` }]
      }
      return registry
    }
  })
  const { call } = v2(s)
  const ask = () => call('agents.models', { provider: 'local' })
  const first = [ask(), ask()]
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 1, 'two callers, one ask')
  release()
  for (const r of await Promise.all(first)) assert.deepEqual(r.result, { models: [{ id: 'm1', label: 'm1' }] })
  s.clock.t += 9_999
  assert.deepEqual((await ask()).result, { models: [{ id: 'm1', label: 'm1' }] }, 'kept')
  assert.equal(calls, 1)
  s.clock.t += 1
  const fresh = ask()
  await new Promise((resolve) => setImmediate(resolve))
  release()
  assert.deepEqual((await fresh).result, { models: [{ id: 'm2', label: 'm2' }] }, 'asked again once 10 s have passed')
  assert.equal(calls, 2)
  s.clock.t += 10_000
  fail = true
  const failed = [ask(), ask()]
  await new Promise((resolve) => setImmediate(resolve))
  release()
  for (const r of await Promise.all(failed)) assert.match(r.error?.message ?? '', /Local's models could not be listed: backend down/)
  assert.equal(calls, 3, 'callers share a failing ask too')
  fail = false
  const retry = ask()
  await new Promise((resolve) => setImmediate(resolve))
  release()
  assert.deepEqual((await retry).result, { models: [{ id: 'm4', label: 'm4' }] }, 'a failure is not kept')
  assert.equal(calls, 4)
})

test('agents.models (plugins A1b): core passes listModels no signal, only the agent config', async (t) => {
  const calls = []
  const s = setup(t, {
    agents: (store) => {
      const registry = builtinAgents({ serverConfig: (id) => store.agentServerConfig(id) })
      registry.get('local').listModels = async (...args) => { calls.push(args); return [{ id: 'm', label: 'm' }] }
      return registry
    }
  })
  const { call } = v2(s)
  assert.deepEqual((await call('agents.models', { provider: 'local' })).result, { models: [{ id: 'm', label: 'm' }] })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].length, 1, 'the config alone: no AbortSignal in A1b')
  assert.deepEqual(Object.keys(calls[0][0]).sort(), ['project', 'server'])
})

/** The built-in agents with these usage hooks (`null`: no hook); the others keep none either, so no test reads this machine's logs */
const usageAgents = (hooks, enabled) => (store) => {
  const registry = builtinAgents({ serverConfig: (id) => store.agentServerConfig(id), enabled })
  for (const agent of registry.all()) {
    if (Object.hasOwn(hooks, agent.id) && hooks[agent.id]) agent.usage = hooks[agent.id]
    else delete agent.usage
  }
  return registry
}
const someUsage = (n) => ({ limits: [{ label: 'Weekly', usedPercent: n }], models: [], series: [] })

test('agents.usage (AI usage page): every agent on in the project, its usage, an error or neither', async (t) => {
  const s = setup(t, {
    enabled: (_projectId, pluginId) => pluginId !== 'grok',
    agents: usageAgents({ claude: async () => someUsage(40), codex: async () => { throw new Error('logs locked') } }, (_p, pluginId) => pluginId !== 'grok')
  })
  const { call } = v2(s)
  const { agents } = (await call('agents.usage', { projectId: s.projectId })).result
  // the registry's order, grok (off) left out
  assert.deepEqual(agents.map((a) => a.provider), builtinAgents().all().map((x) => x.id).filter((id) => id !== 'grok'))
  assert.deepEqual(agents.find((a) => a.provider === 'claude'), { provider: 'claude', label: 'Claude', usage: someUsage(40), checkedAt: new Date(s.clock.t).toISOString() })
  assert.deepEqual(agents.find((a) => a.provider === 'codex'), { provider: 'codex', label: 'Codex', error: "Codex's usage could not be read: logs locked", checkedAt: new Date(s.clock.t).toISOString() })
  assert.deepEqual(agents.find((a) => a.provider === 'gemini'), { provider: 'gemini', label: 'Gemini' })
  assert.equal((await call('agents.usage', {})).error.code, 'BAD_REQUEST')
  assert.equal((await call('agents.usage', { projectId: 'nope' })).error.code, 'NOT_FOUND')
})

test('agents.usage: callers share one run, its answer is kept 2 minutes, an error is not kept', async (t) => {
  let calls = 0
  let fail = false
  const s = setup(t, { agents: usageAgents({ claude: async () => { calls++; if (fail) throw new Error('down'); return someUsage(calls) } }) })
  const { call } = v2(s)
  const ask = async () => (await call('agents.usage', { projectId: s.projectId })).result.agents.find((a) => a.provider === 'claude')
  const [a, b] = await Promise.all([ask(), ask()])
  assert.equal(calls, 1)
  assert.deepEqual(a, b)
  s.clock.t += 119_999
  assert.equal((await ask()).usage.limits[0].usedPercent, 1, 'kept')
  s.clock.t += 1
  assert.equal((await ask()).usage.limits[0].usedPercent, 2, 'asked again after 2 minutes')
  s.clock.t += 120_000
  fail = true
  assert.match((await ask()).error, /down/)
  fail = false
  assert.equal((await ask()).usage.limits[0].usedPercent, 4, 'an error is not kept')
})

test('agents.usage: checkedAt is when the run settled; a kept answer keeps it, a new run gets a new one', async (t) => {
  const s = setup(t, { agents: usageAgents({ claude: async () => someUsage(1) }) })
  const { call } = v2(s)
  const ask = async () => (await call('agents.usage', { projectId: s.projectId })).result.agents.find((a) => a.provider === 'claude')
  const first = await ask()
  assert.equal(first.checkedAt, new Date(s.clock.t).toISOString())
  s.clock.t += 60_000
  assert.equal((await ask()).checkedAt, first.checkedAt, 'within the TTL: the original time')
  s.clock.t += 60_000
  const later = await ask()
  assert.equal(later.checkedAt, new Date(s.clock.t).toISOString())
  assert.notEqual(later.checkedAt, first.checkedAt)
})

test('agents.usage: a hook past its time limit is that agent\'s error, and its signal is aborted', async (t) => {
  let aborted = false
  const s = setup(t, {
    usageTimeoutMs: 20,
    agents: usageAgents({ claude: (_config, signal) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true }) }), local: async () => someUsage(9) })
  })
  const { call } = v2(s)
  const { agents } = (await call('agents.usage', { projectId: s.projectId })).result
  assert.equal(agents.find((a) => a.provider === 'claude').error, "Claude's usage could not be read: no answer in 10 s")
  assert.equal(aborted, true)
  assert.equal(agents.find((a) => a.provider === 'local').usage.limits[0].usedPercent, 9)
})

test('agents.usage: a hook\'s answer is cleaned (extra fields dropped); junk is that agent\'s error', async (t) => {
  const s = setup(t, {
    agents: usageAgents({
      claude: async () => ({ limits: [{ label: 'Weekly', usedPercent: 5, extra: 1 }], models: [], series: [], secret: 'x' }),
      codex: async () => 'junk',
      local: async () => ({ limits: 'no', models: [], series: [] })
    })
  })
  const { call } = v2(s)
  const { agents } = (await call('agents.usage', { projectId: s.projectId })).result
  assert.deepEqual(agents.find((a) => a.provider === 'claude'), { provider: 'claude', label: 'Claude', usage: { limits: [{ label: 'Weekly', usedPercent: 5 }], models: [], series: [] }, checkedAt: new Date(s.clock.t).toISOString() })
  assert.equal(agents.find((a) => a.provider === 'codex').error, "Codex's usage could not be read: the plugin returned no usage")
  assert.equal(agents.find((a) => a.provider === 'local').error, "Local's usage could not be read: the plugin returned no usage")
})

test('agents.usage: a hook that never settles is run once, not again, until it settles', async (t) => {
  let runs = 0
  let release
  const s = setup(t, {
    usageTimeoutMs: 20,
    agents: usageAgents({ claude: () => { if (++runs > 1) return Promise.resolve(someUsage(8)); return new Promise((resolve) => { release = resolve }) } })
  })
  const { call } = v2(s)
  const ask = async () => (await call('agents.usage', { projectId: s.projectId })).result.agents.find((a) => a.provider === 'claude')
  assert.match((await ask()).error, /no answer in 10 s/)
  s.clock.t += 239_999
  assert.match((await ask()).error, /no answer in 10 s/)
  assert.match((await ask()).error, /no answer in 10 s/)
  assert.equal(runs, 1)
  release(someUsage(7))
  await tick()
  assert.equal((await ask()).error, undefined, 'a late answer is not kept: asked again')
  assert.equal(runs, 2)
})

test('agents.usage: a hook still unsettled 2 x TTL after it started is replaced by a fresh run; its late answer does not clobber', async (t) => {
  let runs = 0
  let release
  const s = setup(t, {
    usageTimeoutMs: 20,
    agents: usageAgents({ claude: () => { if (++runs > 1) return Promise.resolve(someUsage(8)); return new Promise((resolve) => { release = resolve }) } })
  })
  const { call } = v2(s)
  const ask = async () => (await call('agents.usage', { projectId: s.projectId })).result.agents.find((a) => a.provider === 'claude')
  assert.match((await ask()).error, /no answer in 10 s/)
  s.clock.t += 239_999
  assert.match((await ask()).error, /no answer in 10 s/)
  assert.equal(runs, 1)
  s.clock.t += 1
  const fresh = await ask()
  assert.equal(runs, 2)
  assert.equal(fresh.usage.limits[0].usedPercent, 8)
  release(someUsage(7))
  await tick()
  assert.equal((await ask()).usage.limits[0].usedPercent, 8, 'the old hook settling later changes nothing')
  assert.equal(runs, 2)
})

test("activity: every session event names the session's agent and its type (campsite part 3b), as the settings name it now", async (t) => {
  const feed = recorder()
  const s = setup(t, { activity: feed })
  s.projects.apply(s.projectId, (d) => {
    d.settings.sessionTypes = [{ id: 'rev', name: 'Review', systemPrompt: '' }]
  })
  const typed = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', sessionTypeId: 'rev', ...size })
  const plain = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: { provider: 'codex' }, ...size })
  for (const p of s.spawned) p.emit('Thinking… (esc to interrupt)')
  await s.sessions.terminals.settledAll()
  s.projects.apply(s.projectId, (d) => {
    d.settings.sessionTypes = [{ id: 'rev', name: 'Code review', systemPrompt: '' }]
  })
  s.spawned[0].exit(0)
  await tick()
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  s.projects.apply(s.projectId, (d) => {
    d.settings.sessionTypes = []
  })
  s.sessions.close({ projectId: s.projectId, sessionId: typed.sessionId })
  const of = (id) => feed.events.filter((e) => e.terminalId === id)
  // Started, working, exited (after the rename), idle again (the unload), closed (after the type was removed)
  assert.deepEqual(of(typed.sessionId).map((e) => [e.kind, e.provider, e.sessionType?.name ?? null]), [
    ['session.started', 'claude', 'Review'],
    ['session.status', 'claude', 'Review'],
    ['session.status', 'claude', 'Code review'],
    ['session.status', 'claude', 'Code review'],
    ['session.closed', 'claude', null]
  ])
  assert.deepEqual(of(typed.sessionId)[0].sessionType, { id: 'rev', name: 'Review' })
  assert.ok(Object.isFrozen(of(typed.sessionId)[0].sessionType), "a listener can't change the type another one sees")
  assert.ok(of(plain.sessionId).length >= 3)
  assert.ok(of(plain.sessionId).every((e) => e.provider === 'codex' && e.sessionType === null), 'no type: null')
})

/**
 * The built-in agents with a fake `activity` on Claude (campsite part 4): `watches` records each
 * watch (its session, its onTool, how often it was stopped)
 */
function fakeToolAgents({ throwOnWatch = false, throwOnStop = false } = {}) {
  const watches = []
  const activity = {
    watch(session, onTool) {
      if (throwOnWatch) throw new Error('no transcript')
      const w = { session, onTool, stopped: 0 }
      watches.push(w)
      return () => {
        w.stopped++
        if (throwOnStop) throw new Error('stuck')
      }
    }
  }
  const agents = (store) =>
    createAgentRegistry({
      agents: builtinAgentEntries().map((e) => (e.agent.id === 'claude' ? { ...e, agent: { ...e.agent, activity } } : e)),
      serverConfig: (id) => store.agentServerConfig(id)
    })
  return { watches, agents }
}
const toolEvents = (feed) => feed.events.filter((e) => e.kind === 'session.tool')

test("activity (campsite part 4): an agent's tool calls are followed from each launch until it stops; each is a session.tool with the session's facts", async (t) => {
  const feed = recorder()
  const fake = fakeToolAgents()
  const s = setup(t, { activity: feed, agents: fake.agents })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.equal(fake.watches.length, 1)
  assert.deepEqual(fake.watches[0].session, { sessionId: s.wx().sessions[0].agentSessionId, cwd: s.wx().path, terminalId: sessionId })
  fake.watches[0].onTool({ kind: 'edit', label: 'Campsite.tsx' })
  const [event] = toolEvents(feed)
  assert.deepEqual(event, { kind: 'session.tool', projectId: s.projectId, at: s.clock.t, terminalId: sessionId, worktreeId: 'wx', automation: false, provider: 'claude', sessionType: null, tool: { kind: 'edit', label: 'Campsite.tsx' } })
  assert.ok(Object.isFrozen(event.tool), "a listener can't change the tool another one hears")
  // The agent ends by itself: its watch is stopped, and its calls are dropped
  s.spawned[0].exit(0)
  await tick()
  assert.deepEqual(fake.watches.map((w) => w.stopped), [1])
  s.clock.t += 5000
  fake.watches[0].onTool({ kind: 'run', label: 'after exit' })
  assert.equal(toolEvents(feed).length, 1)
  // A restart follows the new run
  s.sessions.restart({ projectId: s.projectId, sessionId, ...size })
  assert.deepEqual(fake.watches.map((w) => w.stopped), [1, 0])
  fake.watches[1].onTool({ kind: 'run', label: 'npm test' })
  assert.deepEqual(toolEvents(feed).map((e) => e.tool.label), ['Campsite.tsx', 'npm test'])
  // An unload and a close stop theirs; a Codex session (no activity) is not followed
  const other = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', llm: { provider: 'codex' }, ...size })
  assert.equal(fake.watches.length, 3)
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.equal(fake.watches[2].stopped, 1)
  s.sessions.loadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.equal(fake.watches.length, 5, 'a resume on load follows each Claude session again')
  s.sessions.close({ projectId: s.projectId, sessionId: other.sessionId })
  assert.equal(fake.watches.find((w) => w.session.terminalId === other.sessionId && w.stopped === 0), undefined)
})

test('activity (campsite part 4): tool calls are throttled per session, one each 2 s; the latest is sent when the wait ends', (t) => {
  const feed = recorder()
  const fake = fakeToolAgents()
  const s = setup(t, { activity: feed, agents: fake.agents })
  const a = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const [wa, wb] = fake.watches
  const sent = () => toolEvents(feed).map((e) => `${e.terminalId === a.sessionId ? 'a' : 'b'}:${e.tool.label}`)
  wa.onTool({ kind: 'read', label: 'one' })
  wb.onTool({ kind: 'read', label: 'b1' })
  s.clock.t += 500
  wa.onTool({ kind: 'read', label: 'two' })
  wa.onTool({ kind: 'edit', label: 'three' })
  assert.deepEqual(sent(), ['a:one', 'b:b1'], 'each session has its own 2 s')
  const held = s.scheduled.filter((j) => j.ms === 1500 && !j.cancelled)
  assert.equal(held.length, 1, 'one send held, for the rest of the 2 s')
  s.clock.t += 1500
  held[0].fn()
  assert.deepEqual(sent(), ['a:one', 'b:b1', 'a:three'], 'the latest wins')
  s.clock.t += 2000
  wa.onTool({ kind: 'run', label: 'four' })
  assert.deepEqual(sent().at(-1), 'a:four', '2 s after the last send: at once')
  // A call held when the agent stops is dropped
  s.clock.t += 100
  wa.onTool({ kind: 'run', label: 'five' })
  const job = s.scheduled.at(-1)
  assert.equal(job.ms, 1900)
  s.sessions.close({ projectId: s.projectId, sessionId: a.sessionId })
  assert.equal(job.cancelled, true)
  job.fn()
  assert.equal(sent().length, 4)
})

test('activity (campsite part 4): a throwing watch, stop or feed, and a call that is not a tool, are contained; no feed, no watch', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const throwing = fakeToolAgents({ throwOnWatch: true })
  const feed = recorder()
  const s = setup(t, { activity: feed, agents: throwing.agents })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  assert.equal(s.wx().sessions[0].id, sessionId)
  assert.ok(s.wx().sessions[0].ptyId, 'the session runs')
  assert.deepEqual(feed.kinds(), ['session.started'])
  assert.equal(warn.mock.callCount(), 1)
  assert.match(String(warn.mock.calls[0].arguments[0]), /tool calls of session/)
  // A stop that throws is logged once; the close goes through. Calls that are not tools are ignored
  const stuck = fakeToolAgents({ throwOnStop: true })
  const s2 = setup(t, { activity: feed, agents: stuck.agents })
  const second = s2.sessions.start({ projectId: s2.projectId, worktreeId: 'wx', ...size })
  stuck.watches[0].onTool(null)
  stuck.watches[0].onTool('edit')
  assert.equal(toolEvents(feed).length, 0)
  s2.sessions.close({ projectId: s2.projectId, sessionId: second.sessionId })
  assert.equal(stuck.watches[0].stopped, 1)
  assert.equal(warn.mock.callCount(), 2)
  // A feed that throws on the call: the agent's onTool never sees it
  const loud = fakeToolAgents()
  const s3 = setup(t, { activity: { emit: (e) => { if (e.kind === 'session.tool') throw new Error('boom') } }, agents: loud.agents })
  s3.sessions.start({ projectId: s3.projectId, worktreeId: 'wx', ...size })
  assert.doesNotThrow(() => loud.watches[0].onTool({ kind: 'read', label: 'a' }))
  assert.equal(warn.mock.callCount(), 3)
  // Without a feed nothing is followed; stopAll stops what is
  const quiet = fakeToolAgents()
  const s4 = setup(t, { agents: quiet.agents })
  s4.sessions.start({ projectId: s4.projectId, worktreeId: 'wx', ...size })
  assert.equal(quiet.watches.length, 0)
  const s5 = setup(t, { activity: recorder(), agents: quiet.agents })
  s5.sessions.start({ projectId: s5.projectId, worktreeId: 'wx', ...size })
  s5.sessions.stopAll()
  assert.deepEqual(quiet.watches.map((w) => w.stopped), [1])
})

test('activity (campsite part 4): renew, suspend and forgetting a project or repo each stop the watch; exit then close stops it exactly once', async (t) => {
  const fake = fakeToolAgents()
  const s = setup(t, { activity: recorder(), agents: fake.agents })
  // renew: the old run's watch stops, the new run gets its own
  const global = s.sessions.start({ projectId: s.projectId, worktreeId: null, ...size })
  s.sessions.renew({ projectId: s.projectId, sessionId: global.sessionId, initialMessage: 'go', title: 'T', ...size })
  assert.deepEqual(fake.watches.map((w) => w.stopped), [1, 0], 'renew')
  // suspend
  const one = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.suspendSessions(s.projectId, [one.sessionId])
  assert.equal(fake.watches[2].stopped, 1, 'suspend')
  // exit, then close: stopped once
  const two = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned.at(-1).exit(0)
  await tick()
  s.sessions.close({ projectId: s.projectId, sessionId: two.sessionId })
  assert.equal(fake.watches[3].stopped, 1, 'exit then close: once')
  // forgetRepo and forgetProject
  s.projects.apply(s.projectId, (d) => {
    d.repositories.push({ id: 'rb', name: 'b', path: s.b, branchData: {}, worktrees: [{ id: 'mb', name: 'b', path: s.b, isMain: true, loaded: true, sessions: [] }] })
  })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'mb', ...size })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.sessions.forgetRepo(s.projectId, 'rb')
  assert.deepEqual(fake.watches.slice(4).map((w) => w.stopped), [1, 0], 'forgetRepo: that repository only')
  s.sessions.forgetProject(s.projectId)
  assert.deepEqual(fake.watches.map((w) => w.stopped), [1, 1, 1, 1, 1, 1], 'forgetProject: every one, once')
  await tick()
  assert.ok(fake.watches.every((w) => w.stopped === 1), 'the kills’ exits stop nothing twice')
})

test('activity (campsite part 4): a failed spawn leaves no watch behind', async (t) => {
  const fake = fakeToolAgents()
  const s = setup(t, { activity: recorder(), agents: fake.agents })
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  s.spawned[0].exit(0)
  await tick()
  // The spawn itself throws: no watch
  s.hooks.failAt.add(2)
  assert.throws(() => s.sessions.restart({ projectId: s.projectId, sessionId, ...size }), /spawn 2 failed/)
  assert.deepEqual(fake.watches.map((w) => w.stopped), [1], 'the old run stopped once; none started')
  // The record can't take the new pty: the pty is killed and nothing is followed
  const apply = s.projects.apply.bind(s.projects)
  s.hooks.onSpawn = () => {
    s.hooks.onSpawn = undefined
    s.projects.apply = () => {
      s.projects.apply = apply
      throw new Error('record gone')
    }
  }
  assert.throws(() => s.sessions.restart({ projectId: s.projectId, sessionId, ...size }), /record gone/)
  assert.equal(s.spawned.at(-1).killed, true)
  assert.equal(fake.watches.length, 1, 'no watch for a run that never recorded')
  s.sessions.restart({ projectId: s.projectId, sessionId, ...size })
  assert.equal(fake.watches.length, 2)
})

test('activity (campsite part 4): a feed that throws on the held (trailing) send is contained and logged once', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const fake = fakeToolAgents()
  let calls = 0
  const s = setup(t, { activity: { emit: (e) => { if (e.kind === 'session.tool' && ++calls > 1) throw new Error('boom') } }, agents: fake.agents })
  s.sessions.start({ projectId: s.projectId, worktreeId: 'wx', ...size })
  const [w] = fake.watches
  w.onTool({ kind: 'read', label: 'one' })
  s.clock.t += 500
  w.onTool({ kind: 'read', label: 'two' })
  const held = s.scheduled.filter((j) => j.ms === 1500 && !j.cancelled)
  assert.equal(held.length, 1)
  s.clock.t += 1500
  assert.doesNotThrow(() => held[0].fn())
  assert.equal(calls, 2)
  assert.equal(warn.mock.callCount(), 1)
  assert.match(String(warn.mock.calls[0].arguments[0]), /tool calls of session/)
  // Later failures in the run are silent
  s.clock.t += 2000
  w.onTool({ kind: 'read', label: 'three' })
  assert.equal(calls, 3)
  assert.equal(warn.mock.callCount(), 1)
})

test('PR watch: merged with no session starts a real session through the SessionManager (its start called as a method)', async (t) => {
  const { PrWatcher } = await import('../server/src/prWatch/watcher.ts')
  const { createGithubPrProvider } = await import('../plugins/github/server/provider.ts')
  const warned = []
  t.mock.method(console, 'warn', (m) => warned.push(m))
  const s = setup(t)
  const url = 'https://github.com/acme/app/pull/12'
  const repoId = s.project().repositories[0].id
  s.projects.apply(s.projectId, (d) => { d.repositories[0].branchData.x = { pr: url, prWatch: { seen: { checks: 'aaa passing', conflict: false } } } })
  const merged = { data: { viewer: { login: 'agent' }, repository: { pullRequest: { number: 12, state: 'MERGED', mergeable: 'MERGEABLE', headRefOid: 'aaa', author: { login: 'me' }, reviews: { nodes: [] }, comments: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } } } } }
  const github = createGithubPrProvider(async (args) => (args[0] === 'auth' ? '' : JSON.stringify(merged)))
  const watcher = new PrWatcher({
    projects: s.projects, sessions: s.sessions, providers: { forProject: () => [github], all: () => [github] },
    now: () => s.clock.t, schedule: () => ({ cancel() {} })
  })
  await watcher.ready
  await watcher.poll({ projectId: s.projectId, repoId, branch: 'x', url, number: 12, label: '#12', providerId: 'github' })
  assert.deepEqual(warned.filter((m) => /could not start/.test(String(m))), [])
  assert.equal(s.spawned.length, 1, 'an agent was spawned')
  assert.equal(s.wx().sessions.length, 1)
  assert.equal(s.wx().sessions[0].title, 'PR #12')
  assert.equal(s.wx().prNotice.text, 'Merged — prompt sent to a new session, PR #12')
})
