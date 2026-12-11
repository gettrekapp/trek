// scripts/exampleFeature.test.mjs — the example feature plugin (installable feature plugins 0c):
// it builds with the SDK, the server accepts its package, its server half answers its handler and
// its MCP tool, and its client half loads in a window. It is installable only, never built in.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildExampleFeature } from '../plugins/example-feature/build.mjs'
import { requestGreet } from '../plugins/example-feature/client/greet.ts'
import { checkPluginPackage } from '../src/shared/plugins/manifest.ts'
import { loadServerBundle } from '../server/src/plugins/serverBundle.ts'
import { loadInstalledFeature, sha256Hex } from '../src/renderer/src/plugins/installedLoader.ts'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import * as client from '../src/shared/plugins/client.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dataUrl = (text) => `data:text/javascript;base64,${Buffer.from(text).toString('base64')}`
const importText = (text) => import(dataUrl(`export * as ns from ${JSON.stringify(dataUrl(text))}`))

/** The members of ServerPluginHost the example's server half calls; `changes` counts host.changed(). */
function fakeHost(settings = {}, { brokenSecrets = false } = {}) {
  const secrets = new Map()
  const host = {
    id: 'example-feature',
    changes: 0,
    secret: (name) => {
      if (name !== 'example-feature') throw new Error(`no secret ${name}`)
      if (brokenSecrets) return { get: () => { throw new Error('secrets.json unreadable') }, set: () => {}, setIfAbsent: () => false }
      return { get: () => secrets.get(name) ?? null, set: (v) => (v === null ? secrets.delete(name) : secrets.set(name, v)), setIfAbsent: () => false }
    },
    projectSettings: () => settings,
    changed: () => {
      host.changes++
    },
    secrets
  }
  return host
}

let built
const build = () => (built ??= buildExampleFeature({ onWarning: (w) => assert.fail(`unexpected build warning: ${w}`) }))

test('the package: a feature with both halves, its secret and project setting, accepted by the server', async () => {
  const pkg = await build()
  const checked = checkPluginPackage(pkg, { serverVersion: '99.0.0' })
  assert.equal(checked.problem, undefined)
  const manifest = checked.package.manifest
  assert.equal(manifest.id, 'example-feature')
  assert.equal(manifest.type, 'feature')
  assert.deepEqual(manifest.secrets, ['example-feature'])
  assert.deepEqual(manifest.projectSettings, { exampleFeatureGreeting: 'string' })
  assert.equal(typeof pkg.client, 'string')
  assert.equal(typeof pkg.server, 'string')
})

test('its server half: greet answers the project greeting (or the default) and whether the secret is set; the MCP tool echoes', async () => {
  const pkg = await build()
  const plugin = loadServerBundle(pkg.server, 'example-feature/server.js')
  assert.equal(plugin.manifest.id, 'example-feature')
  const instance = plugin.setup(fakeHost({ exampleFeatureGreeting: 'Hi there' }))
  assert.deepEqual(await instance.handlers.greet({ projectId: 'p1' }, { projectId: 'p1', caller: 'c1' }), { greeting: 'Hi there', secretSet: false })

  const bare = plugin.setup(fakeHost({}))
  assert.equal((await bare.handlers.greet({}, { projectId: 'p1', caller: '' })).greeting, 'Hello from the example feature')
  assert.equal((await bare.handlers.greet({}, { caller: '' })).greeting, 'Hello from the example feature', 'no project: the default')

  const broken = plugin.setup(fakeHost({}, { brokenSecrets: true }))
  assert.deepEqual(await broken.handlers.greet({}, { projectId: 'p1', caller: '' }), { greeting: 'Hello from the example feature', secretSet: null }, 'an unreadable secret is unknown, not a failure')

  const tool = instance.mcpTools.find((t) => t.definition.name === 'example_feature_echo')
  assert.ok(tool)
  assert.deepEqual(await tool.call({ text: 'ping' }, { projectId: 'p1' }), { echo: 'ping', greeting: 'Hi there' })
})

test('setSecret stores a trimmed value and clearSecret removes it, each telling the windows (host.changed); bad values are refused', async () => {
  const pkg = await build()
  const plugin = loadServerBundle(pkg.server, 'example-feature/server.js')
  const host = fakeHost({})
  const instance = plugin.setup(host)
  const ctx = { projectId: 'p1', caller: 'c1' }
  assert.deepEqual(await instance.handlers.setSecret({ value: '  s3cret ' }, ctx), { secretSet: true })
  assert.equal(host.secrets.get('example-feature'), 's3cret')
  assert.equal(host.changes, 1)
  assert.equal((await instance.handlers.greet({}, ctx)).secretSet, true)
  assert.equal(JSON.stringify(await instance.handlers.greet({}, ctx)).includes('s3cret'), false, 'never sent back')

  for (const value of [undefined, 42, '', '   ', 'x'.repeat(4097)]) {
    assert.throws(() => instance.handlers.setSecret({ value }, ctx), (err) => err.code === 'BAD_REQUEST', String(value).slice(0, 10))
  }
  assert.equal(host.secrets.get('example-feature'), 's3cret', 'a refused value changes nothing')
  assert.equal(host.changes, 1)

  assert.deepEqual(await instance.handlers.clearSecret({}, ctx), { secretSet: false })
  assert.equal(host.secrets.has('example-feature'), false)
  assert.equal(host.changes, 2)
})

test("the client asks greet with the window's project id (the host does not add it)", async () => {
  const calls = []
  const answer = await requestGreet({ projectId: 'p7', request: async (method, params) => (calls.push({ method, params }), { greeting: 'g', secretSet: false }) })
  assert.deepEqual(calls, [{ method: 'greet', params: { projectId: 'p7' } }])
  assert.equal(answer.greeting, 'g')
  const pkg = await build()
  assert.match(pkg.client, /"greet", \{ projectId: host\.projectId \}/, 'the bundle sends it as greet.ts does')
})

test('its client half loads in a window with its chip and settings page', async () => {
  globalThis.__trekPlugin ??= { React, jsxRuntime, client }
  const pkg = await build()
  const sha256 = await sha256Hex(pkg.client)
  const feature = { id: 'example-feature', version: pkg.manifest.version, name: 'Example feature', description: '', contract: 1, clientSha256: sha256 }
  const deps = { cache: new Map(), pending: new Map(), importText, request: async () => ({ sha256, client: pkg.client, manifest: { ...pkg.manifest, defaultEnabled: false } }) }
  const result = await loadInstalledFeature(feature, sha256, deps)
  assert.equal(result.kind, 'loaded', result.reason)
  assert.equal(typeof result.plugin.slots.worktreeChip, 'function')
  assert.equal(typeof result.plugin.slots.settings, 'function')
})

test('outDir: manifest.json, client.js, server.js and example-feature.trekplugin', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'trek-example-feature-'))
  try {
    await buildExampleFeature({ outDir, onWarning: () => {} })
    for (const name of ['manifest.json', 'client.js', 'server.js', 'example-feature.trekplugin']) assert.ok(existsSync(join(outDir, name)), name)
    const pkg = JSON.parse(readFileSync(join(outDir, 'example-feature.trekplugin'), 'utf8'))
    assert.equal(pkg.manifest.defaultEnabled, undefined, 'an installed feature starts off: the helper drops defaultEnabled')
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('the example feature is installable only: not listed in plugins/builtin.*.ts', () => {
  for (const name of ['builtin.client.ts', 'builtin.server.ts']) {
    assert.equal(readFileSync(join(root, 'plugins', name), 'utf8').includes('example-feature'), false, name)
  }
  assert.ok(existsSync(join(root, 'plugins/example-feature/client/index.tsx')), 'the boundary walk covers its folder')
})
