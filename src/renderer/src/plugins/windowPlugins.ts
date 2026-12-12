// The window's client plugins (installable feature plugins 0b): the built-ins, then the installed
// features this app allows and has loaded, in the server's order. One store per page.
import type { ClientPlugin } from '../../../shared/plugins/client.ts'
import { BUILTIN_CLIENT_PLUGINS } from '../../../../plugins/builtin.client.ts'
import { createFeatureLoads } from './featureLoads.ts'
import { loadInstalledFeature } from './installedLoader.ts'
import type { WindowBackend } from '../backend'

/** The built-in client plugins' ids: an installed feature can't take one in this app (installedFeatures). */
export const BUILTIN_CLIENT_PLUGIN_IDS: ReadonlySet<string> = new Set(BUILTIN_CLIENT_PLUGINS.map((p) => p.manifest.id))

let current: WindowBackend | null = null

export const featureLoads = createFeatureLoads({
  load: (feature, allowed) => {
    const backend = current
    return backend
      ? loadInstalledFeature(feature, allowed, { request: (method, params) => backend.plugins.request(method, params) })
      : Promise.resolve({ kind: 'stale' as const })
  }
})

/** Called by InstalledFeaturesHost before it syncs: the backend loads go to. */
export function setFeatureBackend(backend: WindowBackend): void {
  current = backend
}

let combined: { features: readonly ClientPlugin[]; all: readonly ClientPlugin[] } | null = null

/** Built-ins then loaded features: the same array while the features are the same (a stable useSyncExternalStore snapshot). */
export function windowClientPlugins(): readonly ClientPlugin[] {
  const features = featureLoads.plugins()
  if (!combined || combined.features !== features) combined = { features, all: Object.freeze([...BUILTIN_CLIENT_PLUGINS, ...features]) }
  return combined.all
}

export const subscribeWindowPlugins = (listener: () => void): (() => void) => featureLoads.subscribe(listener)
