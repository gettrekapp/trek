// scripts/serverPluginsInstalled.test.mjs — the plugin registry with installed plugins (installable
// feature plugins 0a): addInstalled runs the built-ins' admission checks, removeInstalled undoes all
// of it, built-ins can't be removed, installed ids stay out of presence (the store lists them).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { isCoreMethod } from '../server/src/v2.ts'
import { removeDir } from './testPlatform.mjs'

const projects = {
  p1: { id: 'p1', settings: { plugins: { prapps: { enabled: true } } }, globalSessions: [], repositories: [] },
  p2: { id: 'p2', settings: {}, globalSessions: [], repositories: [] }
}
const fakeProjects = { require: (id) => projects[id] ?? (() => { throw Object.assign(new Error('nope'), { code: 'NOT_FOUND' }) })(), all: () => Object.values(projects) }
const hub = { emit: () => 0, eventSubscriberCount: () => 0 }
const manifest = (id, more = {}) => ({ id, version: '1.0.0', name: id, description: 'd', defaultEnabled: false, type: 'feature', contract: 1, ...more })

function setup(t, builtIns = []) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-plugins-installed-'))
  t.after(() => removeDir(dir))
  const warnings = []
  const registry = createPluginRegistry({
    plugins: builtIns,
    secretsFile: join(dir, 'secrets.json'),
    dataDir: join(dir, 'data'),
    hub,
    projects: fakeProjects,
    isCoreMethod,
    coreToolNames: ['list_worktrees'],
    env: {},
    warn: (m) => warnings.push(m)
  })
  t.after(() => registry.dispose())
  return { registry, warnings }
}

const tool = (name) => ({ definition: { name, description: 'd', inputSchema: { type: 'object' } }, call: () => 'ok' })

test('an installed plugin is added: its handlers, its tools where it is on, its settings; not in presence', async (t) => {
  const { registry } = setup(t)
  const disposed = []
  const refusal = registry.addInstalled({
    manifest: manifest('prapps', { projectSettings: { prappsHost: 'string' } }),
    setup: () => ({ handlers: { ping: () => 'pong' }, mcpTools: [tool('prapps_env')], dispose: () => disposed.push('prapps') })
  })
  assert.equal(refusal, null)
  assert.equal(await registry.handler('prapps.ping')({}), 'pong')
  assert.deepEqual(registry.tools('p1').map((x) => x.definition.name), ['prapps_env'])
  assert.deepEqual(registry.tools('p2'), [], 'off where the project has not turned it on')
  assert.equal(registry.settingRules.kind('prappsHost'), 'string')
  assert.deepEqual(registry.presence().map((p) => p.id), [], 'the store lists installed plugins, not the registry')
  assert.equal(registry.isInstalled('prapps'), true)

  assert.equal(registry.removeInstalled('prapps'), true)
  assert.deepEqual(disposed, ['prapps'])
  assert.equal(registry.handler('prapps.ping'), undefined)
  assert.deepEqual(registry.tools('p1'), [])
  assert.equal(registry.settingRules.kind('prappsHost'), undefined)
  assert.equal(registry.removeInstalled('prapps'), false)
})

test('the same id can be added again after removal, and its onActivity works again', (t) => {
  const { registry } = setup(t)
  const plugin = { manifest: manifest('prapps'), setup: (host) => (host.onActivity(() => {}), { handlers: {} }) }
  assert.equal(registry.addInstalled(plugin), null)
  registry.removeInstalled('prapps')
  assert.equal(registry.addInstalled(plugin), null)
})

test('refusals: a setup that throws, a tool that shadows another, an id taken, agents', (t) => {
  const builtIn = { manifest: { id: 'echo', version: '1.0.0', name: 'Echo', description: '', defaultEnabled: true }, setup: () => ({ handlers: {} }) }
  const { registry } = setup(t, [builtIn])
  assert.match(registry.addInstalled({ manifest: manifest('a'), setup: () => { throw new Error('boom') } }), /its setup failed: boom/)
  assert.match(registry.addInstalled({ manifest: manifest('b'), setup: () => ({ handlers: {}, mcpTools: [tool('list_worktrees')] }) }), /MCP tool list_worktrees has the name of another tool/)
  assert.match(registry.addInstalled({ manifest: manifest('echo'), setup: () => ({ handlers: {} }) }), /another plugin has that id/)
  assert.match(registry.addInstalled({ manifest: manifest('c'), setup: () => ({ handlers: {}, agentProviders: [{ id: 'x' }] }) }), /an installed plugin cannot offer agents/)
  assert.match(registry.addInstalled({ manifest: manifest('d'), setup: () => 5 }), /its setup did not return a plugin instance/)
  assert.equal(registry.handler('a.x'), undefined)
})

test('a built-in plugin cannot be removed', async (t) => {
  const builtIn = { manifest: { id: 'echo', version: '1.0.0', name: 'Echo', description: '', defaultEnabled: true }, setup: () => ({ handlers: { hi: () => 1 } }) }
  const { registry } = setup(t, [builtIn])
  assert.equal(registry.removeInstalled('echo'), false)
  assert.equal(await registry.handler('echo.hi')({}), 1)
})

test('a dispose that throws is logged, and the plugin is still removed', (t) => {
  const { registry, warnings } = setup(t)
  registry.addInstalled({ manifest: manifest('prapps'), setup: () => ({ handlers: {}, dispose: () => { throw new Error('bad') } }) })
  assert.equal(registry.removeInstalled('prapps'), true)
  assert.ok(warnings.some((w) => /\[plugin prapps\] dispose failed: bad/.test(w)))
})
