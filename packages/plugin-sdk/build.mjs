// @gettrek/plugin-sdk/build: builds a Trek feature plugin (installable feature plugins 0c).
//   client.js — one ES module for the window: react, react/jsx-runtime and @gettrek/plugin-sdk/client
//               read from globalThis.__trekPlugin (the window's own copies); Node's built-ins fail;
//   server.js — one CommonJS file for trek-server's Node: @gettrek/plugin-sdk/server reads from
//               globalThis.__trekServerPlugin; Node's built-ins stay require()s; anything else is bundled;
//   manifest.json and <id>.trekplugin ({ manifest, client?, server? }).
// The manifest is checked by trek-server's own checker before anything is bundled or written, and
// the bundles again after (their sizes). Each bundle is then run once to read its own manifest,
// which must be the package's id and version (the app and the server refuse it otherwise). The bytes are the same wherever the build runs (paths in
// esbuild's comments are relative to each entry's folder).
//
//   import { buildFeaturePlugin } from '@gettrek/plugin-sdk/build'
//   await buildFeaturePlugin({ manifest, client: 'client/index.tsx', server: 'server/index.ts', outDir: 'dist' })
import { build } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileFunction } from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
/** Trek's repository, when this is packages/plugin-sdk there (its sources are not in the published package). */
const repo = resolve(here, '../..')
const inTrek = existsSync(join(here, 'src/client.ts')) && existsSync(join(repo, 'src/shared/plugins/manifest.ts'))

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
  let React, jsx
  try {
    ;[React, jsx] = await Promise.all([import('react'), import('react/jsx-runtime')])
  } catch (err) {
    throw new Error(`client.js needs react installed in your project (a peer dependency of @gettrek/plugin-sdk): ${err.message}`)
  }
  return { React: Object.keys(React), jsxRuntime: Object.keys(jsx) }
}

/**
 * Maps each of `shared`'s specifiers to its module source; `refuse(spec, args, b)` returns (or
 * resolves to) why another bare specifier can't be imported, or nothing to let esbuild bundle it.
 */
function sharedPlugin(shared, refuse) {
  return {
    name: 'trek-shared',
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, async (args) => {
        // A lookup this plugin made itself (b.resolve below): esbuild's own resolution.
        if (args.kind === 'entry-point' || args.pluginData?.skip) return null
        if (Object.hasOwn(shared, args.path)) return { path: args.path, namespace: 'trek-shared' }
        const reason = await refuse(args.path, args, b)
        return reason ? { errors: [{ text: reason }] } : null
      })
      b.onLoad({ filter: /.*/, namespace: 'trek-shared' }, (args) => ({ contents: shared[args.path], loader: 'js' }))
    }
  }
}

const isSdk = (spec) => spec === '@gettrek/plugin-sdk' || spec.startsWith('@gettrek/plugin-sdk/')

/** Why client.js can't import `spec`, if it can't. */
async function clientRefusal(spec, args, b) {
  if (spec.startsWith('node:')) return `${JSON.stringify(spec)} is one of Node's built-ins, which the window doesn't have: use it from server.js`
  if (isBuiltin(spec)) {
    // A bare built-in name (events, buffer, …) is fine when the project installs a browser package of that name.
    const found = await b.resolve(spec, { kind: args.kind, importer: args.importer, resolveDir: args.resolveDir, pluginData: { skip: true } })
    if (found.errors.length > 0) return `${JSON.stringify(spec)} is one of Node's built-ins, which the window doesn't have: use it from server.js, or install a browser package of that name`
    return undefined
  }
  if (spec === 'react-dom' || spec.startsWith('react-dom/')) {
    return `${JSON.stringify(spec)} is not shared with the window: render with React and the host's components (portals aren't supported yet)`
  }
  if (isSdk(spec)) return `it cannot import ${JSON.stringify(spec)}: only @gettrek/plugin-sdk/client is the window's`
  return undefined
}

const located = (label, message) => {
  const where = message.location ? ` (${message.location.file}:${message.location.line})` : ''
  return `${label}: ${message.text}${where}`
}

/** One bundle's text; its warnings go to `onWarning`, its first error is thrown, each naming the file. */
async function bundle(label, options, onWarning) {
  let result
  try {
    result = await build({ ...options, bundle: true, write: false, logLevel: 'silent' })
  } catch (err) {
    const first = err.errors?.[0]
    if (!first) throw err
    throw new Error(located(label, first))
  }
  for (const warning of result.warnings) onWarning(located(label, warning))
  return result.outputFiles[0].text
}

/**
 * A stand-in for React and the contract while a bundle is read: any property, call or `new` of it
 * gives itself back (never a `then`, so it isn't a promise), and it turns into ''.
 */
const anything = new Proxy(function anything() {}, {
  get: (target, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive || key === 'toString' || key === 'valueOf' ? () => '' : typeof key === 'symbol' ? undefined : anything),
  apply: () => anything,
  construct: () => anything
})
/** The contract's stand-in: its define* helpers return what they are given (the plugin), the rest is `anything`. */
const contractStandIn = new Proxy({}, { get: (_, key) => (typeof key === 'string' && /^define[A-Z]/.test(key) ? (value) => value : key === 'then' ? undefined : anything) })

const describe = (value) => (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value))

/** Throws unless `own` (a bundle's manifest) names the package's id and version. */
function sameManifest(label, own, manifest) {
  if (own.id !== manifest.id || own.version !== manifest.version) {
    throw new Error(`${label} declares ${describe(own.id)} ${describe(own.version)} but the manifest says ${manifest.id} ${manifest.version}: build both from the same manifest`)
  }
}

const isManifest = (value) => !!value && typeof value === 'object' && typeof value.id === 'string'

/**
 * Imports client.js as the window does (an ES module, its default export the plugin), reading
 * globalThis.__trekPlugin from stand-ins rather than the window's React and contract: a first line
 * shadows `globalThis` for the module, with a proxy whose __trekPlugin is the stand-ins and every
 * other name the real global's. The proxy reaches the module through a uniquely named global slot,
 * removed after the import; the window's own globals are never replaced, so builds may run side by side.
 */
async function clientManifest(code) {
  const real = globalThis
  const scope = new Proxy(real, { get: (target, name) => (name === '__trekPlugin' ? { React: anything, jsxRuntime: anything, client: contractStandIn } : Reflect.get(target, name)) })
  const slot = `trekSdkCheck${process.hrtime.bigint()}${Math.floor(Math.random() * 1e9)}`
  real[slot] = scope
  try {
    const source = `const globalThis = Function('return this')()[${JSON.stringify(slot)}];\n${code}`
    const ns = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
    return ns.default?.manifest
  } finally {
    delete real[slot]
  }
}

/** Runs server.js as trek-server's loadServerBundle does (built-ins only), with the contract's stand-ins; its plugin's manifest. */
function serverManifest(code) {
  const module = { exports: {} }
  const builtinsOnly = (name) => {
    if (typeof name !== 'string' || !isBuiltin(name)) throw new Error(`Cannot require ${JSON.stringify(name)}: only Node's built-in modules can be required`)
    return createRequire(import.meta.url)(name)
  }
  const scope = new Proxy(globalThis, { get: (target, name) => (name === '__trekServerPlugin' ? contractStandIn : Reflect.get(target, name)) })
  const run = compileFunction(code, ['module', 'exports', 'require', '__filename', '__dirname', 'globalThis'], { filename: 'server.js' })
  run(module, module.exports, builtinsOnly, 'server.js', '.', scope)
  const exported = module.exports
  const isPlugin = (value) => !!value && typeof value === 'object' && typeof value.setup === 'function' && isManifest(value.manifest)
  const plugin = isPlugin(exported) ? exported : exported?.default
  return isPlugin(plugin) ? plugin.manifest : undefined
}

/**
 * Each bundle's own manifest must be the package's id and version: the app refuses a client.js
 * that is "another plugin" (installedLoader.ts) and the server one whose server.js is. Both halves
 * import their manifest themselves, so a `manifest` passed here that differs (a bumped version)
 * would install and then not load. Reading a bundle's manifest runs its top-level code once, here
 * in Node, with stand-ins for React and the contract (the author's own code, built by the author).
 */
async function checkBundleManifests(bundles, manifest) {
  if (bundles.client !== undefined) {
    let own
    try {
      own = await clientManifest(bundles.client)
    } catch (err) {
      throw new Error(`client.js failed when read to check its manifest: ${err?.message ?? err}`)
    }
    if (!isManifest(own)) throw new Error('client.js has no plugin as its default export: export default defineClientPlugin({ manifest, … })')
    sameManifest('client.js', own, manifest)
  }
  if (bundles.server !== undefined) {
    let own
    try {
      own = serverManifest(bundles.server)
    } catch (err) {
      throw new Error(`server.js failed when read to check its manifest: ${err?.message ?? err}`)
    }
    if (!own) throw new Error('server.js does not export a plugin: export default defineServerPlugin({ manifest, setup })')
    sameManifest('server.js', own, manifest)
  }
}

/** The package as trek-server's checker returns it, or the checker's reason as an error. */
function checked(checkPluginPackage, pkg) {
  const result = checkPluginPackage(pkg)
  if (result.problem) throw new Error(`trek-server would refuse this plugin: ${result.problem}`)
  return result.package
}

/**
 * Builds a feature plugin: `client` and/or `server` are entry files; with `outDir`, writes
 * manifest.json, client.js, server.js and `<id>.trekplugin` there. Returns the package.
 *
 * The manifest is checked by trek-server's own checker, and the package carries the manifest that
 * checker returns (only the fields the server reads), without `defaultEnabled`: an installed
 * feature plugin starts off in every project until it is turned on there, so `defaultEnabled: true`
 * only warns. esbuild's warnings, and that one, go to `onWarning` (default: console.warn).
 *
 * Each bundle must declare the same id and version as `manifest` (import one manifest module in
 * both halves and pass it here), or the build fails: to read it, the helper runs each bundle's
 * top-level code once in this Node process, with stand-ins for React and the contract.
 */
export async function buildFeaturePlugin({ manifest, client, server, outDir, onWarning = (message) => console.warn(message) }) {
  if (!client && !server) throw new Error('a feature plugin has a client, server or both entry')
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('manifest must be an object')
  if (manifest.type === 'theme') throw new Error('manifest.type must be "feature": buildFeaturePlugin builds a feature plugin (a theme is built with a client entry only)')
  const { names, checkPluginPackage } = await sdk()
  // The author's manifest as given, before any bundling, so a field the server refuses fails fast.
  checked(checkPluginPackage, { manifest, ...(client ? { client: '-' } : {}), ...(server ? { server: '-' } : {}) })
  if (manifest.defaultEnabled === true) onWarning('manifest: defaultEnabled is ignored: installed feature plugins start off; turn them on per project')
  const bundles = {}
  if (client) {
    const react = await reactNames()
    const entry = resolve(client)
    bundles.client = await bundle(
      'client.js',
      {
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
            clientRefusal
          )
        ]
      },
      onWarning
    )
  }
  if (server) {
    const entry = resolve(server)
    bundles.server = await bundle(
      'server.js',
      {
        entryPoints: [entry],
        absWorkingDir: dirname(entry),
        format: 'cjs',
        platform: 'node',
        target: 'node22',
        plugins: [
          sharedPlugin({ '@gettrek/plugin-sdk/server': fromGlobal('__trekServerPlugin', names.server) }, (spec) =>
            isSdk(spec) ? `it cannot import ${JSON.stringify(spec)}: only @gettrek/plugin-sdk/server is trek-server's` : undefined
          )
        ]
      },
      onWarning
    )
  }
  const m = { ...checked(checkPluginPackage, { manifest, ...bundles }).manifest }
  await checkBundleManifests(bundles, m)
  delete m.defaultEnabled
  const pkg = { manifest: m, ...bundles }
  if (outDir) {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n')
    if (pkg.client !== undefined) writeFileSync(join(outDir, 'client.js'), pkg.client)
    if (pkg.server !== undefined) writeFileSync(join(outDir, 'server.js'), pkg.server)
    writeFileSync(join(outDir, `${m.id}.trekplugin`), JSON.stringify(pkg))
  }
  return pkg
}
