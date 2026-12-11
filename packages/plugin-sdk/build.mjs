// @gettrek/plugin-sdk/build: builds a Trek feature plugin (installable feature plugins 0c).
//   client.js — one ES module for the window: react, react/jsx-runtime and @gettrek/plugin-sdk/client
//               read from globalThis.__trekPlugin (the window's own copies); Node's built-ins fail;
//   server.js — one CommonJS file for trek-server's Node: @gettrek/plugin-sdk/server reads from
//               globalThis.__trekServerPlugin; Node's built-ins stay require()s; anything else is bundled;
//   manifest.json and <id>.trekplugin ({ manifest, client?, server? }).
// The manifest is checked by trek-server's own checker before anything is bundled or written, and
// the bundles again after (their sizes). The bytes are the same wherever the build runs (paths in
// esbuild's comments are relative to each entry's folder).
//
//   import { buildFeaturePlugin } from '@gettrek/plugin-sdk/build'
//   await buildFeaturePlugin({ manifest, client: 'client/index.tsx', server: 'server/index.ts', outDir: 'dist' })
import { build } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
/** Trek's repository, when this is packages/plugin-sdk there (its sources are not in the published package). */
const repo = resolve(here, '../..')
const inTrek = existsSync(join(here, 'src/client.ts')) && existsSync(join(repo, 'src/shared/plugins/manifest.ts'))

/** The manifest fields trek-server accepts for an installed feature (checkPluginPackage). */
const MANIFEST_FIELDS = ['id', 'version', 'name', 'description', 'type', 'contract', 'secrets', 'projectSettings', 'requiresServer']

const runtimeNames = (mod) => Object.keys(mod).filter((n) => typeof mod[n] !== 'undefined').sort()
const repoModule = (path) => import(pathToFileURL(join(repo, path)).href)

/**
 * The contract's runtime names and the server's package checker: inside Trek's repository from its
 * sources (always current); installed, from the dist/ that scripts/build-sdk.mjs generated.
 */
let sdkParts
async function sdk() {
  if (sdkParts) return sdkParts
  if (inTrek) {
    const [client, server, { checkPluginPackage }] = await Promise.all([
      repoModule('src/shared/plugins/client.ts'),
      repoModule('src/shared/plugins/server.ts'),
      repoModule('src/shared/plugins/manifest.ts')
    ])
    sdkParts = { names: { client: runtimeNames(client), server: runtimeNames(server) }, checkPluginPackage }
  } else {
    const contract = join(here, 'dist/contract.json')
    const check = join(here, 'dist/check.js')
    if (!existsSync(contract) || !existsSync(check)) {
      throw new Error(`@gettrek/plugin-sdk has no generated dist/ (${contract}): run npm run build:plugin-sdk in Trek's repository, or reinstall the package`)
    }
    sdkParts = { names: JSON.parse(readFileSync(contract, 'utf8')), checkPluginPackage: (await import(pathToFileURL(check).href)).checkPluginPackage }
  }
  return sdkParts
}

/**
 * An ES module re-exporting `names` from a global. An ES module, not `module.exports = …`, so the
 * client bundle has no require helper; each read is marked pure, so unused names drop out.
 */
const fromGlobal = (global, names) =>
  [
    `const shared = globalThis.${global}`,
    'export default shared',
    ...names.filter((n) => /^[A-Za-z_$][\w$]*$/.test(n) && n !== 'default').map((n) => `export const ${n} = /* @__PURE__ */ Reflect.get(shared, '${n}')`)
  ].join('\n')

async function reactNames() {
  const [React, jsx] = await Promise.all([import('react'), import('react/jsx-runtime')])
  return { React: Object.keys(React), jsxRuntime: Object.keys(jsx) }
}

/**
 * Maps each of `shared`'s specifiers to its module source; `refuse(spec)` returns why another
 * bare specifier can't be imported (or nothing, to let esbuild bundle it).
 */
function sharedPlugin(shared, refuse) {
  return {
    name: 'trek-shared',
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point') return null
        if (Object.hasOwn(shared, args.path)) return { path: args.path, namespace: 'trek-shared' }
        const reason = refuse(args.path)
        return reason ? { errors: [{ text: reason }] } : null
      })
      b.onLoad({ filter: /.*/, namespace: 'trek-shared' }, (args) => ({ contents: shared[args.path], loader: 'js' }))
    }
  }
}

const isSdk = (spec) => spec === '@gettrek/plugin-sdk' || spec.startsWith('@gettrek/plugin-sdk/')

/** The first error of a build, as a message that names the entry. */
async function bundle(label, options) {
  try {
    const result = await build({ ...options, bundle: true, write: false, logLevel: 'silent' })
    return result.outputFiles[0].text
  } catch (err) {
    const first = err.errors?.[0]
    if (!first) throw err
    const where = first.location ? ` (${first.location.file}:${first.location.line})` : ''
    throw new Error(`${label}: ${first.text}${where}`)
  }
}

function checked(checkPluginPackage, pkg) {
  const result = checkPluginPackage(pkg)
  if (result.problem) throw new Error(`trek-server would refuse this plugin: ${result.problem}`)
}

/**
 * Builds a feature plugin: `client` and/or `server` are entry files; with `outDir`, writes
 * manifest.json, client.js, server.js and `<id>.trekplugin` there. Returns the package.
 */
export async function buildFeaturePlugin({ manifest, client, server, outDir }) {
  if (!client && !server) throw new Error('a feature plugin has a client, server or both entry')
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('manifest must be an object')
  if (manifest.type === 'theme') throw new Error('manifest.type must be "feature": buildFeaturePlugin builds a feature plugin (a theme is built with a client entry only)')
  const { names, checkPluginPackage } = await sdk()
  // The author's manifest as given, so a field the server refuses is refused here too; the package
  // carries only the fields the server reads (it sets defaultEnabled itself: off until turned on).
  const placeholders = { ...(client ? { client: '-' } : {}), ...(server ? { server: '-' } : {}) }
  checked(checkPluginPackage, { manifest, ...placeholders })
  const m = Object.fromEntries(MANIFEST_FIELDS.filter((k) => manifest[k] !== undefined).map((k) => [k, manifest[k]]))
  const pkg = { manifest: m }
  if (client) {
    const react = await reactNames()
    const entry = resolve(client)
    pkg.client = await bundle('client.js', {
      entryPoints: [entry],
      absWorkingDir: dirname(entry),
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      jsx: 'automatic',
      plugins: [
        sharedPlugin(
          {
            react: fromGlobal('__trekPlugin.React', react.React),
            'react/jsx-runtime': fromGlobal('__trekPlugin.jsxRuntime', react.jsxRuntime),
            '@gettrek/plugin-sdk/client': fromGlobal('__trekPlugin.client', names.client)
          },
          (spec) =>
            isBuiltin(spec)
              ? `client.js runs in the window: it cannot import ${JSON.stringify(spec)} (Node's built-ins are for server.js)`
              : isSdk(spec)
                ? `client.js cannot import ${JSON.stringify(spec)}: only @gettrek/plugin-sdk/client is the window's`
                : undefined
        )
      ]
    })
  }
  if (server) {
    const entry = resolve(server)
    pkg.server = await bundle('server.js', {
      entryPoints: [entry],
      absWorkingDir: dirname(entry),
      format: 'cjs',
      platform: 'node',
      target: 'node22',
      plugins: [
        sharedPlugin({ '@gettrek/plugin-sdk/server': fromGlobal('__trekServerPlugin', names.server) }, (spec) =>
          isSdk(spec) ? `server.js cannot import ${JSON.stringify(spec)}: only @gettrek/plugin-sdk/server is trek-server's` : undefined
        )
      ]
    })
  }
  checked(checkPluginPackage, pkg)
  if (outDir) {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n')
    if (pkg.client !== undefined) writeFileSync(join(outDir, 'client.js'), pkg.client)
    if (pkg.server !== undefined) writeFileSync(join(outDir, 'server.js'), pkg.server)
    writeFileSync(join(outDir, `${m.id}.trekplugin`), JSON.stringify(pkg))
  }
  return pkg
}
