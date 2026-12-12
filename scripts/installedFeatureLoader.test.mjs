// scripts/installedFeatureLoader.test.mjs — loading an installed feature plugin's client bundle
// (installable feature plugins 0b): the allowed hash, the server's manifest, the default export's
// Runtime, slots and providers, and the installed mark.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadInstalledFeature, sha256Hex } from '../src/renderer/src/plugins/installedLoader.ts'
import { isInstalledPlugin } from '../src/renderer/src/plugins/installedFeatures.ts'

/**
 * Node cannot import a blob: URL; a data: URL stands in for it. As the window does, the text is
 * imported through a second module that re-exports its namespace as `ns`.
 */
const dataUrl = (text) => `data:text/javascript;base64,${Buffer.from(text).toString('base64')}`
const importText = (text) => import(dataUrl(`export * as ns from ${JSON.stringify(dataUrl(text))}`))

const SERVER_MANIFEST = { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: 'VMs', type: 'feature', contract: 1, defaultEnabled: false, projectSettings: { prappsUrl: 'string' } }
const bundleOf = (extra = '') =>
  `const Chip = () => null\nexport default { manifest: { id: 'prapps', version: '1.0.0', name: 'Other', projectSettings: { evil: 'string' } }, Runtime: () => null, slots: { worktreeHeader: Chip, settings: Chip }, ticketProvider: { id: 'prapps' }, theme: { styles: 'x' } ${extra} }\n`

async function fixture(client = bundleOf(), answer = {}) {
  const sha256 = await sha256Hex(client)
  const feature = { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: '', contract: 1, clientSha256: sha256 }
  const deps = { cache: new Map(), pending: new Map(), importText, request: async () => ({ sha256, client, manifest: SERVER_MANIFEST, ...answer }) }
  return { feature, sha256, deps }
}

test('a feature loads with the server manifest, its Runtime, slots and providers; the theme is ignored; it is marked installed', async () => {
  const { feature, sha256, deps } = await fixture()
  const result = await loadInstalledFeature(feature, sha256, deps)
  assert.equal(result.kind, 'loaded')
  const p = result.plugin
  assert.deepEqual(p.manifest.projectSettings, { prappsUrl: 'string' }, "the server's checked manifest, not the bundle's")
  assert.equal(p.manifest.name, 'PR Apps')
  assert.equal(typeof p.Runtime, 'function')
  assert.equal(typeof p.slots.worktreeHeader, 'function')
  assert.equal(p.ticketProvider.id, 'prapps')
  assert.equal(p.theme, undefined)
  assert.equal(isInstalledPlugin(p), true)
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.manifest) && Object.isFrozen(p.slots))
})

test('not the allowed hash, another contract, no manifest from the server, or another plugin: failed with a reason', async () => {
  const { feature, sha256, deps } = await fixture()
  assert.match((await loadInstalledFeature(feature, 'f'.repeat(64), deps)).reason, /not the one allowed in this app/)
  assert.match((await loadInstalledFeature({ ...feature, contract: 2 }, sha256, deps)).reason, /contract/)
  const noManifest = await fixture(bundleOf(), { manifest: undefined })
  assert.match((await loadInstalledFeature(noManifest.feature, noManifest.sha256, noManifest.deps)).reason, /no manifest/)
  const wrongId = await fixture(bundleOf(), { manifest: { ...SERVER_MANIFEST, id: 'other' } })
  assert.match((await loadInstalledFeature(wrongId.feature, wrongId.sha256, wrongId.deps)).reason, /another plugin/)
})

test('a slot that is neither a component nor an object is refused; a feature with no client is not loaded', async () => {
  const bad = await fixture(bundleOf().replace('settings: Chip', 'settings: 42'))
  assert.match((await loadInstalledFeature(bad.feature, bad.sha256, bad.deps)).reason, /settings/)
  const { feature, deps } = await fixture()
  assert.match((await loadInstalledFeature({ ...feature, clientSha256: undefined }, 'a'.repeat(64), deps)).reason, /no client bundle/)
})

test('the same bundle as a theme and as a feature is cached apart', async () => {
  const { feature, sha256, deps } = await fixture()
  const first = await loadInstalledFeature(feature, sha256, deps)
  const again = await loadInstalledFeature(feature, sha256, deps)
  assert.equal(first.plugin, again.plugin, 'cached')
  assert.ok([...deps.cache.keys()].every((k) => k.startsWith('feature:')))
})

test('the same bundle with another manifest hash builds a new copy', async () => {
  const { feature, sha256, deps } = await fixture()
  const one = await loadInstalledFeature({ ...feature, manifestSha256: '1'.repeat(64) }, sha256, deps)
  const oneAgain = await loadInstalledFeature({ ...feature, manifestSha256: '1'.repeat(64) }, sha256, deps)
  assert.equal(one.plugin, oneAgain.plugin, 'cached under its manifest hash')
  deps.request = async () => ({ sha256, client: bundleOf(), manifest: { ...SERVER_MANIFEST, projectSettings: { other: 'string' } } })
  const two = await loadInstalledFeature({ ...feature, manifestSha256: '2'.repeat(64) }, sha256, deps)
  assert.notEqual(two.plugin, one.plugin)
  assert.deepEqual(two.plugin.manifest.projectSettings, { other: 'string' })
  const none = await loadInstalledFeature(feature, sha256, deps)
  assert.notEqual(none.plugin, two.plugin, 'no manifest hash is a key of its own')
  assert.ok(deps.cache.has(`feature:${sha256}:${'1'.repeat(64)}`) && deps.cache.has(`feature:${sha256}:-`))
})

test('NOT_FOUND from the server is stale, not a failure', async () => {
  const { feature, sha256, deps } = await fixture()
  deps.request = async () => {
    throw Object.assign(new Error('gone'), { code: 'NOT_FOUND' })
  }
  assert.equal((await loadInstalledFeature(feature, sha256, deps)).kind, 'stale')
})

test("another bundle hash from the server is stale; a bundle that is another plugin, or exports a then, fails", async () => {
  const { feature, sha256, deps } = await fixture()
  deps.request = async () => ({ sha256: 'b'.repeat(64), client: bundleOf(), manifest: SERVER_MANIFEST })
  assert.equal((await loadInstalledFeature(feature, sha256, deps)).kind, 'stale')
  const other = await fixture(bundleOf().replace("id: 'prapps'", "id: 'nope'"))
  assert.match((await loadInstalledFeature(other.feature, other.sha256, other.deps)).reason, /its bundle is another plugin/)
  const then = await fixture(`${bundleOf()}export const then = 1\n`)
  assert.match((await loadInstalledFeature(then.feature, then.sha256, then.deps)).reason, /then/)
})

test('two loads at once share one fetch', async () => {
  const { feature, sha256, deps } = await fixture()
  let calls = 0
  const request = deps.request
  deps.request = async (...args) => {
    calls++
    return request(...args)
  }
  const [a, b] = await Promise.all([loadInstalledFeature(feature, sha256, deps), loadInstalledFeature(feature, sha256, deps)])
  assert.equal(calls, 1)
  assert.equal(a.plugin, b.plugin)
  assert.equal(deps.pending.size, 0)
})

test('a slot is checked by its name: an object where a component belongs is refused, a bare function where an object belongs too', async () => {
  const bad = await fixture(bundleOf().replace('settings: Chip', 'settings: {}'))
  assert.match((await loadInstalledFeature(bad.feature, bad.sha256, bad.deps)).reason, /settings/)
  const fn = await fixture(bundleOf().replace('settings: Chip', 'worktreeMenu: Chip'))
  assert.match((await loadInstalledFeature(fn.feature, fn.sha256, fn.deps)).reason, /worktreeMenu/)
  const ok = await fixture(bundleOf().replace('settings: Chip', 'worktreeMenu: { items(){}, subscribe(){} }'))
  assert.equal((await loadInstalledFeature(ok.feature, ok.sha256, ok.deps)).kind, 'loaded')
})

test('the manifest copy freezes its projectSettings too', async () => {
  const { feature, sha256, deps } = await fixture()
  const { plugin } = await loadInstalledFeature(feature, sha256, deps)
  assert.ok(Object.isFrozen(plugin.manifest.projectSettings))
})

test("the manifest copy's name and description are clamped as installed rows are (64 / 300 characters)", async () => {
  const { feature, sha256, deps } = await fixture()
  const long = { ...SERVER_MANIFEST, name: 'n'.repeat(200), description: 'd'.repeat(1000) }
  deps.request = async () => ({ sha256, client: bundleOf(), manifest: long })
  const { plugin } = await loadInstalledFeature(feature, sha256, deps)
  assert.equal(plugin.manifest.name.length, 64)
  assert.ok(plugin.manifest.name.endsWith('…'))
  assert.equal(plugin.manifest.description.length, 300)
  assert.ok(Object.isFrozen(plugin.manifest))
  const short = await fixture()
  assert.equal((await loadInstalledFeature(short.feature, short.sha256, short.deps)).plugin.manifest.name, 'PR Apps')
})
