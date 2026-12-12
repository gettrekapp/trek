// scripts/serverInstalledFeaturePlugins.test.mjs — the installed store with feature plugins
// (installable feature plugins 0a): server.js stored and hashed, presence with both hashes,
// serverCode, requiresServer against the server's version, linked folders and their watch.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createInstalledPlugins } from '../server/src/plugins/installed.ts'
import { checkPluginPackage, MAX_PLUGIN_CLIENT_BYTES, MAX_PLUGIN_SERVER_BYTES, MAX_PLUGIN_MANIFEST_BYTES } from '../src/shared/plugins/manifest.ts'
import { readPluginSource, parsePluginPackageText, MAX_PACKAGE_BYTES } from '../server/src/plugins/source.ts'
import { posixOnly, removeDir } from './testPlatform.mjs'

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
    { id: 'prapps', version: '1.0.0', defaultEnabled: false, type: 'feature', name: 'PR Apps', description: 'Test envs.', contract: 1, sha256: added.sha256, clientSha256: added.sha256, serverSha256: added.serverSha256, manifestSha256: sha(JSON.stringify(added.manifest)) }
  ])
  assert.deepEqual(store.serverCode('prapps'), { sha256: added.serverSha256, code: 'module.exports = 1' })
  assert.deepEqual(s.make().presence(), store.presence(), 'read back at start')
})

test('a feature presence carries its stored manifest\'s hash: a manifest-only change lists another; a theme has none', (t) => {
  const a = setup(t).make()
  const b = setup(t).make()
  const bundles = { server: 'module.exports = 1', client: 'export default {}' }
  const one = a.add(pkg({ projectSettings: { region: 'string' } }, bundles))
  b.add(pkg({ projectSettings: { zone: 'string' } }, bundles))
  const [pa] = a.presence()
  const [pb] = b.presence()
  assert.match(pa.manifestSha256, /^[0-9a-f]{64}$/)
  assert.equal(pa.manifestSha256, sha(JSON.stringify(one.manifest)))
  assert.equal(pa.clientSha256, pb.clientSha256)
  assert.equal(pa.serverSha256, pb.serverSha256)
  assert.notEqual(pa.manifestSha256, pb.manifestSha256)
  const themes = setup(t).make()
  themes.add(checkPluginPackage({ manifest: { ...MANIFEST, id: 'dusk', type: 'theme' }, client: 'export default {}' }).package)
  assert.equal(themes.presence()[0].manifestSha256, undefined)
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

test('a serverVersion of 0.0.0 (a build that cannot tell its version) leaves requiresServer unchecked', (t) => {
  const s = setup(t, { serverVersion: '0.0.0' })
  const store = s.make()
  store.add(pkg({ requiresServer: '9.0.0' }))
  assert.deepEqual(store.list().map((p) => p.manifest.id), ['prapps'])
  store.rescan()
  assert.deepEqual(store.list().map((p) => p.manifest.id), ['prapps'])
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

test('a folder source with server.js only, and with both bundles', async (t) => {
  const s = setup(t)
  const folder = join(s.root, 'src')
  mkdirSync(folder)
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify(MANIFEST))
  writeFileSync(join(folder, 'server.js'), 'module.exports = 1')
  const serverOnly = await readPluginSource(folder, fetch)
  assert.equal(serverOnly.server, 'module.exports = 1')
  assert.equal(serverOnly.client, undefined)
  writeFileSync(join(folder, 'client.js'), 'export default {}')
  const both = await readPluginSource(folder, fetch)
  assert.equal(both.client, 'export default {}')
})

test('a .trekplugin text with a server bundle; the package limit allows both bundles', () => {
  const parsed = parsePluginPackageText(JSON.stringify({ manifest: MANIFEST, server: 'module.exports = 1' }))
  assert.equal(parsed.server, 'module.exports = 1')
  assert.equal(MAX_PACKAGE_BYTES, 6 * (MAX_PLUGIN_CLIENT_BYTES + MAX_PLUGIN_SERVER_BYTES) + MAX_PLUGIN_MANIFEST_BYTES + 1024)
})

/** A plugin's source folder, as a developer keeps it. */
function sourceFolder(root, manifest = MANIFEST, server = 'module.exports = 1') {
  const folder = join(root, `src-${Math.random().toString(36).slice(2)}`)
  mkdirSync(folder)
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify(manifest))
  writeFileSync(join(folder, 'server.js'), server)
  return folder
}

test('a linked manifest.json that gains a secret, same version, is a change the listeners hear', (t) => {
  const s = setup(t)
  const store = s.make()
  const folder = sourceFolder(s.root)
  store.link('prapps', folder)
  const heard = []
  store.onChange((ids) => heard.push(ids))
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ ...MANIFEST, secrets: ['prapps'] }))
  assert.equal(store.rescan(), true)
  assert.deepEqual(heard, [['prapps']])
  assert.deepEqual(store.list()[0].manifest.secrets, ['prapps'])
})

test('add of the same version with other projectSettings is a change the listeners hear', (t) => {
  const s = setup(t)
  const store = s.make()
  store.add(pkg({ projectSettings: { prappsUrl: 'string' } }))
  const heard = []
  store.onChange((ids) => heard.push(ids))
  store.add(pkg({ projectSettings: { prappsHost: 'string' } }))
  assert.deepEqual(heard, [['prapps']])
})

test('link records the folder; the plugin is read from there and marked linked', (t) => {
  const s = setup(t)
  const store = s.make()
  const folder = sourceFolder(s.root)
  const linked = store.link('prapps', folder)
  assert.equal(linked.linked, folder)
  assert.deepEqual(JSON.parse(readFileSync(join(s.dir, 'prapps', 'link.json'), 'utf8')), { folder })
  assert.equal(existsSync(join(s.dir, 'prapps', 'server.js')), false, 'nothing copied')
  assert.deepEqual(store.serverCode('prapps'), { sha256: sha('module.exports = 1'), code: 'module.exports = 1' })
  assert.equal(s.make().list()[0].linked, folder, 'read back at start')
})

test('link refuses a folder that is not a plugin of that id, and a relative folder', (t) => {
  const s = setup(t)
  const store = s.make()
  assert.throws(() => store.link('other', sourceFolder(s.root)), /manifest's id \(prapps\) is not other/)
  assert.throws(() => store.link('prapps', 'relative/path'), /not an absolute folder/)
  assert.deepEqual(store.list(), [])
  assert.equal(existsSync(join(s.dir, 'other')), false, 'nothing left behind')
})

test('link refuses a folder inside the store, and the installed plugin stays', (t) => {
  const s = setup(t)
  const store = s.make()
  store.add(pkg({}, { server: 'module.exports = 1' }))
  assert.throws(() => store.link('prapps', join(s.dir, 'prapps')), /inside the installed plugins folder/)
  assert.throws(() => store.link('prapps', s.dir), /inside the installed plugins folder/)
  assert.equal(store.list().length, 1)
  assert.equal(readFileSync(join(s.dir, 'prapps', 'server.js'), 'utf8'), 'module.exports = 1')
})

test('link stores the resolved folder', (t) => {
  const s = setup(t)
  const store = s.make()
  const folder = sourceFolder(s.root)
  const linked = store.link('prapps', folder + '/')
  assert.equal(linked.linked, folder)
  assert.deepEqual(JSON.parse(readFileSync(join(s.dir, 'prapps', 'link.json'), 'utf8')), { folder })
})

test('removing a linked plugin leaves its folder', (t) => {
  const s = setup(t)
  const store = s.make()
  const folder = sourceFolder(s.root)
  store.link('prapps', folder)
  assert.equal(store.remove('prapps'), true)
  assert.ok(existsSync(join(folder, 'server.js')))
})

test('a watched store hears an edit in a linked folder', async (t) => {
  const s = setup(t, { settleMs: 50, rescanMs: 1000 })
  const store = s.make()
  const folder = sourceFolder(s.root)
  store.link('prapps', folder)
  store.watch()
  const heard = []
  store.onChange((ids) => heard.push(ids))
  await sleep(200)
  writeFileSync(join(folder, 'server.js'), 'module.exports = 2')
  for (let i = 0; i < 50 && heard.length === 0; i++) await sleep(100)
  assert.deepEqual(heard.at(-1), ['prapps'])
  assert.equal(store.list()[0].serverSha256, sha('module.exports = 2'))
})

test('a folder source whose server.js is a dangling link is refused, not read as absent', { skip: posixOnly('symlinks need no privilege') }, async (t) => {
  const s = setup(t)
  const folder = sourceFolder(s.root)
  rmSync(join(folder, 'server.js'))
  symlinkSync(join(s.root, 'nowhere.js'), join(folder, 'server.js'))
  await assert.rejects(readPluginSource(folder, fetch), /cannot be read/)
})

test('bundle carries the checked manifest beside the client bundle', (t) => {
  const s = setup(t)
  const store = s.make()
  store.add(pkg({ projectSettings: { prappsUrl: 'string' } }, { client: 'export default {}' }))
  const bundle = store.bundle('prapps')
  assert.equal(typeof bundle.client, 'string')
  assert.match(bundle.sha256, /^[0-9a-f]{64}$/)
  assert.equal(bundle.manifest.id, 'prapps')
  assert.equal(bundle.manifest.type, 'feature')
  assert.deepEqual(bundle.manifest.projectSettings, { prappsUrl: 'string' })
  assert.equal(bundle.manifest.defaultEnabled, false)
})
