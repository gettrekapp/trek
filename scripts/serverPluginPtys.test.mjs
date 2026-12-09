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

test('plainShellEnv drops ELECTRON_RUN_AS_NODE in any case; on win32 an extra name replaces the base one in any case', () => {
  assert.deepEqual(plainShellEnv({ electron_run_as_node: '1', A: 'a' }, { Electron_Run_As_Node: '1' }, 'linux'), { A: 'a', TERM: 'xterm-256color' })
  assert.deepEqual(plainShellEnv({ Path: 'C:\\a', HOME: 'h' }, { PATH: 'C:\\b' }, 'win32'), { HOME: 'h', PATH: 'C:\\b', TERM: 'xterm-256color' })
  // Elsewhere names are case-sensitive: both stay
  assert.deepEqual(plainShellEnv({ Path: '/a' }, { PATH: '/b' }, 'linux'), { Path: '/a', PATH: '/b', TERM: 'xterm-256color' })
  // A dropped extra name does not remove the base one either
  assert.deepEqual(plainShellEnv({ trek_x: '1', B: 'b' }, { TREK_X: '2' }, 'win32'), { B: 'b', TERM: 'xterm-256color' })
})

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
  assert.deepEqual(ends, [], 'nothing ended')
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
  assert.equal(s.sessions.hasPluginPty('shell', ptyId), false, 'gone after a kill')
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

test('forgetRepo kills that repository\'s plugin ptys, not the Global one', (t) => {
  const s = setup(t)
  const ends = []
  s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), () => ends.push('w'))
  s.sessions.spawnPluginPty('shell', s.projectId, start(null), () => ends.push('g'))
  s.sessions.forgetRepo(s.projectId, s.project().repositories[0].id)
  assert.deepEqual(ends, ['w'])
})

test('a path being removed is IN_USE, for a worktree and for Global', (t) => {
  const s = setup(t)
  const releaseW = s.sessions.blockPath(join(s.dir, 'repos', 'a-x'))
  assert.throws(() => s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), () => {}), (e) => e.code === 'IN_USE')
  releaseW()
  const releaseG = s.sessions.blockPath(s.a)
  assert.throws(() => s.sessions.spawnPluginPty('shell', s.projectId, start(null), () => {}), (e) => e.code === 'IN_USE')
  releaseG()
  assert.equal(s.spawned.length, 0)
})

test('a throwing onEnd does not break exit handling', async (t) => {
  const s = setup(t)
  const warn = console.warn
  const warned = []
  console.warn = (...a) => warned.push(a)
  t.after(() => { console.warn = warn })
  const ptyId = s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), () => { throw new Error('boom') })
  const ends = []
  const other = s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), (e) => ends.push(e))
  s.spawned[0].exit(1)
  await tick()
  assert.equal(s.sessions.hasPluginPty('shell', ptyId), false)
  assert.equal(warned.length, 1)
  // Killing through a lifecycle path survives it too, and still reaches the next pty
  s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), () => { throw new Error('boom') })
  s.sessions.unloadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  assert.deepEqual(ends, [{ killed: true }])
  assert.equal(s.sessions.hasPluginPty('shell', other), false)
})

test('an exit after stopAll does not reach onEnd', async (t) => {
  const s = setup(t)
  const ends = []
  s.sessions.spawnPluginPty('shell', s.projectId, start('wx'), (e) => ends.push(e))
  s.sessions.stopAll()
  s.spawned[0].exit(0)
  await tick()
  assert.deepEqual(ends, [])
})

test('bad cols or rows, an empty file, non-string args or env are BAD_REQUEST, before anything runs', (t) => {
  const s = setup(t)
  const bad = (e) => e.code === 'BAD_REQUEST'
  const spawn = (over) => () => s.sessions.spawnPluginPty('shell', s.projectId, { ...start('wx'), ...over }, () => {})
  assert.throws(spawn({ cols: 0 }), bad)
  assert.throws(spawn({ rows: 1.5 }), bad)
  assert.throws(spawn({ cols: 100000 }), bad)
  assert.throws(spawn({ file: '' }), bad)
  assert.throws(spawn({ file: 7 }), bad)
  assert.throws(spawn({ args: '-il' }), bad)
  assert.throws(spawn({ args: ['-il', 3] }), bad)
  assert.throws(spawn({ env: { A: 1 } }), bad)
  assert.throws(spawn({ load: 'no' }), bad)
  assert.equal(s.spawned.length, 0)
  assert.equal(s.project().repositories[0].worktrees[1].loaded, false, 'nothing was loaded')
})

test('load: false never loads an unloaded worktree: BAD_REQUEST, reason unloaded, nothing spawned; a loaded one spawns', (t) => {
  const s = setup(t)
  assert.throws(
    () => s.sessions.spawnPluginPty('shell', s.projectId, { ...start('wx'), load: false }, () => {}),
    (e) => e.code === 'BAD_REQUEST' && e.details?.reason === 'unloaded'
  )
  assert.equal(s.spawned.length, 0)
  assert.equal(s.project().repositories[0].worktrees[1].loaded, false, 'still unloaded')
  // The Global directory has nothing to load: load: false is no refusal there
  s.sessions.spawnPluginPty('shell', s.projectId, { ...start(null), load: false }, () => {})
  assert.equal(s.spawned.length, 1)
  // Loaded by hand: an automatic start runs
  s.sessions.loadWorktree({ projectId: s.projectId, worktreeId: 'wx' })
  s.sessions.spawnPluginPty('shell', s.projectId, { ...start('wx'), load: false }, () => {})
  assert.equal(s.spawned.length, 2)
  assert.equal(s.spawned[1].opts.cwd, join(s.dir, 'repos', 'a-x'))
})
