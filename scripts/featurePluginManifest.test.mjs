// scripts/featurePluginManifest.test.mjs — installable feature plugins (0a): what checkPluginPackage
// keeps and refuses for `type: "feature"`, and the welcome's presence fields for them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkPluginPackage, parsePluginPresence, MAX_PLUGIN_SERVER_BYTES } from '../src/shared/plugins/manifest.ts'

const MANIFEST = { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: 'Test envs.', type: 'feature', contract: 1 }
const check = (pkg, opts) => checkPluginPackage(pkg, opts)
const problem = (pkg, opts) => check(pkg, opts).problem

test('a feature package with a server bundle only, a client bundle only, or both', () => {
  assert.deepEqual(check({ manifest: MANIFEST, server: 'module.exports = {}' }).package, {
    manifest: { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: 'Test envs.', defaultEnabled: false, type: 'feature', contract: 1 },
    server: 'module.exports = {}'
  })
  assert.deepEqual(check({ manifest: MANIFEST, client: 'export default {}' }).package.client, 'export default {}')
  const both = check({ manifest: MANIFEST, client: 'c', server: 's' }).package
  assert.equal(both.client, 'c')
  assert.equal(both.server, 's')
})

test('a feature package needs at least one bundle, and each that is given is a non-empty string', () => {
  assert.match(problem({ manifest: MANIFEST }), /client must be a non-empty string/)
  assert.match(problem({ manifest: MANIFEST, server: '' }), /server must be a non-empty string/)
  assert.match(problem({ manifest: MANIFEST, server: 5 }), /server must be a non-empty string/)
  assert.match(problem({ manifest: MANIFEST, client: '', server: 's' }), /client must be a non-empty string/)
})

test('a theme still needs its client bundle and may not carry a server bundle', () => {
  const theme = { ...MANIFEST, type: 'theme' }
  assert.match(problem({ manifest: theme, server: 's' }), /client must be a non-empty string/)
  assert.match(problem({ manifest: theme, client: 'c', server: 's' }), /a theme has no server bundle/)
})

test('type must be theme or feature', () => {
  assert.match(problem({ manifest: { ...MANIFEST, type: 'agent' }, server: 's' }), /type must be "theme" or "feature"/)
  assert.match(problem({ manifest: { ...MANIFEST, type: undefined }, server: 's' }), /type must be "theme" or "feature"/)
})

test('the server bundle is at most 5 MB', () => {
  assert.equal(MAX_PLUGIN_SERVER_BYTES, 5 * 1024 * 1024)
  assert.match(problem({ manifest: MANIFEST, server: 'x'.repeat(MAX_PLUGIN_SERVER_BYTES + 1) }), /the server bundle is larger than 5 MB/)
  assert.equal(problem({ manifest: MANIFEST, server: 'x'.repeat(MAX_PLUGIN_SERVER_BYTES) }), undefined)
})

test('a feature may declare secrets named after its id, and project settings of the kind string', () => {
  const pkg = check({ manifest: { ...MANIFEST, secrets: ['prapps', 'prapps-cookie'], projectSettings: { prappsHost: 'string' } }, server: 's' }).package
  assert.deepEqual(pkg.manifest.secrets, ['prapps', 'prapps-cookie'])
  assert.deepEqual(pkg.manifest.projectSettings, { prappsHost: 'string' })
  assert.match(problem({ manifest: { ...MANIFEST, secrets: ['linear'] }, server: 's' }), /secret "linear" must be the plugin's id or start with "prapps-"/)
  assert.match(problem({ manifest: { ...MANIFEST, secrets: 'prapps' }, server: 's' }), /secrets must be a list of at most 16 names/)
  assert.match(problem({ manifest: { ...MANIFEST, secrets: ['prapps-Cookie'] }, server: 's' }), /secret "prapps-Cookie"/)
  assert.match(problem({ manifest: { ...MANIFEST, projectSettings: { host: 'text' } }, server: 's' }), /project setting host must be of the kind "string"/)
  assert.match(problem({ manifest: { ...MANIFEST, projectSettings: { 'bad key': 'string' } }, server: 's' }), /project setting "bad key" must be a name/)
  assert.match(problem({ manifest: { ...MANIFEST, projectSettings: [] }, server: 's' }), /projectSettings must be an object/)
})

test('what only a built-in may declare is still refused for a feature', () => {
  for (const key of ['legacyCapability', 'legacyBuiltIn', 'repoSettings', 'branchSettings', 'platforms', 'required', 'coreBefore']) {
    assert.match(problem({ manifest: { ...MANIFEST, [key]: key === 'legacyBuiltIn' || key === 'required' ? true : 'x' }, server: 's' }), new RegExp(`cannot declare ${key}`))
  }
})

test('requiresServer: a semver, refused when the server is older', () => {
  const m = { ...MANIFEST, requiresServer: '0.23.0' }
  assert.equal(check({ manifest: m, server: 's' }).package.manifest.requiresServer, '0.23.0')
  assert.equal(problem({ manifest: m, server: 's' }, { serverVersion: '0.23.0' }), undefined)
  assert.equal(problem({ manifest: m, server: 's' }, { serverVersion: '1.0.0' }), undefined)
  assert.match(problem({ manifest: m, server: 's' }, { serverVersion: '0.22.0' }), /needs trek-server 0\.23\.0 or newer; this one is 0\.22\.0/)
  assert.match(problem({ manifest: { ...MANIFEST, requiresServer: 'soon' }, server: 's' }), /requiresServer must be a semver version/)
})

test('unknown manifest fields are dropped', () => {
  assert.equal(check({ manifest: { ...MANIFEST, extra: 1, defaultEnabled: true }, server: 's' }).package.manifest.extra, undefined)
  assert.equal(check({ manifest: { ...MANIFEST, defaultEnabled: true }, server: 's' }).package.manifest.defaultEnabled, false)
})

test('presence: a feature entry keeps its manifestSha256 only as 64 lowercase hex', () => {
  const m = 'd'.repeat(64)
  assert.equal(parsePluginPresence([{ id: 'prapps', version: '1.0.0', defaultEnabled: false, type: 'feature', manifestSha256: m }])[0].manifestSha256, m)
  for (const bad of ['D'.repeat(64), 'd'.repeat(63), 42]) {
    assert.equal(parsePluginPresence([{ id: 'prapps', version: '1.0.0', defaultEnabled: false, type: 'feature', manifestSha256: bad }])[0].manifestSha256, undefined)
  }
})

test('presence: a feature entry keeps its type and both hashes', () => {
  const a = 'a'.repeat(64)
  const b = 'b'.repeat(64)
  const [p] = parsePluginPresence([{ id: 'prapps', version: '1.0.0', defaultEnabled: false, type: 'feature', clientSha256: a, serverSha256: b, sha256: a }])
  assert.equal(p.type, 'feature')
  assert.equal(p.clientSha256, a)
  assert.equal(p.serverSha256, b)
  const [q] = parsePluginPresence([{ id: 'x', version: '1.0.0', defaultEnabled: false, type: 'feature', serverSha256: 'nothex' }])
  assert.equal(q.serverSha256, undefined)
})
