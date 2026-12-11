// An installed feature plugin's server.js (installable feature plugins 0a): one bundled CommonJS
// file, compiled in the server's own context and run with the full plugin contract, so it is fully
// trusted (installing it on the server is the consent). Its `require` reaches Node's built-in
// modules only: anything else had to be bundled. The contract's runtime half (pluginError,
// mcpContent, …) is on globalThis.__trekServerPlugin, so a bundle imports the contract's types only.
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
  let run: (module: unknown, exports: unknown, require: unknown) => void
  try {
    run = compileFunction(code, ['module', 'exports', 'require'], { filename }) as typeof run
  } catch (err) {
    throw new Error(`its server.js does not compile: ${message(err)}`)
  }
  try {
    run(module, module.exports, bundleRequire)
  } catch (err) {
    throw new Error(`its server.js failed when loaded: ${message(err)}`)
  }
  const exported = module.exports as { default?: unknown } | null
  const plugin = (exported && typeof exported === 'object' && 'default' in exported ? exported.default : exported) as Partial<ServerPlugin> | null
  if (!plugin || typeof plugin !== 'object' || typeof plugin.setup !== 'function' || !plugin.manifest || typeof plugin.manifest !== 'object') {
    throw new Error('its server.js does not export a plugin (an object with a manifest and a setup function)')
  }
  return plugin as ServerPlugin
}
