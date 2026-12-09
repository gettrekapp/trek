// scripts/serverPluginPtys.test.mjs — plugin-owned ptys in the SessionManager (shell terminals): cwd, env,
// exit routing, and core's lifecycle kills. They are no session's: nothing in the project changes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { SessionManager } from '../server/src/sessions/manager.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { plainShellEnv } from '../server/src/sessions/launch.ts'
import { builtinAgents } from './agentsHarness.mjs'
import { removeDir } from './testPlatform.mjs'

const real = process.platform === 'win32' ? realpathSync.native : realpathSync
const tick = () => new Promise((r) => setImmediate(r))

function fakeSpawner() {
  const spawned = []
  const spawner = (opts) => {
    const proc = {
      opts, written: [], killed: false, dataCb: () => {}, exitCb: () => {},
      onData(cb) { this.dataCb = cb }, onExit(cb) { this.exitCb = cb },
      write(d) { this.written.push(d) }, resize() {}, pause() {}, resume() {},
      kill() { this.killed = true; setImmediate(() => this.exitCb(129)) },
      exit(code) { this.exitCb(code) }
    }
    spawned.push(proc)
    return proc
  }
  return { spawned, spawner }
}

function setup(t, { maxSessions } = {}) {
  const dir = real(mkdtempSync(join(tmpdir(), 'trek-plugin-ptys-')))
  t.after(() => removeDir(dir))
  const a = join(dir, 'repos', 'a')
  mkdirSync(a, { recursive: true })
  mkdirSync(join(dir, 'repos', 'a-x'))
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [{ id: 'a', name: 'a', path: a }], ...(maxSessions ? { maxSessions } : {}) })
  const store = new ConfigStore(configPath)
  t.after(() => store.close())
  const hub = new TopicHub()
  let n = 0
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {}, newId: () => `id${++n}` })
  const fake = fakeSpawner()
  const sessions = new SessionManager({
    projects, store, hub, spawner: fake.spawner, platform: 'linux',
    agents: builtinAgents({ serverConfig: (id) => store.agentServerConfig(id) }),
    discover: async () => undefined,
    schedule: () => ({ cancel: () => {} })
  })
  t.after(() => sessions.stopAll())
  const projectId = projects.create('P', [{ registered: { id: 'a', name: 'a', path: a }, name: undefined }])
  projects.apply(projectId, (d) => {
    d.repositories[0].worktrees.push({ id: 'wx', name: 'x', path: join(dir, 'repos', 'a-x'), branch: 'x', isMain: false, loaded: false, sessions: [] })
  })
  const project = () => projects.require(projectId)
  return { dir, a, sessions, projects, projectId, project, ...fake }
}

const start = (worktreeId) => ({ worktreeId, file: '/bin/zsh', args: ['-il'], cols: 80, rows: 24 })

test('plainShellEnv drops every TREK_* variable and ELECTRON_RUN_AS_NODE, sets TERM, takes extra but no TREK_*', () => {
  const env = plainShellEnv({ PATH: '/bin', TREK_TERMINAL_ID: 't', trek_mcp: 'x', ELECTRON_RUN_AS_NODE: '1', HOME: '/h', EMPTY: undefined }, { FOO: '1', TREK_SNEAK: 'y' })
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', FOO: '1', TERM: 'xterm-256color' })
})

test('a plugin pty runs in the worktree (loading it) with a scrubbed env that replaces the server env', (t) => {
  const s = setup(t)
  const ends = []
  const ptyId = s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), (e) => ends.push(e))
  assert.equal(s.spawned.length, 1)
  const opts = s.spawned[0].opts
  assert.equal(opts.cwd, join(s.dir, 'repos', 'a-x'))
  assert.equal(opts.file, '/bin/zsh')
  assert.deepEqual(opts.args, ['-il'])
  assert.equal(opts.replaceEnv, true)
  assert.equal(Object.keys(opts.env).some((k) => /^TREK_/i.test(k)), false)
  assert.equal(opts.env.TERM, 'xterm-256color')
  assert.equal(s.project().repositories[0].worktrees[1].loaded, true, 'the worktree was loaded')
  assert.equal(s.sessions.hasPluginPty('shell', ptyId), true)
  assert.equal(s.sessions.hasPluginPty('other', ptyId), false, "another plugin's view")
  // No session record anywhere
  assert.equal(s.project().repositories[0].worktrees.every((w) => w.sessions.length === 0), true)
  assert.equal(s.project().globalSessions.length, 0)
})

test('a Global plugin pty runs in the first repository', (t) => {
  const s = setup(t)
  s.sessions.spawnPluginPty('shell', s.projectId, start(null), () => {})
  assert.equal(s.spawned[0].opts.cwd, s.a)
})

test('its own exit reaches onEnd with the code, once; output and input change no session', async (t) => {
  const s = setup(t)
  const ends = []
  const ptyId = s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), (e) => ends.push(e))
  s.sessions.noteInput(ptyId, 'ls\r')
  s.spawned[0].dataCb('hello')
  s.spawned[0].exit(3)
  await tick()
  assert.deepEqual(ends, [{ exitCode: 3 }])
  assert.equal(s.sessions.hasPluginPty('shell', ptyId), false)
})

test('killPluginPty: killed once, other plugins cannot kill it', async (t) => {
  const s = setup(t)
  const ends = []
  const ptyId = s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), (e) => ends.push(e))
  s.sessions.killPluginPty('other', ptyId)
  assert.equal(s.spawned[0].killed, false)
  s.sessions.killPluginPty('shell', ptyId)
  await tick()
  assert.equal(s.spawned[0].killed, true)
  assert.deepEqual(ends, [{ killed: true }])
})

test('unloading the worktree kills its plugin ptys, not the Global one', async (t) => {
  const s = setup(t)
  const ends = { w: [], g: [] }
  s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), (e) => ends.w.push(e))
  s.sessions.spawnPluginPty('shell', s.projectId, start(null), (e) => ends.g.push(e))
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  await tick()
  assert.deepEqual(ends, { w: [{ killed: true }], g: [] })
})

test('forgetGlobal kills Global plugin ptys; forgetProject kills all; killPluginPtys matches', async (t) => {
  const s = setup(t)
  const ends = []
  s.sessions.spawnPluginPty('shell', s.projectId, start(null), () => ends.push('g'))
  s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), () => ends.push('w'))
  s.sessions.forgetGlobal(s.projectId)
  assert.deepEqual(ends, ['g'])
  s.sessions.forgetProject(s.projectId)
  assert.deepEqual(ends, ['g', 'w'])
  s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), () => ends.push('w2'))
  s.sessions.killPluginPtys((p) => p.pluginId === 'shell' && p.projectId === s.projectId)
  assert.deepEqual(ends, ['g', 'w', 'w2'])
})

test('plugin ptys count against the server cap', (t) => {
  const s = setup(t, { maxSessions: 1 })
  s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), () => {})
  assert.throws(() => s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), () => {}), (e) => e.code === 'CAPACITY')
})

test('an unknown worktree is NOT_FOUND', (t) => {
  const s = setup(t)
  assert.throws(() => s.sessions.spawnPluginPty('shell', s.projectId, start('nope'), () => {}), (e) => e.code === 'NOT_FOUND')
})
