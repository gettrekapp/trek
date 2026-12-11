// scripts/serverInstalledFeaturePlugins.test.mjs — the installed store with feature plugins
// (installable feature plugins 0a): server.js stored and hashed, presence with both hashes,
// serverCode, requiresServer against the server's version, linked folders and their watch.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createInstalledPlugins } from '../server/src/plugins/installed.ts'
import { checkPluginPackage } from '../src/shared/plugins/manifest.ts'
import { removeDir } from './testPlatform.mjs'

const sha = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
const MANIFEST = { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: 'Test envs.', type: 'feature', contract: 1 }
const pkg = (more = {}, bundles = { server: 'module.exports = 1' }) => checkPluginPackage({ manifest: { ...MANIFEST, ...more }, ...bundles }).package

function setup(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'trek-installed-feature-'))
  t.after(() => removeDir(root))
  const dir = join(root, 'plugins-installed')
  const warnings = []
  const stores = []
  const make = () => {
    const store = createInstalledPlugins({ dir, reserved: () => false, warn: (m) => warnings.push(m), ...opts })
    stores.push(store)
    return store
  }
  t.after(() => stores.forEach((s) => s.dispose()))
  return { root, dir, warnings, make }
}

test('add writes server.js, lists both hashes, and serverCode hands the text out', (t) => {
  const s = setup(t)
  const store = s.make()
  const added = store.add(pkg({}, { server: 'module.exports = 1', client: 'export default {}' }))
  assert.equal(added.serverSha256, sha('module.exports = 1'))
  assert.equal(added.sha256, sha('export default {}'))
  assert.equal(readFileSync(join(s.dir, 'prapps', 'server.js'), 'utf8'), 'module.exports = 1')
  assert.deepEqual(store.presence(), [
    { id: 'prapps', version: '1.0.0', defaultEnabled: false, type: 'feature', name: 'PR Apps', description: 'Test envs.', contract: 1, sha256: added.sha256, clientSha256: added.sha256, serverSha256: added.serverSha256 }
  ])
  assert.deepEqual(store.serverCode('prapps'), { sha256: added.serverSha256, code: 'module.exports = 1' })
  assert.deepEqual(s.make().presence(), store.presence(), 'read back at start')
})

test('a server-only plugin has no client bundle and no sha256', (t) => {
  const s = setup(t)
  const store = s.make()
  store.add(pkg())
  assert.equal(existsSync(join(s.dir, 'prapps', 'client.js')), false)
  const [p] = store.presence()
  assert.equal(p.sha256, undefined)
  assert.equal(p.clientSha256, undefined)
  assert.equal(store.bundle('prapps'), undefined)
})

test('replacing a plugin with one without server.js removes the old server.js', (t) => {
  const s = setup(t)
  const store = s.make()
  store.add(pkg({}, { server: 's', client: 'c' }))
  store.add(pkg({ version: '1.0.1' }, { client: 'c' }))
  assert.equal(existsSync(join(s.dir, 'prapps', 'server.js')), false)
  assert.equal(store.serverCode('prapps'), undefined)
})

test('serverCode is undefined for an edited file until the scan has seen it', (t) => {
  const s = setup(t)
  const store = s.make()
  store.add(pkg())
  writeFileSync(join(s.dir, 'prapps', 'server.js'), 'module.exports = 2')
  assert.equal(store.serverCode('prapps'), undefined, 'not under the stale hash')
  store.rescan()
  assert.deepEqual(store.serverCode('prapps'), { sha256: sha('module.exports = 2'), code: 'module.exports = 2' })
})

test('requiresServer is held to the store\'s serverVersion: refused on add, skipped on a scan', (t) => {
  const s = setup(t, { serverVersion: '0.22.0' })
  const store = s.make()
  assert.throws(() => store.add(pkg({ requiresServer: '0.23.0' })), /needs trek-server 0\.23\.0 or newer/)
  mkdirSync(join(s.dir, 'prapps'), { recursive: true })
  writeFileSync(join(s.dir, 'prapps', 'manifest.json'), JSON.stringify({ ...MANIFEST, requiresServer: '0.23.0' }))
  writeFileSync(join(s.dir, 'prapps', 'server.js'), 's')
  store.rescan()
  assert.deepEqual(store.list(), [])
  assert.ok(s.warnings.some((w) => /prapps not listed: it needs trek-server 0\.23\.0/.test(w)), JSON.stringify(s.warnings))
})

test('a changed server.js is a change the listeners hear', (t) => {
  const s = setup(t)
  const store = s.make()
  store.add(pkg())
  const heard = []
  store.onChange((ids) => heard.push(ids))
  writeFileSync(join(s.dir, 'prapps', 'server.js'), 'module.exports = 3')
  store.rescan()
  assert.deepEqual(heard, [['prapps']])
})
