// scripts/pluginStreams.test.mjs: a built-in plugin's WebSocket streams, found through the registry at /<id>/<name>
// (iOS Simulator S1a). The registry is only ever built from BUILTIN_SERVER_PLUGINS, so streams are built-in only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { MCP_TOOLS } from '../server/src/mcp/tools.ts'
import { isCoreMethod } from '../server/src/v2.ts'
import { removeDir } from './testPlatform.mjs'

/** Projects by id with their settings and sessions; `require` throws NOT_FOUND like ProjectState's. */
function fakeProjects(projects) {
  return {
    require: (id) => {
      const p = projects[id]
      if (!p) throw Object.assign(new Error(`No project with id "${id}"`), { code: 'NOT_FOUND' })
      return p
    },
    all: () => Object.values(projects)
  }
}
const project = (id, plugins) => ({
  id,
  settings: plugins ? { plugins } : {},
  globalSessions: [{ id: 'g1' }],
  repositories: [{ worktrees: [{ id: 'w1', sessions: [{ id: 's1' }] }] }]
})

function fakeHub(subscribers = {}) {
  const emitted = []
  return {
    emitted,
    emit: (topic, event, payload) => {
      emitted.push([topic, event, payload])
      return subscribers[topic] ?? 0
    },
    eventSubscriberCount: (topic) => subscribers[topic] ?? 0
  }
}

const manifest = (id, more = {}) => ({ id, version: '1.0.0', name: id, description: '', defaultEnabled: true, ...more })

function setup(t, plugins, { projects = { p1: project('p1'), p2: project('p2', { echo: { enabled: false } }) }, hub = fakeHub(), platform, paths } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-plugins-'))
  t.after(() => removeDir(dir))
  const warnings = []
  const registry = createPluginRegistry({
    plugins,
    secretsFile: join(dir, 'secrets.json'),
    dataDir: join(dir, 'data'),
    hub,
    projects: fakeProjects(projects),
    isCoreMethod,
    coreToolNames: MCP_TOOLS.map((tool) => tool.name),
    env: { TREK_SERVER_ECHO_URL: 'http://127.0.0.1:9/x', TREK_SERVER_BAD_URL: 'https://example.com' },
    warn: (m) => warnings.push(m),
    ...(platform ? { platform } : {}),
    ...(paths ? { paths } : {})
  })
  return { dir, registry, warnings, hub }
}

test("a built-in plugin's stream is found at /<id>/<name>", (t) => {
  const seen = []
  const stream = (socket, ctx) => seen.push(ctx)
  const plugin = { manifest: manifest('sim'), setup: () => ({ handlers: {}, streams: { stream } }) }
  const { registry } = setup(t, [plugin])
  const handler = registry.stream('/sim/stream')
  assert.equal(handler, stream)
  handler({ send() {}, close() {}, onMessage() {}, onClose() {}, bufferedAmount: () => 0 }, { caller: 'c1', query: new URLSearchParams('projectId=p1') })
  assert.equal(seen[0].caller, 'c1')
  assert.equal(seen[0].query.get('projectId'), 'p1')
  assert.equal(registry.stream('/sim/nope'), undefined)
  assert.equal(registry.stream('/nope/stream'), undefined)
  assert.equal(registry.stream('/'), undefined)
  assert.equal(registry.stream('/sim/stream/extra'), undefined)
  assert.equal(registry.stream('/sim/toString'), undefined)
  assert.equal(registry.stream('/sim/stream/'), undefined)
  assert.equal(registry.stream('/sim/stream?x=1'), undefined)
})

test('a plugin with handlers but no streams serves no stream', (t) => {
  const plugin = { manifest: manifest('sim'), setup: () => ({ handlers: { 'sim.list': async () => [] } }) }
  const { registry } = setup(t, [plugin])
  assert.equal(registry.stream('/sim/stream'), undefined)
})
