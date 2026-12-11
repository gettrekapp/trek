// scripts/pluginSdk.test.mjs — @gettrek/plugin-sdk (installable feature plugins 0c): its version
// follows the contract, its declarations are self-contained and type-check in a fresh project, and
// its runtime shims export exactly the contract's runtime names.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PLUGIN_CONTRACT_VERSION } from '../src/shared/plugins/manifest.ts'
import * as clientContract from '../src/shared/plugins/client.ts'
import * as serverContract from '../src/shared/plugins/server.ts'
import { buildSdk, shimError } from '../packages/plugin-sdk/scripts/build-sdk.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sdkPackage = JSON.parse(readFileSync(join(root, 'packages/plugin-sdk/package.json'), 'utf8'))

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* files(path)
    else yield path
  }
}

test("the SDK's major version is the plugin contract's", () => {
  assert.equal(sdkPackage.name, '@gettrek/plugin-sdk')
  assert.equal(Number(sdkPackage.version.split('.')[0]), PLUGIN_CONTRACT_VERSION, 'change packages/plugin-sdk/package.json when the contract changes')
})

test('the generated SDK: self-contained declarations, runtime shims with the contract names', { timeout: 300_000 }, async () => {
  const out = mkdtempSync(join(tmpdir(), 'trek-sdk-'))
  try {
    await buildSdk({ outDir: out })
    const types = join(out, 'types')
    for (const file of files(types)) {
      if (!file.endsWith('.d.ts')) continue
      const text = readFileSync(file, 'utf8')
      for (const m of text.matchAll(/from\s+['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        const spec = m[1] ?? m[2]
        assert.ok(spec.endsWith('.js'), `${relative(out, file)} imports ${spec} (NodeNext needs .js)`)
        const target = resolve(dirname(file), spec.replace(/\.js$/, '.d.ts'))
        assert.ok(!relative(out, target).startsWith('..'), `${relative(out, file)} reaches outside dist: ${spec}`)
        assert.ok(existsSync(target), `${relative(out, file)} imports ${spec}, which has no declaration`)
      }
    }
    const contract = JSON.parse(readFileSync(join(out, 'contract.json'), 'utf8'))
    const runtimeNames = (mod) => Object.keys(mod).filter((n) => typeof mod[n] !== 'undefined').sort()
    assert.deepEqual(contract.client, runtimeNames(clientContract))
    assert.deepEqual(contract.server, runtimeNames(serverContract))

    // The package as an author installs it (node_modules/@gettrek/plugin-sdk), in a fresh project.
    const consumer = mkdtempSync(join(tmpdir(), 'trek-sdk-consumer-'))
    try {
      const pkgDir = join(consumer, 'node_modules/@gettrek/plugin-sdk')
      mkdirSync(pkgDir, { recursive: true })
      cpSync(join(root, 'packages/plugin-sdk/package.json'), join(pkgDir, 'package.json'))
      cpSync(out, join(pkgDir, 'dist'), { recursive: true })

      // The runtime shims, run: each export is the contract's own value, read from Trek's globals.
      const shimUrl = (entry, fresh) => `${pathToFileURL(join(pkgDir, 'dist/runtime', `${entry}.js`)).href}?${fresh}`
      try {
        globalThis.__trekPlugin = { client: clientContract }
        globalThis.__trekServerPlugin = serverContract
        for (const [entry, expected] of [['client', clientContract], ['server', serverContract]]) {
          const shim = await import(shimUrl(entry, 'provided'))
          assert.deepEqual(Object.keys(shim).sort(), contract[entry], `${entry} shim's exports`)
          for (const name of contract[entry]) assert.equal(shim[name], expected[name], `${entry} shim's ${name}`)
        }
      } finally {
        delete globalThis.__trekPlugin
        delete globalThis.__trekServerPlugin
      }
      // Outside Trek (no global), importing a shim says why it fails.
      for (const entry of ['client', 'server']) {
        await assert.rejects(import(shimUrl(entry, 'absent')), { message: shimError(entry) })
      }

      writeFileSync(join(consumer, 'package.json'), JSON.stringify({ type: 'module' }))
      const typeCheck = (name, compilerOptions, source) => {
        writeFileSync(join(consumer, `${name}.tsx`), source.join('\n'))
        writeFileSync(join(consumer, `tsconfig.${name}.json`), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, jsx: 'react-jsx', skipLibCheck: false, ...compilerOptions }, files: [`${name}.tsx`] }))
        try {
          execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(consumer, `tsconfig.${name}.json`)], { stdio: 'pipe' })
        } catch (err) {
          assert.fail(`the ${name} consumer doesn't type-check:\n${err.stdout}${err.stderr}`)
        }
      }
      for (const dep of ['@types/react', 'csstype']) cpSync(join(root, 'node_modules', dep), join(consumer, 'node_modules', dep), { recursive: true })
      // A client-only plugin: React's types only (no @types/node in node_modules at all), DOM without its iterables.
      typeCheck('client-only', { types: [], lib: ['ES2022', 'DOM'] }, [
        "import { defineClientPlugin, usePluginHost } from '@gettrek/plugin-sdk/client'",
        "const manifest = { id: 'x', version: '1.0.0', name: 'X', description: '', defaultEnabled: false, type: 'feature' as const, contract: 1 }",
        'function Chip() { const host = usePluginHost(); return <span>{host.id}</span> }',
        'export const client = defineClientPlugin({ manifest, slots: { settings: Chip } })'
      ])
      for (const dep of ['@types/node', 'undici-types']) cpSync(join(root, 'node_modules', dep), join(consumer, 'node_modules', dep), { recursive: true })
      // A plugin with both halves: React's and Node's types are the author's own dependencies (the
      // server half re-exports Node helpers: writeFileAtomic, readBodyCapped, isInside).
      typeCheck('both', { types: ['node'] }, [
        "import { defineClientPlugin, usePluginHost } from '@gettrek/plugin-sdk/client'",
        "import { defineServerPlugin, type ServerPluginHost } from '@gettrek/plugin-sdk/server'",
        "const manifest = { id: 'x', version: '1.0.0', name: 'X', description: '', defaultEnabled: false, type: 'feature' as const, contract: 1 }",
        'function Chip() { const host = usePluginHost(); return <span>{host.id}</span> }',
        'export const client = defineClientPlugin({ manifest, slots: { settings: Chip } })',
        'export const server = defineServerPlugin({ manifest, setup: (host: ServerPluginHost) => ({ handlers: { ping: () => host.id } }) })'
      ])
      // plugins/example-feature copied out as a project of its own type-checks with its tsconfig.json.
      const copy = join(consumer, 'example-feature')
      cpSync(join(root, 'plugins/example-feature'), copy, { recursive: true, filter: (src) => !src.includes(`${join('example-feature', 'dist')}`) })
      try {
        execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', copy], { stdio: 'pipe' })
      } catch (err) {
        assert.fail(`plugins/example-feature, copied out, doesn't type-check with its tsconfig.json:\n${err.stdout}${err.stderr}`)
      }
    } finally {
      rmSync(consumer, { recursive: true, force: true })
    }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('the SDK README names the install, build and link steps and the re-allow note', () => {
  const readme = readFileSync(join(root, 'packages/plugin-sdk/README.md'), 'utf8')
  for (const needle of ['npm install --save-dev @gettrek/plugin-sdk', 'buildFeaturePlugin', 'trek-server plugin link', 'Allow again', 'plugins/example-feature']) assert.ok(readme.includes(needle), needle)
})
