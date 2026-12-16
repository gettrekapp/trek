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

function setup(t, builtIns = [], more = {}) {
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
    warn: (m) => warnings.push(m),
    ...more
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

test("a removed plugin's old host is revoked: its onActivity subscribes nothing, its emit reaches nobody", (t) => {
  const subs = new Set()
  const emits = []
  const recordingHub = { emit: (topic, event, data) => (emits.push([topic, event, data]), 1), eventSubscriberCount: () => 0 }
  const { registry } = setup(t, [], { hub: recordingHub, activity: { subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)) } })
  const hosts = []
  const heard = []
  const plugin = { manifest: manifest('prapps'), setup: (host) => (hosts.push(host), host.onActivity((e) => heard.push(e)), { handlers: {} }) }
  assert.equal(registry.addInstalled(plugin), null)
  assert.equal(subs.size, 1)
  registry.removeInstalled('prapps')
  assert.equal(subs.size, 0)
  assert.equal(registry.addInstalled(plugin), null)
  assert.equal(subs.size, 1)
  for (const fn of subs) fn({ projectId: 'p1', kind: 'x' })
  assert.equal(heard.length, 1)

  const [old, current] = hosts
  assert.notEqual(old, current)
  const off = old.onActivity(() => heard.push('old'))
  assert.equal(typeof off, 'function')
  off()
  assert.equal(subs.size, 1, "the old host's onActivity subscribed nothing")
  assert.equal(old.emit('p1', 'e', {}), 0)
  assert.equal(old.emitAll('e', {}), 0)
  let changed = 0
  registry.onChanged(() => changed++)
  old.changed()
  assert.equal(changed, 0)
  assert.deepEqual(emits, [])
  assert.equal(current.emit('p1', 'e', {}), 1, 'the new host still works')
  current.changed()
  assert.equal(changed, 1)
})

test('a host refused after setup is revoked', (t) => {
  const subs = new Set()
  const { registry } = setup(t, [], { activity: { subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)) } })
  let kept
  const why = registry.addInstalled({ manifest: manifest('b'), setup: (host) => ((kept = host), { handlers: {}, mcpTools: [tool('list_worktrees')] }) })
  assert.match(why, /has the name of another tool/)
  kept.onActivity(() => {})
  assert.equal(subs.size, 0)
  let thrown
  registry.addInstalled({ manifest: manifest('c'), setup: (host) => ((thrown = host), (() => { throw new Error('x') })()) })
  thrown.onActivity(() => {})
  assert.equal(subs.size, 0)
})

test('an installed plugin cannot declare the built-in-only fields', (t) => {
  const { registry } = setup(t)
  const fields = { platforms: ['darwin'], required: true, legacyCapability: 'x', legacyBuiltIn: true, coreBefore: 'x' }
  for (const [key, value] of Object.entries(fields)) {
    let setUp = false
    const why = registry.addInstalled({ manifest: manifest('prapps', { [key]: value }), setup: () => ((setUp = true), { handlers: {} }) })
    assert.equal(why, `an installed plugin cannot declare ${key}`)
    assert.equal(setUp, false, `${key}: refused before setup`)
    assert.equal(registry.isInstalled('prapps'), false)
  }
  assert.deepEqual(registry.presence(), [], 'not listed unavailable either')
})

test("an installed plugin's secrets are kept apart from a built-in's of the same name", (t) => {
  const builtInHosts = []
  const builtIn = { manifest: { id: 'voice', version: '1.0.0', name: 'Voice', description: '', defaultEnabled: true, secrets: ['elevenlabs'] }, setup: (host) => (builtInHosts.push(host), { handlers: {} }) }
  const { registry } = setup(t, [builtIn])
  const [voice] = builtInHosts
  voice.secret('elevenlabs').set('built-in-key')
  let installed
  assert.equal(registry.addInstalled({ manifest: manifest('elevenlabs', { secrets: ['elevenlabs'] }), setup: (host) => ((installed = host), { handlers: {} }) }), null)
  assert.equal(installed.secret('elevenlabs').get(), null, "the installed plugin's slot is its own, empty")
  installed.secret('elevenlabs').set('installed-key')
  assert.equal(installed.secret('elevenlabs').get(), 'installed-key')
  assert.equal(voice.secret('elevenlabs').get(), 'built-in-key', "the built-in's key is unchanged")
})

test("an installed plugin's secrets are the stored manifest's, not what its bundle claims", (t) => {
  const { registry } = setup(t)
  let host
  const bundleManifest = manifest('prapps', { secrets: ['linear'] })
  // The runtime hands the registry the store's manifest; the bundle's own claims are never read.
  assert.equal(registry.addInstalled({ manifest: manifest('prapps'), setup: (h) => ((host = h), { handlers: {}, manifest: bundleManifest }) }), null)
  assert.throws(() => host.secret('linear'), /plugin prapps has no secret named linear in its manifest/)
})

test("a removed plugin's old host cannot spawn a terminal or start a Global session", (t) => {
  const spawned = []
  const started = []
  const { registry } = setup(t, [], {
    terminals: () => ({ spawnPluginPty: (...a) => (spawned.push(a), 'pty-1'), killPluginPty: () => {}, killPluginPtys: () => {}, hasPluginPty: () => false }),
    sessionAccess: { worktreeSessions: () => [], agentTranscript: async () => null, startGlobalSession: (...a) => (started.push(a), { terminalId: 't1' }) }
  })
  let old
  assert.equal(registry.addInstalled({ manifest: manifest('prapps'), setup: (h) => ((old = h), { handlers: {} }) }), null)
  assert.equal(old.terminals.spawn('p1', { worktreeId: null }, () => {}), 'pty-1', 'works while it is installed')
  registry.removeInstalled('prapps')
  assert.throws(() => old.terminals.spawn('p1', { worktreeId: null }, () => {}), /plugin prapps was removed/)
  assert.throws(() => old.startGlobalSession('p1', {}), /plugin prapps was removed/)
  assert.equal(spawned.length, 1)
  assert.equal(started.length, 0)
})

test("host's project-setup methods: only in a project where the plugin is on; NOT_FOUND, NOT_CONFIGURED, removed", async (t) => {
  const asked = []
  const flowAccess = {
    projectFlow: (p) => (asked.push(['projectFlow', p]), { tasks: [] }),
    addQuickButton: async (p) => (asked.push(['addQuickButton', p]), { id: 'b' }),
    addAutomation: async (p) => (asked.push(['addAutomation', p]), { id: 'a' }),
    addSessionType: async (p) => (asked.push(['addSessionType', p]), { id: 's' }),
    addTask: async (p) => (asked.push(['addTask', p]), { id: 't' }),
    addWorkflow: async (p) => (asked.push(['addWorkflow', p]), { id: 'w', name: 'n', steps: 0, problems: [] })
  }
  const { registry } = setup(t, [], { flowAccess })
  let host
  assert.equal(registry.addInstalled({ manifest: manifest('prapps'), setup: (h) => ((host = h), { handlers: {} }) }), null)
  assert.deepEqual(host.projectFlow('p1'), { tasks: [] })
  assert.deepEqual(await host.addTask('p1', { title: 'x', details: '' }), { id: 't' })
  const off = (e) => e.code === 'BAD_REQUEST' && /prapps is turned off in this project/.test(e.message)
  assert.throws(() => host.projectFlow('p2'), off)
  for (const m of ['addQuickButton', 'addAutomation', 'addSessionType', 'addTask', 'addWorkflow']) await assert.rejects(host[m]('p2', {}), off)
  assert.throws(() => host.projectFlow('nope'), (e) => e.code === 'NOT_FOUND')
  assert.equal(asked.length, 2)
  registry.removeInstalled('prapps')
  assert.throws(() => host.projectFlow('p1'), /plugin prapps was removed/)

  const bare = setup(t).registry
  let bareHost
  bare.addInstalled({ manifest: manifest('prapps'), setup: (h) => ((bareHost = h), { handlers: {} }) })
  assert.throws(() => bareHost.projectFlow('p1'), (e) => e.code === 'NOT_CONFIGURED')
})
