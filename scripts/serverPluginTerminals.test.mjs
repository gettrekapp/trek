// scripts/serverPluginTerminals.test.mjs — the registry's host.terminals (shell terminals) over a fake backend,
// host.projectSettings, and settingsChanged killing a turned-off plugin's ptys.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { isCoreMethod } from '../server/src/v2.ts'
import { removeDir } from './testPlatform.mjs'

const manifest = (id, more = {}) => ({ id, version: '1.0.0', name: id, description: '', defaultEnabled: true, ...more })

function fakeBackend() {
  const calls = []
  let n = 0
  const live = new Map()
  return {
    calls,
    live,
    spawnPluginPty: (pluginId, projectId, start, onEnd) => { const id = `pty${++n}`; live.set(id, { pluginId, projectId, onEnd }); calls.push(['spawn', pluginId, projectId, start.worktreeId]); return id },
    killPluginPty: (pluginId, ptyId) => { if (live.get(ptyId)?.pluginId !== pluginId) return; live.get(ptyId).onEnd({ killed: true }); live.delete(ptyId) },
    hasPluginPty: (pluginId, ptyId) => live.get(ptyId)?.pluginId === pluginId,
    killPluginPtys: (match) => { for (const [id, p] of [...live]) if (match({ pluginId: p.pluginId, projectId: p.projectId, worktreeId: null })) { p.onEnd({ killed: true }); live.delete(id) } }
  }
}

function setup(t, settings = {}, more = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-plugin-terms-'))
  t.after(() => removeDir(dir))
  const projects = { p1: { id: 'p1', settings, globalSessions: [], repositories: [] } }
  const backend = fakeBackend()
  let host
  const registry = createPluginRegistry({
    plugins: [{ manifest: manifest('shellish', { defaultEnabled: false, projectSettings: { shellishPath: 'string' } }), setup: (h) => { host = h; return { handlers: {} } } }],
    secretsFile: join(dir, 'secrets.json'),
    dataDir: join(dir, 'data'),
    hub: { emit: () => 0, eventSubscriberCount: () => 0 },
    projects: { require: (id) => { const p = projects[id]; if (!p) throw Object.assign(new Error('no'), { code: 'NOT_FOUND' }); return p }, all: () => Object.values(projects) },
    isCoreMethod,
    coreToolNames: [],
    env: {},
    warn: () => {},
    terminals: () => backend,
    ...more
  })
  t.after(() => registry.dispose())
  return { host, backend, registry, projects }
}

test('host.terminals refuses where the plugin is off, spawns where on, sees only its own', (t) => {
  const s = setup(t)
  const start = { worktreeId: null, file: 'sh', args: [], cols: 80, rows: 24 }
  assert.throws(() => s.host.terminals.spawn('p1', start, () => {}), (e) => e.code === 'BAD_REQUEST')
  s.projects.p1.settings = { plugins: { shellish: { enabled: true } } }
  const ends = []
  const ptyId = s.host.terminals.spawn('p1', start, (e) => ends.push(e))
  assert.deepEqual(s.backend.calls, [['spawn', 'shellish', 'p1', null]])
  assert.equal(s.host.terminals.has(ptyId), true)
  // Another plugin's pty: not visible, not killable
  const otherEnds = []
  s.backend.live.set('other1', { pluginId: 'other', projectId: 'p1', onEnd: (e) => otherEnds.push(e) })
  assert.equal(s.host.terminals.has('other1'), false)
  s.host.terminals.kill('other1')
  assert.deepEqual(otherEnds, [])
  assert.equal(s.host.terminals.has('nope'), false)
  s.host.terminals.kill(ptyId)
  assert.deepEqual(ends, [{ killed: true }])
  assert.equal(s.host.terminals.has(ptyId), false)
})

test('settingsChanged kills the ptys of a plugin turned off in that project', (t) => {
  const s = setup(t, { plugins: { shellish: { enabled: true } } })
  const ends = []
  s.host.terminals.spawn('p1', { worktreeId: null, file: 'sh', args: [], cols: 80, rows: 24 }, (e) => ends.push(e))
  s.registry.settingsChanged('p1')
  assert.deepEqual(ends, [], 'still on: nothing killed')
  s.projects.p1.settings = { plugins: { shellish: { enabled: false } } }
  s.registry.settingsChanged('p1')
  assert.deepEqual(ends, [{ killed: true }])
})

test('host.projectSettings returns its own string keys only', (t) => {
  const s = setup(t, { shellishPath: '/bin/fish', other: 'x', plugins: {} })
  assert.deepEqual(s.host.projectSettings('p1'), { shellishPath: '/bin/fish' })
  assert.throws(() => s.host.projectSettings('nope'), (e) => e.code === 'NOT_FOUND')
})

test('without a terminals backend host.terminals is undefined', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-plugin-terms-'))
  t.after(() => removeDir(dir))
  let host
  const registry = createPluginRegistry({
    plugins: [{ manifest: manifest('shellish'), setup: (h) => { host = h; return { handlers: {} } } }],
    secretsFile: join(dir, 'secrets.json'), dataDir: join(dir, 'data'),
    hub: { emit: () => 0, eventSubscriberCount: () => 0 },
    projects: { require: () => ({ settings: {} }), all: () => [] },
    isCoreMethod, coreToolNames: [], env: {}, warn: () => {}
  })
  t.after(() => registry.dispose())
  assert.equal(host.terminals, undefined)
})

test("host.terminals refuses a worker server's worktree: plugin ptys run on the home server only", (t) => {
  const s = setup(t, { plugins: { shellish: { enabled: true } } }, { workerOf: (projectId, worktreeId) => (projectId === 'p1' && worktreeId === 'kw' ? 'mini' : undefined) })
  const start = (worktreeId) => ({ worktreeId, file: 'sh', args: [], cols: 80, rows: 24 })
  assert.throws(() => s.host.terminals.spawn('p1', start('kw'), () => {}), (e) => e.code === 'BAD_REQUEST' && e.message === 'shellish run on the home server only — this worktree is on mini' && e.details?.reason === 'worker')
  assert.deepEqual(s.backend.calls, [], 'nothing spawned')
  // Home's own worktree and the Global directory spawn as before
  s.host.terminals.spawn('p1', start('hw'), () => {})
  s.host.terminals.spawn('p1', start(null), () => {})
  assert.deepEqual(s.backend.calls, [['spawn', 'shellish', 'p1', 'hw'], ['spawn', 'shellish', 'p1', null]])
})
