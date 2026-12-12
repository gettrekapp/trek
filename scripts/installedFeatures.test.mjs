// scripts/installedFeatures.test.mjs — installed feature plugins in a window (installable feature
// plugins 0b): which the server lists, whether this app allows each, and their on/off status.
import test from 'node:test'
import assert from 'node:assert/strict'
import { allowConfirm, featureAllowance, installedFeatures, isInstalledPlugin, markInstalled } from '../src/renderer/src/plugins/installedFeatures.ts'
import { clientPluginStatus, installedFeatureStatus } from '../src/renderer/src/plugins/presence.ts'
import { activePrProviders } from '../src/renderer/src/plugins/prProviders.ts'
import { activeTicketProviders } from '../src/renderer/src/plugins/ticketProviders.ts'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const S = 'c'.repeat(64)
const feature = (over = {}) => ({ id: 'prapps', version: '1.0.0', defaultEnabled: false, type: 'feature', name: 'PR Apps', description: 'Test VMs', contract: 1, sha256: A, clientSha256: A, serverSha256: S, ...over })

test('installedFeatures: the listed feature plugins, in order; themes and built-ins left out; text clamped', () => {
  const list = installedFeatures([
    { id: 'voice', version: '1', defaultEnabled: true },
    { id: 'nord', version: '1', defaultEnabled: false, type: 'theme', sha256: A },
    feature(),
    feature({ id: 'srv', sha256: undefined, clientSha256: undefined, name: 'x'.repeat(200) })
  ])
  assert.deepEqual(list.map((f) => f.id), ['prapps', 'srv'])
  assert.equal(list[0].clientSha256, A)
  assert.equal(list[0].serverSha256, S)
  assert.equal(list[1].clientSha256, undefined)
  assert.equal(list[1].name.length, 64)
  assert.deepEqual(installedFeatures(undefined), [])
})

test('installedFeatures: a feature keeps its manifestSha256 from presence', () => {
  const M = 'd'.repeat(64)
  const [withHash, without] = installedFeatures([feature({ manifestSha256: M }), feature({ id: 'old' })])
  assert.equal(withHash.manifestSha256, M)
  assert.equal(without.manifestSha256, undefined)
  assert.equal('manifestSha256' in without, false)
})

test('featureAllowance: no client needs none; allowed by its exact hash; another stored hash is updated', () => {
  const [f] = installedFeatures([feature()])
  const [serverOnly] = installedFeatures([feature({ sha256: undefined, clientSha256: undefined })])
  assert.equal(featureAllowance(serverOnly, undefined), 'noClient')
  assert.equal(featureAllowance(f, undefined), 'notAllowed')
  assert.equal(featureAllowance(f, A), 'allowed')
  assert.equal(featureAllowance(f, B), 'updated')
})

test('markInstalled / isInstalledPlugin: only marked objects', () => {
  const p = { manifest: { id: 'x' } }
  assert.equal(isInstalledPlugin(p), false)
  markInstalled(p)
  assert.equal(isInstalledPlugin(p), true)
  assert.equal(isInstalledPlugin({ manifest: { id: 'x' } }), false)
})

test('clientPluginStatus: an installed feature is on or off by the project setting (default off), missing once unlisted', () => {
  const plugin = { manifest: { id: 'prapps', version: '1.0.0', name: 'PR Apps', description: '', defaultEnabled: false } }
  markInstalled(plugin)
  const welcome = { plugins: [feature()], capabilities: [] }
  assert.equal(clientPluginStatus(plugin, welcome, undefined), 'off')
  assert.equal(clientPluginStatus(plugin, welcome, { prapps: { enabled: true } }), 'on')
  assert.equal(clientPluginStatus(plugin, { plugins: [], capabilities: [] }, { prapps: { enabled: true } }), 'missing')
  assert.equal(clientPluginStatus(plugin, undefined, undefined), 'unknown')
  // A built-in with the same id is not taken for the installed one, nor the other way round.
  const builtin = { manifest: { id: 'prapps', version: '1', name: 'B', description: '', defaultEnabled: true } }
  assert.equal(clientPluginStatus(builtin, welcome, undefined), 'missing')
})

test('allowConfirm: names the plugin, its version and the bundle hash, and says it runs code in this app', () => {
  const [f] = installedFeatures([feature()])
  const prompt = allowConfirm(f, 'Build box')
  assert.equal(prompt.title, 'Allow plugin')
  assert.match(prompt.message, /PR Apps/)
  assert.match(prompt.message, /1\.0\.0/)
  assert.match(prompt.detail, new RegExp(A))
  assert.match(prompt.detail, /runs code inside this app/)
  assert.match(prompt.detail, /Build box/)
  assert.equal(prompt.confirmLabel, 'Allow')
  assert.equal(prompt.defaultCancel, true)
})

test("an installed feature's PR and ticket providers count where it is on", () => {
  const plugin = { manifest: { id: 'prapps', version: '1.0.0', name: 'P', description: '', defaultEnabled: false }, prProvider: { id: 'prapps' }, ticketProvider: { id: 'prapps' } }
  markInstalled(plugin)
  const welcome = { plugins: [feature()], capabilities: [] }
  assert.deepEqual(activePrProviders([plugin], welcome, undefined), [])
  assert.deepEqual(activePrProviders([plugin], welcome, { prapps: { enabled: true } }).map((p) => p.id), ['prapps'])
  assert.deepEqual(activeTicketProviders([plugin], welcome, { prapps: { enabled: true } }).map((p) => p.id), ['prapps'])
})

test('installedFeatureStatus: a listed feature is on or off by the project setting (default off); unlisted missing; no welcome unknown', () => {
  const welcome = { plugins: [feature()], capabilities: [] }
  assert.equal(installedFeatureStatus('prapps', welcome, undefined), 'off')
  assert.equal(installedFeatureStatus('prapps', welcome, { prapps: { enabled: true } }), 'on')
  assert.equal(installedFeatureStatus('prapps', welcome, { prapps: { enabled: false } }), 'off')
  assert.equal(installedFeatureStatus('prapps', { plugins: [], capabilities: [] }, { prapps: { enabled: true } }), 'missing')
  assert.equal(installedFeatureStatus('prapps', { capabilities: [] }, undefined), 'missing')
  assert.equal(installedFeatureStatus('prapps', undefined, undefined), 'unknown')
  // A built-in's entry of the same id is not a feature's.
  assert.equal(installedFeatureStatus('prapps', { plugins: [{ id: 'prapps', version: '1', defaultEnabled: true }], capabilities: [] }, undefined), 'missing')
  // A server-only feature (no client hash) has a status too.
  assert.equal(installedFeatureStatus('srv', { plugins: [feature({ id: 'srv', sha256: undefined, clientSha256: undefined })] }, { srv: { enabled: true } }), 'on')
})

test("installedFeatures: a feature with a built-in client plugin's id is left out where the built-in ids are given", () => {
  const presence = [feature(), feature({ id: 'voice' })]
  assert.deepEqual(installedFeatures(presence).map((f) => f.id), ['prapps', 'voice'])
  assert.deepEqual(installedFeatures(presence, new Set(['voice', 'linear'])).map((f) => f.id), ['prapps'])
})
