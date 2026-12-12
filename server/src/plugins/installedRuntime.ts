// The server halves of installed feature plugins (installable feature plugins 0a): each listed
// plugin with a server.js is compiled (serverBundle.ts) and set up in the plugin registry, with the
// manifest the store checked. A change in the store reloads that plugin (the old instance is
// disposed first; one that then fails is not kept); a removal unloads it. Its state, and why one
// failed, is what plugins.status answers.
import type { PluginManifest } from '../../../src/shared/plugins/manifest.ts'
import type { ServerPlugin } from '../../../src/shared/plugins/server.ts'
import { codedError } from '../errors.ts'
import type { InstalledPlugin, InstalledPlugins } from './installed.ts'
import type { PluginRegistry } from './registry.ts'
import { loadServerBundle } from './serverBundle.ts'

export type InstalledState = 'running' | 'failed' | 'clientOnly' | 'theme'

export interface InstalledStatus {
  id: string
  version: string
  state: InstalledState
  /** Why it is failed */
  reason?: string
  /** Read from a folder `trek-server plugin link` named */
  linked: boolean
  clientSha256?: string
  serverSha256?: string
}

export interface InstalledRuntimeOptions {
  store: Pick<InstalledPlugins, 'list' | 'serverCode' | 'onChange'>
  registry: Pick<PluginRegistry, 'addInstalled' | 'removeInstalled'>
  warn?: (message: string) => void
  /** A plugin's state changed other than by a store change (retry): the server tells its clients `plugins.changed` */
  changed?: (id: string) => void
}

export interface InstalledRuntime {
  /** Loads every listed plugin and follows the store's changes. Call once, after the registry is made. */
  start(): void
  /** Every installed plugin with its state, sorted by id */
  status(): InstalledStatus[]
  /** Loads the plugin again; NOT_FOUND when it is not installed */
  retry(id: string): InstalledStatus
  /** Stops following the store (the registry's own dispose disposes the plugins) */
  dispose(): void
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function createInstalledRuntime(options: InstalledRuntimeOptions): InstalledRuntime {
  const warn = options.warn ?? ((m: string) => console.warn(m))
  /** The ids set up in the registry */
  const running = new Set<string>()
  /** Failed, by id: why */
  const failed = new Map<string, string>()
  let off: (() => void) | undefined

  const unload = (id: string): void => {
    failed.delete(id)
    if (running.delete(id)) options.registry.removeInstalled(id)
  }

  const fail = (id: string, reason: string): void => {
    failed.set(id, reason)
    warn(`[plugins] installed plugin ${id} not running: ${reason}`)
  }

  const load = (plugin: InstalledPlugin): void => {
    const id = plugin.manifest.id
    unload(id)
    if (plugin.manifest.type !== 'feature' || plugin.serverSha256 === undefined) return
    const code = options.store.serverCode(id)
    if (!code) return fail(id, 'its server.js changed while it was being loaded: it is loaded again when the change is read')
    let loaded: ServerPlugin
    try {
      loaded = loadServerBundle(code.code, `trek-plugin:${id}/server.js`)
    } catch (err) {
      return fail(id, message(err))
    }
    if (loaded.manifest?.id !== id) return fail(id, `its server.js is the plugin ${JSON.stringify(loaded.manifest?.id ?? null)}, not ${id}`)
    // The store's checked manifest, never the bundle's own: what was installed is what runs.
    const manifest: PluginManifest = plugin.manifest
    const why = options.registry.addInstalled({ manifest, setup: (host) => loaded.setup(host) })
    if (why !== null) return fail(id, why)
    running.add(id)
  }

  const sync = (ids: readonly string[]): void => {
    const byId = new Map(options.store.list().map((p) => [p.manifest.id, p]))
    for (const id of ids) {
      const plugin = byId.get(id)
      // One plugin's unexpected throw (the store, the registry) doesn't stop the others.
      try {
        if (plugin) load(plugin)
        else unload(id)
      } catch (err) {
        fail(id, message(err))
      }
    }
  }

  const statusOf = (p: InstalledPlugin): InstalledStatus => {
    const id = p.manifest.id
    const state: InstalledState = p.manifest.type === 'theme' ? 'theme' : p.serverSha256 === undefined ? 'clientOnly' : running.has(id) ? 'running' : 'failed'
    return {
      id,
      version: p.manifest.version,
      state,
      ...(state === 'failed' ? { reason: failed.get(id) ?? 'it is not loaded' } : {}),
      linked: p.linked !== undefined,
      ...(p.sha256 !== undefined ? { clientSha256: p.sha256 } : {}),
      ...(p.serverSha256 !== undefined ? { serverSha256: p.serverSha256 } : {})
    }
  }

  return {
    start() {
      if (off) return
      off = options.store.onChange((ids) => sync(ids))
      sync(options.store.list().map((p) => p.manifest.id))
    },
    status: () => options.store.list().map(statusOf),
    retry(id) {
      const plugin = options.store.list().find((p) => p.manifest.id === id)
      if (!plugin) throw codedError('NOT_FOUND', `No installed plugin with id "${id}"`)
      load(plugin)
      options.changed?.(id)
      return statusOf(plugin)
    },
    dispose() {
      off?.()
      off = undefined
    }
  }
}
