// scripts/pluginSdkBuild.test.mjs — the SDK's build helper (installable feature plugins 0c):
// client.js as one ES module reading the window's React and contract, server.js as one CommonJS
// file trek-server loads, manifest.json and the .trekplugin package, the same bytes from any cwd,
// checked by the server's own checker first. Inside Trek's repository build.mjs reads the contract
// from Trek's sources; installed, from its generated dist/ (the last test builds that form).
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildFeaturePlugin } from '../packages/plugin-sdk/build.mjs'
import { buildSdk } from '../packages/plugin-sdk/scripts/build-sdk.mjs'
import { checkPluginPackage } from '../src/shared/plugins/manifest.ts'
import { loadServerBundle } from '../server/src/plugins/serverBundle.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = { id: 'fixture-feature', version: '1.0.0', name: 'Fixture', description: 'A fixture', type: 'feature', contract: 1, secrets: ['fixture-feature'], projectSettings: { fixtureGreeting: 'string' } }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'trek-sdk-build-'))
  mkdirSync(join(dir, 'client'))
  mkdirSync(join(dir, 'server'))
  writeFileSync(join(dir, 'client/index.tsx'), [
    "import { defineClientPlugin, usePluginHost } from '@gettrek/plugin-sdk/client'",
    `const manifest = ${JSON.stringify(manifest)}`,
    'function Chip() { const host = usePluginHost(); return <span className="fixture">{host.id}</span> }',
    'export default defineClientPlugin({ manifest, slots: { worktreeChip: Chip } })'
  ].join('\n'))
  writeFileSync(join(dir, 'server/index.ts'), [
    "import { defineServerPlugin } from '@gettrek/plugin-sdk/server'",
    "import { createHash } from 'node:crypto'",
    `const manifest = ${JSON.stringify(manifest)}`,
    "export default defineServerPlugin({ manifest, setup: () => ({ handlers: { hash: (p) => createHash('sha256').update(String(p.text)).digest('hex') } }) })"
  ].join('\n'))
  return dir
}

/** Checks a built package the way trek-server does: its checker, its loader, its handler run. */
function assertServerAccepts(pkg) {
  const checked = checkPluginPackage(pkg, { serverVersion: '99.0.0' })
  assert.equal(checked.problem, undefined)
  assert.equal(checked.package.manifest.type, 'feature')
  const plugin = loadServerBundle(pkg.server, 'fixture-feature/server.js')
  assert.equal(plugin.manifest.id, 'fixture-feature')
  const instance = plugin.setup({ id: 'fixture-feature' })
  assert.match(instance.handlers.hash({ text: 'x' }, { caller: '' }), /^[0-9a-f]{64}$/)
}

test('builds client.js, server.js, manifest.json and a .trekplugin the server accepts', async () => {
  const dir = fixture()
  try {
    const out = join(dir, 'dist')
    const pkg = await buildFeaturePlugin({ manifest, client: join(dir, 'client/index.tsx'), server: join(dir, 'server/index.ts'), outDir: out })
    assert.deepEqual(pkg.manifest, manifest, 'the fields the server accepts for a feature, as given')
    assert.doesNotMatch(pkg.client, /\bimport\b[^(]/, 'no imports left in client.js')
    assert.doesNotMatch(pkg.client, /\brequire\b/, 'no require in client.js')
    assert.match(pkg.client, /globalThis\.__trekPlugin\.jsxRuntime/)
    assert.match(pkg.client, /globalThis\.__trekPlugin\.client/)
    assert.match(pkg.server, /globalThis\.__trekServerPlugin/)
    assert.doesNotMatch(pkg.server, /require\(["']react/)
    assert.doesNotMatch(pkg.server, /shared\/plugins|function defineServerPlugin/, 'the SDK is never bundled into server.js')
    assert.doesNotMatch(pkg.client, /shared\/plugins|function defineClientPlugin|react\.production|react\.development/, 'neither the SDK nor React is bundled into client.js')
    assert.match(pkg.server, /require\(["']node:crypto["']\)|require\(["']crypto["']\)/)
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')), pkg.manifest)
    assert.equal(readFileSync(join(out, 'client.js'), 'utf8'), pkg.client)
    assert.equal(readFileSync(join(out, 'server.js'), 'utf8'), pkg.server)
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'fixture-feature.trekplugin'), 'utf8')), pkg)
    assertServerAccepts(pkg)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the same bytes whatever directory the build runs from', async () => {
  const dir = fixture()
  const cwd = process.cwd()
  try {
    const a = await buildFeaturePlugin({ manifest, client: join(dir, 'client/index.tsx'), server: join(dir, 'server/index.ts') })
    process.chdir(tmpdir())
    const b = await buildFeaturePlugin({ manifest, client: join(dir, 'client/index.tsx'), server: join(dir, 'server/index.ts') })
    assert.equal(a.client, b.client)
    assert.equal(a.server, b.server)
  } finally {
    process.chdir(cwd)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a server-only plugin; a manifest the server would refuse fails with its reason, before any file is written', async () => {
  const dir = fixture()
  try {
    const pkg = await buildFeaturePlugin({ manifest, server: join(dir, 'server/index.ts') })
    assert.equal(pkg.client, undefined)
    assert.equal(checkPluginPackage(pkg).problem, undefined)
    const out = join(dir, 'refused')
    await assert.rejects(buildFeaturePlugin({ manifest: { ...manifest, type: 'widget' }, server: join(dir, 'server/index.ts'), outDir: out }), /type must be "theme" or "feature"/)
    await assert.rejects(buildFeaturePlugin({ manifest: { ...manifest, type: 'theme' }, server: join(dir, 'server/index.ts'), outDir: out }), /a feature plugin/)
    await assert.rejects(buildFeaturePlugin({ manifest: { ...manifest, secrets: ['other'] }, server: join(dir, 'server/index.ts'), outDir: out }), /secret "other" must be the plugin's id/)
    await assert.rejects(buildFeaturePlugin({ manifest: { ...manifest, repoSettings: {} }, server: join(dir, 'server/index.ts'), outDir: out }), /cannot declare repoSettings/)
    await assert.rejects(buildFeaturePlugin({ manifest: { ...manifest, requiresServer: '1.0' }, server: join(dir, 'server/index.ts'), outDir: out }), /requiresServer/)
    assert.equal(existsSync(out), false, 'nothing written for a refused manifest')
    await assert.rejects(buildFeaturePlugin({ manifest }), /client, server or both/)
    // requiresServer is a field the server accepts, so it is kept.
    const needs = await buildFeaturePlugin({ manifest: { ...manifest, requiresServer: '0.23.0' }, server: join(dir, 'server/index.ts') })
    assert.equal(needs.manifest.requiresServer, '0.23.0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("client.js can't use Node's built-ins or the server half; server.js can't use the client half", async () => {
  const dir = fixture()
  try {
    writeFileSync(join(dir, 'client/node.tsx'), "import { readFileSync } from 'node:fs'\nexport default readFileSync")
    writeFileSync(join(dir, 'client/half.tsx'), "import { defineServerPlugin } from '@gettrek/plugin-sdk/server'\nexport default defineServerPlugin")
    writeFileSync(join(dir, 'server/half.ts'), "import { defineClientPlugin } from '@gettrek/plugin-sdk/client'\nexport default defineClientPlugin")
    await assert.rejects(buildFeaturePlugin({ manifest, client: join(dir, 'client/node.tsx') }), /client\.js runs in the window: it cannot import "node:fs"/)
    await assert.rejects(buildFeaturePlugin({ manifest, client: join(dir, 'client/half.tsx') }), /cannot import "@gettrek\/plugin-sdk\/server"/)
    await assert.rejects(buildFeaturePlugin({ manifest, server: join(dir, 'server/half.ts') }), /cannot import "@gettrek\/plugin-sdk\/client"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the installed form: node_modules/@gettrek/plugin-sdk with its generated dist/ builds the same package', { timeout: 300_000 }, async () => {
  const dir = fixture()
  const project = mkdtempSync(join(tmpdir(), 'trek-sdk-installed-'))
  try {
    const pkgDir = join(project, 'node_modules/@gettrek/plugin-sdk')
    mkdirSync(pkgDir, { recursive: true })
    cpSync(join(root, 'packages/plugin-sdk/package.json'), join(pkgDir, 'package.json'))
    cpSync(join(root, 'packages/plugin-sdk/build.mjs'), join(pkgDir, 'build.mjs'))
    // Its peers, as the author's project has them.
    for (const peer of ['esbuild', 'react']) symlinkSync(join(root, 'node_modules', peer), join(project, 'node_modules', peer), 'dir')
    const { buildFeaturePlugin: installed } = await import(pathToFileURL(join(pkgDir, 'build.mjs')).href)
    // Without dist/ it says what to do.
    await assert.rejects(installed({ manifest, server: join(dir, 'server/index.ts') }), /npm run build:plugin-sdk/)
    await buildSdk({ outDir: join(pkgDir, 'dist') })
    const entries = { manifest, client: join(dir, 'client/index.tsx'), server: join(dir, 'server/index.ts') }
    const pkg = await installed(entries)
    assert.deepEqual(pkg, await buildFeaturePlugin(entries), 'the same bytes as the build from Trek sources')
    assertServerAccepts(pkg)
    await assert.rejects(installed({ ...entries, manifest: { ...manifest, type: 'widget' } }), /type must be "theme" or "feature"/)
  } finally {
    rmSync(project, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})
