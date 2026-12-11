// scripts/serverInstalledRuntimeEdges.test.mjs — installed feature plugins' server halves, edge cases
// (installable feature plugins 0a): a theme's change leaves feature plugins running, a failed plugin's
// removal clears it, start twice loads once, a refusal is logged once, one throw doesn't stop the rest.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInstalledPlugins } from '../server/src/plugins/installed.ts'
import { createInstalledRuntime } from '../server/src/plugins/installedRuntime.ts'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { isCoreMethod } from '../server/src/v2.ts'
import { checkPluginPackage } from '../src/shared/plugins/manifest.ts'
import { removeDir } from './testPlatform.mjs'

const MANIFEST = { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: 'Test envs.', type: 'feature', contract: 1 }
const serverJs = (answer, id = 'prapps') => `module.exports = { manifest: { id: ${JSON.stringify(id)} }, setup: () => ({ handlers: { ping: () => ${JSON.stringify(answer)} } }) }`
const pkg = (server, more = {}) => checkPluginPackage({ manifest: { ...MANIFEST, ...more }, ...(server ? { server } : { client: 'export default {}' }) }).package
const theme = (version = '1.0.0') => checkPluginPackage({ manifest: { ...MANIFEST, id: 'solarized', type: 'theme', version }, client: 'x' }).package

function setup(t, wrapStore = (s) => s) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-installed-runtime-edges-'))
  t.after(() => removeDir(dir))
  const warnings = []
  const warn = (m) => warnings.push(m)
  const store = createInstalledPlugins({ dir: join(dir, 'plugins-installed'), reserved: () => false, warn })
  const registry = createPluginRegistry({
    plugins: [],
    secretsFile: join(dir, 'secrets.json'),
    dataDir: dir,
    hub: { emit: () => 0, eventSubscriberCount: () => 0 },
    projects: { require: () => ({ settings: {} }), all: () => [] },
    isCoreMethod,
    coreToolNames: [],
    env: {},
    warn
  })
  const runtime = createInstalledRuntime({ store: wrapStore(store), registry, warn })
  t.after(() => {
    runtime.dispose()
    store.dispose()
    return registry.dispose()
  })
  return { dir, store, registry, runtime, warnings }
}
const ping = async (registry, id = 'prapps') => registry.handler(`${id}.ping`)?.({})

test("a theme's store change leaves a running feature plugin running", async (t) => {
  const s = setup(t)
  s.store.add(pkg(serverJs('one')))
  s.runtime.start()
  s.store.add(theme())
  s.store.add(theme('1.0.1'))
  s.store.remove('solarized')
  assert.equal(await ping(s.registry), 'one')
  assert.deepEqual(s.runtime.status().map((x) => [x.id, x.state]), [['prapps', 'running']])
})

test('removing a failed plugin clears it from status', (t) => {
  const s = setup(t)
  s.store.add(pkg(`throw new Error('kaput')`))
  s.runtime.start()
  assert.equal(s.runtime.status()[0].state, 'failed')
  s.store.remove('prapps')
  assert.deepEqual(s.runtime.status(), [])
  // Installed again with a good server.js: running, no stale reason.
  s.store.add(pkg(serverJs('back')))
  assert.deepEqual(s.runtime.status().map((x) => [x.state, x.reason]), [['running', undefined]])
})

test('start twice loads once', async (t) => {
  const s = setup(t)
  s.store.add(pkg(serverJs('one')))
  s.runtime.start()
  s.runtime.start()
  assert.equal(s.runtime.status()[0].state, 'running')
  assert.equal(await ping(s.registry), 'one')
  assert.ok(!s.warnings.some((w) => /another plugin has that id/.test(w)), s.warnings.join('\n'))
})

test('a registry refusal is logged once, as not running', (t) => {
  const s = setup(t)
  s.store.add(pkg(`module.exports = { manifest: { id: 'prapps' }, setup() { throw new Error('no key') } }`))
  s.runtime.start()
  const lines = s.warnings.filter((w) => /prapps/.test(w))
  assert.equal(lines.length, 1, lines.join('\n'))
  assert.match(lines[0], /installed plugin prapps not running: its setup failed: no key/)
})

test('a bundle with no manifest id is named null', (t) => {
  const s = setup(t)
  s.store.add(pkg(`module.exports = { manifest: {}, setup: () => ({ handlers: {} }) }`))
  s.runtime.start()
  const reason = s.runtime.status()[0].reason
  assert.ok(reason === undefined || !/undefined/.test(reason), reason)
})

test('one plugin that throws unexpectedly does not stop the others loading', async (t) => {
  const s = setup(t, (store) => ({
    list: () => store.list(),
    onChange: (fn) => store.onChange(fn),
    serverCode: (id) => {
      if (id === 'aaa') throw new Error('disk on fire')
      return store.serverCode(id)
    }
  }))
  s.store.add(pkg(serverJs('a', 'aaa'), { id: 'aaa' }))
  s.store.add(pkg(serverJs('one')))
  assert.doesNotThrow(() => s.runtime.start())
  assert.equal(await ping(s.registry), 'one')
  const byId = Object.fromEntries(s.runtime.status().map((x) => [x.id, x]))
  assert.equal(byId.aaa.state, 'failed')
  assert.match(byId.aaa.reason, /disk on fire/)
  assert.equal(byId.prapps.state, 'running')
})
