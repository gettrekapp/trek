// scripts/pluginSdkBuild.test.mjs — the SDK's build helper (installable feature plugins 0c):
// client.js as one ES module reading the window's React and contract, server.js as one CommonJS
// file trek-server loads, manifest.json and the .trekplugin package, the same bytes from any cwd,
// checked by the server's own checker first. Inside Trek's repository build.mjs reads the contract
// from Trek's sources; installed, from its generated dist/ (the last test builds that form).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
    const warnings = []
    const pkg = await buildFeaturePlugin({ manifest, client: join(dir, 'client/index.tsx'), server: join(dir, 'server/index.ts'), outDir: out, onWarning: (w) => warnings.push(w) })
    assert.deepEqual(warnings, [])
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

test("client.js can't use Node's built-ins, react-dom or the server half; server.js can't use the client half", async () => {
  const dir = fixture()
  try {
    writeFileSync(join(dir, 'client/node.tsx'), "import { readFileSync } from 'node:fs'\nexport default readFileSync")
    writeFileSync(join(dir, 'client/util.tsx'), "import { format } from 'util'\nexport default format")
    writeFileSync(join(dir, 'client/dom.tsx'), "import { createPortal } from 'react-dom'\nexport default createPortal")
    writeFileSync(join(dir, 'client/domClient.tsx'), "import { createRoot } from 'react-dom/client'\nexport default createRoot")
    writeFileSync(join(dir, 'client/half.tsx'), "import { defineServerPlugin } from '@gettrek/plugin-sdk/server'\nexport default defineServerPlugin")
    writeFileSync(join(dir, 'server/half.ts'), "import { defineClientPlugin } from '@gettrek/plugin-sdk/client'\nexport default defineClientPlugin")
    const node = await buildFeaturePlugin({ manifest, client: join(dir, 'client/node.tsx') }).then(() => null, (err) => err)
    assert.match(node.message, /^client\.js: "node:fs" is one of Node's built-ins, which the window doesn't have: use it from server\.js/)
    assert.doesNotMatch(node.message, /client\.js: client\.js/, 'the file is named once')
    await assert.rejects(buildFeaturePlugin({ manifest, client: join(dir, 'client/util.tsx') }), /client\.js: "util" is one of Node's built-ins.*or install a browser package of that name/)
    await assert.rejects(buildFeaturePlugin({ manifest, client: join(dir, 'client/dom.tsx') }), /client\.js: "react-dom" is not shared with the window/)
    await assert.rejects(buildFeaturePlugin({ manifest, client: join(dir, 'client/domClient.tsx') }), /client\.js: "react-dom\/client" is not shared with the window/)
    await assert.rejects(buildFeaturePlugin({ manifest, client: join(dir, 'client/half.tsx') }), /client\.js: it cannot import "@gettrek\/plugin-sdk\/server"/)
    await assert.rejects(buildFeaturePlugin({ manifest, server: join(dir, 'server/half.ts') }), /server\.js: it cannot import "@gettrek\/plugin-sdk\/client"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a bare built-in name the project installs a browser package for is bundled into client.js', async () => {
  const dir = fixture()
  try {
    mkdirSync(join(dir, 'node_modules/events'), { recursive: true })
    writeFileSync(join(dir, 'node_modules/events/package.json'), JSON.stringify({ name: 'events', version: '3.3.0', main: 'index.js' }))
    writeFileSync(join(dir, 'node_modules/events/index.js'), 'module.exports = function BrowserEvents() { return "browser events" }')
    writeFileSync(join(dir, 'client/events.tsx'), [
      "import Events from 'events'",
      "import { defineClientPlugin } from '@gettrek/plugin-sdk/client'",
      `const manifest = ${JSON.stringify(manifest)}`,
      'export const events = Events',
      'export default defineClientPlugin({ manifest, slots: {} })'
    ].join('\n'))
    const pkg = await buildFeaturePlugin({ manifest, client: join(dir, 'client/events.tsx') })
    assert.match(pkg.client, /browser events/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a bundle whose own manifest is another id or version than the package's fails the build, before any file is written", async () => {
  const dir = fixture()
  try {
    const out = join(dir, 'dist')
    const bumped = { ...manifest, version: '1.0.1' }
    await assert.rejects(
      buildFeaturePlugin({ manifest: bumped, client: join(dir, 'client/index.tsx'), outDir: out }),
      { message: 'client.js declares fixture-feature 1.0.0 but the manifest says fixture-feature 1.0.1: build both from the same manifest' }
    )
    await assert.rejects(
      buildFeaturePlugin({ manifest: bumped, server: join(dir, 'server/index.ts'), outDir: out }),
      { message: 'server.js declares fixture-feature 1.0.0 but the manifest says fixture-feature 1.0.1: build both from the same manifest' }
    )
    await assert.rejects(
      buildFeaturePlugin({ manifest: { ...manifest, id: 'other-feature', secrets: ['other-feature'] }, server: join(dir, 'server/index.ts'), outDir: out }),
      /server\.js declares fixture-feature 1\.0\.0 but the manifest says other-feature 1\.0\.0/
    )
    assert.equal(existsSync(out), false, 'nothing written for a mismatched bundle')
    // A default export that is no plugin at all is refused as the window and the server would.
    writeFileSync(join(dir, 'client/none.tsx'), 'export default 42')
    writeFileSync(join(dir, 'server/none.ts'), 'export const nothing = 1')
    await assert.rejects(buildFeaturePlugin({ manifest, client: join(dir, 'client/none.tsx') }), /client\.js has no plugin as its default export/)
    await assert.rejects(buildFeaturePlugin({ manifest, server: join(dir, 'server/none.ts') }), /server\.js does not export a plugin/)
    // The check reads the bundle with stand-ins for React and the contract: top-level calls into
    // them run, and the window's own globals are left as they were.
    writeFileSync(join(dir, 'client/top.tsx'), [
      "import { createContext } from 'react'",
      "import { defineClientPlugin } from '@gettrek/plugin-sdk/client'",
      `const manifest = ${JSON.stringify(manifest)}`,
      'export const Ctx = createContext(null)',
      'export default defineClientPlugin({ manifest, slots: {} })'
    ].join('\n'))
    writeFileSync(join(dir, 'server/top.ts'), [
      "import { defineServerPlugin, pluginError } from '@gettrek/plugin-sdk/server'",
      `const manifest = ${JSON.stringify(manifest)}`,
      "export const sample = pluginError('BAD_REQUEST', 'x')",
      'export default defineServerPlugin({ manifest, setup: () => ({}) })'
    ].join('\n'))
    const before = [globalThis.__trekPlugin, globalThis.__trekServerPlugin]
    const pkg = await buildFeaturePlugin({ manifest, client: join(dir, 'client/top.tsx'), server: join(dir, 'server/top.ts') })
    assert.equal(pkg.manifest.version, '1.0.0')
    assert.deepEqual([globalThis.__trekPlugin, globalThis.__trekServerPlugin], before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('top-level code runs once in a separate worker: timers, browser globals and a top-level await that never settles', { timeout: 120_000 }, async () => {
  const dir = fixture()
  try {
    const header = (sdk) => [`import { ${sdk} } from '@gettrek/plugin-sdk/${sdk === 'defineClientPlugin' ? 'client' : 'server'}'`, `const manifest = ${JSON.stringify(manifest)}`]
    writeFileSync(join(dir, 'client/timer.tsx'), [...header('defineClientPlugin'), 'setInterval(() => {}, 1000)', 'export default defineClientPlugin({ manifest, slots: {} })'].join('\n'))
    writeFileSync(join(dir, 'server/timer.ts'), [...header('defineServerPlugin'), 'setInterval(() => {}, 1000)', 'export default defineServerPlugin({ manifest, setup: () => ({}) })'].join('\n'))
    // A top-level setInterval in either half neither hangs the build nor keeps its process alive.
    writeFileSync(join(dir, 'run.mjs'), [
      `import { buildFeaturePlugin } from ${JSON.stringify(pathToFileURL(join(root, 'packages/plugin-sdk/build.mjs')).href)}`,
      `const pkg = await buildFeaturePlugin({ manifest: ${JSON.stringify(manifest)}, client: ${JSON.stringify(join(dir, 'client/timer.tsx'))}, server: ${JSON.stringify(join(dir, 'server/timer.ts'))} })`,
      'console.log(pkg.manifest.version)'
    ].join('\n'))
    const out = execFileSync(process.execPath, [join(dir, 'run.mjs')], { cwd: root, timeout: 30_000, encoding: 'utf8' })
    assert.equal(out.trim(), '1.0.0')

    // Bare browser globals at the top level of client.js have stand-ins, and they never leak here.
    writeFileSync(join(dir, 'client/window.tsx'), [
      ...header('defineClientPlugin'),
      'window.foo = 1',
      'document.title = navigator.userAgent + String(self.location)',
      'const [first] = window.matchMedia("(x)")',
      'const spread = [...document.querySelectorAll("a")]',
      'export const used = [first, spread]',
      'export default defineClientPlugin({ manifest, slots: {} })'
    ].join('\n'))
    const pkg = await buildFeaturePlugin({ manifest, client: join(dir, 'client/window.tsx') })
    assert.equal(pkg.manifest.id, 'fixture-feature')
    assert.equal(typeof globalThis.window, 'undefined')
    assert.equal(typeof globalThis.document, 'undefined')

    // A top-level await that never settles fails with the time it was given.
    writeFileSync(join(dir, 'client/await.tsx'), [...header('defineClientPlugin'), 'await new Promise(() => {})', 'export default defineClientPlugin({ manifest, slots: {} })'].join('\n'))
    await assert.rejects(buildFeaturePlugin({ manifest, client: join(dir, 'client/await.tsx'), checkTimeoutMs: 500 }), { message: 'client.js did not finish its top-level code in 0.5 s' })
    // server.js likewise (a loop that never ends).
    writeFileSync(join(dir, 'server/loop.ts'), [...header('defineServerPlugin'), 'while (Date.now() > 0) {}', 'export default defineServerPlugin({ manifest, setup: () => ({}) })'].join('\n'))
    await assert.rejects(buildFeaturePlugin({ manifest, server: join(dir, 'server/loop.ts'), checkTimeoutMs: 500 }), { message: 'server.js did not finish its top-level code in 0.5 s' })
    // A top-level throw names the bundle.
    writeFileSync(join(dir, 'server/throw.ts'), [...header('defineServerPlugin'), "throw new Error('boom')", 'export default defineServerPlugin({ manifest, setup: () => ({}) })'].join('\n'))
    await assert.rejects(buildFeaturePlugin({ manifest, server: join(dir, 'server/throw.ts') }), /^Error: server\.js failed when read to check its manifest: boom$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("esbuild's warnings and an ignored defaultEnabled go to onWarning; the shipped manifest is the checker's", async () => {
  const dir = fixture()
  try {
    writeFileSync(join(dir, 'server/meta.ts'), [
      "import { defineServerPlugin } from '@gettrek/plugin-sdk/server'",
      `const manifest = ${JSON.stringify(manifest)}`,
      'const here = import.meta.url',
      'export default defineServerPlugin({ manifest, setup: () => ({ handlers: { here: () => here } }) })'
    ].join('\n'))
    const warnings = []
    const pkg = await buildFeaturePlugin({
      manifest: { ...manifest, name: '  Fixture  ', defaultEnabled: true, extra: 'dropped' },
      server: join(dir, 'server/meta.ts'),
      onWarning: (w) => warnings.push(w)
    })
    assert.ok(warnings.some((w) => /^manifest: defaultEnabled is ignored: installed feature plugins start off; turn them on per project/.test(w)), warnings.join('\n'))
    assert.ok(warnings.some((w) => /^server\.js: .*import\.meta/.test(w)), warnings.join('\n'))
    assert.deepEqual(pkg.manifest, manifest, 'trimmed, no defaultEnabled, no unknown field')
    // The default channel is console.warn.
    const original = console.warn
    const seen = []
    console.warn = (w) => seen.push(w)
    try {
      await buildFeaturePlugin({ manifest, server: join(dir, 'server/meta.ts') })
    } finally {
      console.warn = original
    }
    assert.ok(seen.some((w) => /^server\.js: /.test(w)))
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
    cpSync(join(root, 'packages/plugin-sdk/build.d.mts'), join(pkgDir, 'build.d.mts'))
    const link = (peer) => symlinkSync(join(root, 'node_modules', peer), join(project, 'node_modules', peer), 'dir')
    // build.mjs loads without esbuild (a peer); a build says it is missing.
    const { buildFeaturePlugin: installed } = await import(pathToFileURL(join(pkgDir, 'build.mjs')).href)
    // Without dist/ it says what to do.
    await assert.rejects(installed({ manifest, server: join(dir, 'server/index.ts') }), /npm run build:plugin-sdk/)
    await buildSdk({ outDir: join(pkgDir, 'dist') })
    await assert.rejects(installed({ manifest, server: join(dir, 'server/index.ts') }), /needs esbuild installed in your project \(a peer dependency of @gettrek\/plugin-sdk\)/)
    link('esbuild')
    // Without react (a peer), a client build says so.
    await assert.rejects(installed({ manifest, client: join(dir, 'client/index.tsx') }), /client\.js needs react installed in your project \(a peer dependency of @gettrek\/plugin-sdk\)/)
    link('react')
    const entries = { manifest, client: join(dir, 'client/index.tsx'), server: join(dir, 'server/index.ts') }
    const pkg = await installed(entries)
    assert.deepEqual(pkg, await buildFeaturePlugin(entries), 'the same bytes as the build from Trek sources')
    assertServerAccepts(pkg)
    await assert.rejects(installed({ ...entries, manifest: { ...manifest, type: 'widget' } }), /type must be "theme" or "feature"/)

    // build.d.mts types @gettrek/plugin-sdk/build for a NodeNext consumer.
    writeFileSync(join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext', target: 'es2022', strict: true, noEmit: true, types: [] }, files: ['check.mts'] }))
    writeFileSync(join(project, 'check.mts'), [
      "import { buildFeaturePlugin, type FeaturePluginPackage } from '@gettrek/plugin-sdk/build'",
      "const manifest = { id: 'x', version: '1.0.0', name: 'X', description: 'X', type: 'feature', contract: 1 } as const",
      "const built: Promise<FeaturePluginPackage> = buildFeaturePlugin({ manifest, server: 'server/index.ts', onWarning: (w: string) => void w })",
      "// @ts-expect-error a feature plugin's manifest has type 'feature'",
      "void buildFeaturePlugin({ manifest: { ...manifest, type: 'theme' }, client: 'c.tsx' })",
      'void built'
    ].join('\n'))
    try {
      execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', project], { stdio: 'pipe' })
    } catch (err) {
      assert.fail(`build.d.mts doesn't type-check for a consumer:\n${err.stdout}${err.stderr}`)
    }
  } finally {
    rmSync(project, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})
