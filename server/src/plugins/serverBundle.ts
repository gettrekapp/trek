// An installed feature plugin's server.js (installable feature plugins 0a): one bundled CommonJS
// file, compiled in the server's own context and run with the full plugin contract, so it is fully
// trusted (installing it on the server is the consent). Its `require` reaches Node's built-in
// modules only: anything else had to be bundled. The contract's runtime half (pluginError,
// mcpContent, …) is on globalThis.__trekServerPlugin, so a bundle imports the contract's types only.
// The built-ins-only require is a packaging rule, not a sandbox: a bundle can still reach `module`,
// `process` or `child_process` (e.g. via globalThis), so installing on the server is full trust.
import { createRequire, isBuiltin } from 'node:module'
import { compileFunction } from 'node:vm'
import * as serverContract from '../../../src/shared/plugins/server.ts'
import type { ServerPlugin } from '../../../src/shared/plugins/server.ts'

// import.meta is never read in the CommonJS bundle (tsc objects to it: TS1470); see sessions/nativePty.ts.
// @ts-expect-error TS1470
const requireHere: NodeJS.Require = typeof require === 'function' ? require : createRequire(import.meta.url)

/** Sets the contract a bundle reads in place of its imports; before any bundle is loaded. */
export function exposeServerPluginGlobals(): void {
  const scope = globalThis as { __trekServerPlugin?: unknown }
  scope.__trekServerPlugin ??= serverContract
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The plugin a server.js exports (`module.exports`, or its `default`). Throws with the reason it is not one. */
export function loadServerBundle(code: string, filename: string): ServerPlugin {
  exposeServerPluginGlobals()
  const module: { exports: unknown } = { exports: {} }
  const bundleRequire = (name: unknown): unknown => {
    if (typeof name !== 'string' || !isBuiltin(name)) {
      throw new Error(`Cannot require ${JSON.stringify(name)}: an installed plugin's server.js must be bundled (only Node's built-in modules can be required)`)
    }
    return requireHere(name)
  }
  let run: (module: unknown, exports: unknown, require: unknown, __filename: unknown, __dirname: unknown) => void
  try {
    run = compileFunction(code, ['module', 'exports', 'require', '__filename', '__dirname'], { filename }) as typeof run
  } catch (err) {
    throw new Error(`its server.js does not compile: ${message(err)}`)
  }
  try {
    const slash = filename.lastIndexOf('/')
    run(module, module.exports, bundleRequire, filename, slash > 0 ? filename.slice(0, slash) : '.')
  } catch (err) {
    throw new Error(`its server.js failed when loaded: ${message(err)}`)
  }
  const isPlugin = (value: unknown): value is ServerPlugin => {
    const candidate = value as Partial<ServerPlugin> | null
    return !!candidate && typeof candidate === 'object' && typeof candidate.setup === 'function' && !!candidate.manifest && typeof candidate.manifest === 'object'
  }
  const exported = module.exports as { default?: unknown } | null
  const plugin = isPlugin(exported) ? exported : exported && typeof exported === 'object' ? exported.default : null
  if (!isPlugin(plugin)) {
    throw new Error('its server.js does not export a plugin (an object with a manifest and a setup function)')
  }
  return plugin
}
