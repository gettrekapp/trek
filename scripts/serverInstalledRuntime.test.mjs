// scripts/serverInstalledRuntime.test.mjs — installed feature plugins' server halves (installable
// feature plugins 0a): loaded at start, reloaded on a change, removed, failed with a reason, retried.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInstalledPlugins } from '../server/src/plugins/installed.ts'
import { createInstalledRuntime } from '../server/src/plugins/installedRuntime.ts'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { isCoreMethod } from '../server/src/v2.ts'
import { checkPluginPackage } from '../src/shared/plugins/manifest.ts'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { ProjectStore } from '../server/src/projects/store.ts'
import { startServer } from '../server/src/server.ts'
import { addToken } from '../server/src/tokens.ts'
import { removeDir, removeDirWhenFree } from './testPlatform.mjs'

const MANIFEST = { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: 'Test envs.', type: 'feature', contract: 1 }
/** A server.js whose ping answers `answer`. */
const serverJs = (answer, id = 'prapps') => `module.exports = { manifest: { id: ${JSON.stringify(id)} }, setup: () => ({ handlers: { ping: () => ${JSON.stringify(answer)} } }) }`
const pkg = (server, more = {}) => checkPluginPackage({ manifest: { ...MANIFEST, ...more }, ...(server ? { server } : { client: 'export default {}' }) }).package

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-installed-runtime-'))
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
  const changed = []
  const runtime = createInstalledRuntime({ store, registry, warn, changed: (id) => changed.push(id) })
  t.after(() => {
    runtime.dispose()
    store.dispose()
    return registry.dispose()
  })
  return { dir, store, registry, runtime, warnings, changed }
}
const ping = async (registry) => registry.handler('prapps.ping')?.({})

test('start loads what is installed; a change reloads; a removal unloads', async (t) => {
  const s = setup(t)
  s.store.add(pkg(serverJs('one')))
  s.runtime.start()
  assert.equal(await ping(s.registry), 'one')
  assert.deepEqual(s.runtime.status(), [{ id: 'prapps', version: '1.0.0', state: 'running', linked: false, serverSha256: s.store.list()[0].serverSha256 }])

  s.store.add(pkg(serverJs('two'), { version: '1.0.1' }))
  assert.equal(await ping(s.registry), 'two', 'the store change reloaded it')

  s.store.remove('prapps')
  assert.equal(s.registry.handler('prapps.ping'), undefined)
  assert.deepEqual(s.runtime.status(), [])
})

test('a plugin that fails to load is failed with the reason, and the old one is not kept', async (t) => {
  const s = setup(t)
  s.store.add(pkg(serverJs('one')))
  s.runtime.start()
  s.store.add(pkg(`throw new Error('kaput')`, { version: '1.0.1' }))
  assert.equal(s.registry.handler('prapps.ping'), undefined)
  const [status] = s.runtime.status()
  assert.equal(status.state, 'failed')
  assert.match(status.reason, /its server\.js failed when loaded: kaput/)
  assert.ok(s.warnings.some((w) => /installed plugin prapps not running: .*kaput/.test(w)))
})

test('a server.js for another id is refused', (t) => {
  const s = setup(t)
  s.store.add(pkg(serverJs('x', 'other')))
  s.runtime.start()
  assert.match(s.runtime.status()[0].reason, /its server\.js is the plugin "other", not prapps/)
})

test('a registry refusal is the reason', (t) => {
  const s = setup(t)
  s.store.add(pkg(`module.exports = { manifest: { id: 'prapps' }, setup() { throw new Error('no key') } }`))
  s.runtime.start()
  assert.match(s.runtime.status()[0].reason, /its setup failed: no key/)
})

test('client-only and theme plugins are listed with their state and never loaded', (t) => {
  const s = setup(t)
  s.store.add(pkg(undefined))
  s.store.add(checkPluginPackage({ manifest: { ...MANIFEST, id: 'solarized', type: 'theme' }, client: 'x' }).package)
  s.runtime.start()
  assert.deepEqual(s.runtime.status().map((x) => [x.id, x.state]), [['prapps', 'clientOnly'], ['solarized', 'theme']])
})

test('retry loads a failed plugin again, and says so', async (t) => {
  const s = setup(t)
  // A setup that fails until something outside the file is ready (as one that needs a key would).
  t.after(() => delete globalThis.__prappsReady)
  s.store.add(pkg(`module.exports = { manifest: { id: 'prapps' }, setup() { if (!globalThis.__prappsReady) throw new Error('not ready'); return { handlers: { ping: () => 'ready' } } } }`))
  s.runtime.start()
  assert.equal(s.runtime.status()[0].state, 'failed')
  assert.match(s.runtime.status()[0].reason, /not ready/)
  globalThis.__prappsReady = true
  const again = s.runtime.retry('prapps')
  assert.equal(again.state, 'running')
  assert.equal(again.reason, undefined)
  assert.equal(await ping(s.registry), 'ready')
  assert.deepEqual(s.changed, ['prapps'])
  assert.throws(() => s.runtime.retry('nope'), (err) => err.code === 'NOT_FOUND')
})

const WAIT_MS = 10_000

async function wireServer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-installed-wire-'))
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [] })
  const config = new ConfigStore(configPath)
  let token = ''
  config.update((c) => { token = addToken(c, 'test') })
  const files = new ProjectStore(join(dir, 'projects'))
  const trek = startServer(
    config,
    '1.0.0',
    { create: (hub, onSummariesChange) => new ProjectState({ hub, store: files, onSummariesChange }, files.loadAll()), store: files },
    { sweepStaleMoves: false, plugins: { list: [], secretsFile: join(dir, 'secrets.json'), dataDir: dir, env: {} } }
  )
  const sockets = []
  t.after(async () => {
    for (const ws of sockets) ws.close()
    await trek.shutdown('test over')
    trek.httpServer.closeAllConnections()
    trek.sessions.terminals.forceKillAll()
    config.close()
    files.close()
    await removeDirWhenFree(dir)
  })
  await new Promise((done, reject) => {
    trek.httpServer.once('error', reject)
    trek.httpServer.listen(0, '127.0.0.1', done)
  })
  const ws = new WebSocket(`ws://127.0.0.1:${trek.httpServer.address().port}`)
  sockets.push(ws)
  const frames = []
  const waiters = new Set()
  ws.addEventListener('message', (e) => {
    frames.push(JSON.parse(String(e.data)))
    for (const w of waiters) w()
  })
  await new Promise((done) => ws.addEventListener('open', done))
  const frame = (pred, what) =>
    new Promise((done, reject) => {
      const look = () => {
        const f = frames.find(pred)
        if (!f) return
        clearTimeout(timer)
        waiters.delete(look)
        done(f)
      }
      const timer = setTimeout(() => reject(new Error(`no ${what}; got ${JSON.stringify(frames)}`)), WAIT_MS)
      waiters.add(look)
      look()
    })
  ws.send(JSON.stringify({ type: 'hello', protocolVersion: 2, client: 'test', clientVersion: '0', token }))
  await frame((f) => f.type === 'welcome', 'welcome')
  let next = 1
  const request = (method, params = {}) => {
    const id = next++
    ws.send(JSON.stringify({ type: 'req', id, method, params }))
    return frame((f) => f.type === 'res' && f.id === id, method)
  }
  return { request, frames, frame }
}

test('on the wire: installing a feature plugin runs its server half; status and retry answer', async (t) => {
  const s = await wireServer(t)
  const text = JSON.stringify({ manifest: MANIFEST, server: serverJs('pong') })
  const installed = await s.request('plugins.install', { package: text })
  assert.equal(installed.ok, true, JSON.stringify(installed))
  assert.equal(installed.result.type, 'feature')
  assert.match(installed.result.serverSha256, /^[0-9a-f]{64}$/)

  const ping = await s.request('prapps.ping')
  assert.deepEqual(ping.result, 'pong')

  const status = await s.request('plugins.status')
  assert.deepEqual(status.result.plugins.map((p) => [p.id, p.state]), [['prapps', 'running']])

  const retried = await s.request('plugins.retry', { id: 'prapps' })
  assert.equal(retried.result.state, 'running')
  await s.frame((f) => f.type === 'event' && f.event === 'plugins.changed' && f.payload.id === 'prapps', 'plugins.changed')

  assert.equal((await s.request('plugins.retry', { id: 'nope' })).error.code, 'NOT_FOUND')

  assert.equal((await s.request('plugins.remove', { id: 'prapps' })).ok, true)
  assert.equal((await s.request('prapps.ping')).ok, false, 'its methods are gone')
})
