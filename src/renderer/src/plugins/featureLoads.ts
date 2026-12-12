// The window's loaded feature plugins (installable feature plugins 0b): loads follow the server's
// list and this app's allowed hashes; the snapshot of loaded plugins and each one's load state is
// stable between changes, for useSyncExternalStore. Pure but for what `load` does: imported by tests.
import type { ClientPlugin } from '../../../shared/plugins/client.ts'
import type { InstalledFeature } from './installedFeatures.ts'
import type { LoadResult } from './installedLoader.ts'

export type FeatureLoadState = { kind: 'loading' } | { kind: 'stale' } | { kind: 'failed'; reason: string }

export interface FeatureLoads {
  /** The window's backend, its listed features and the allowed hashes (by plugin id) for its server */
  sync(backend: object, features: readonly InstalledFeature[], allowed: Readonly<Record<string, string>>): void
  /** Loads a feature that failed or went stale again */
  retry(id: string): void
  /** The loaded plugins, in the server's order: the same array until something changes */
  plugins(): readonly ClientPlugin[]
  /** Each allowed feature's state while it is not loaded: the same object until something changes */
  states(): Readonly<Record<string, FeatureLoadState>>
  subscribe(listener: () => void): () => void
}

interface Slot {
  /** `${clientSha256}` the load is for */
  sha: string
  version: string
  /** The listed manifest hash the load is for: a manifest-only change loads again */
  manifestSha256: string | undefined
  result: { kind: 'loaded'; plugin: ClientPlugin } | FeatureLoadState
  /** Bumped on each load start: a settle for an older one is dropped */
  generation: number
}

export function createFeatureLoads(deps: { load(feature: InstalledFeature, allowed: string): Promise<LoadResult> }): FeatureLoads {
  let backend: object | null = null
  let order: InstalledFeature[] = []
  const slots = new Map<string, Slot>()
  let pluginsSnapshot: readonly ClientPlugin[] = Object.freeze([])
  let statesSnapshot: Readonly<Record<string, FeatureLoadState>> = Object.freeze({})
  const listeners = new Set<() => void>()
  let generation = 0

  const publish = (): void => {
    const plugins: ClientPlugin[] = []
    const states: Record<string, FeatureLoadState> = {}
    for (const f of order) {
      const slot = slots.get(f.id)
      if (!slot) continue
      if (slot.result.kind === 'loaded') plugins.push(slot.result.plugin)
      else states[f.id] = slot.result
    }
    const samePlugins = plugins.length === pluginsSnapshot.length && plugins.every((p, i) => p === pluginsSnapshot[i])
    const sameStates = JSON.stringify(states) === JSON.stringify(statesSnapshot)
    if (samePlugins && sameStates) return
    if (!samePlugins) pluginsSnapshot = Object.freeze(plugins)
    if (!sameStates) statesSnapshot = Object.freeze(states)
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (err) {
        console.error('a feature-load listener threw', err)
      }
    }
  }

  const start = (feature: InstalledFeature, sha: string): void => {
    const mine = ++generation
    slots.set(feature.id, { sha, version: feature.version, manifestSha256: feature.manifestSha256, result: { kind: 'loading' }, generation: mine })
    const owner = backend
    void deps
      .load(feature, sha)
      .catch((): LoadResult => ({ kind: 'failed', reason: 'it could not be loaded' }))
      .then((result) => {
        const slot = slots.get(feature.id)
        if (backend !== owner || !slot || slot.generation !== mine) return
        slot.result = result.kind === 'loaded' ? { kind: 'loaded', plugin: result.plugin } : result
        publish()
      })
  }

  return {
    sync(next, features, allowed) {
      if (next !== backend) {
        backend = next
        slots.clear()
      }
      order = [...features]
      const wanted = new Map<string, InstalledFeature>()
      for (const f of features) {
        const sha = f.clientSha256
        if (sha !== undefined && Object.hasOwn(allowed, f.id) && allowed[f.id] === sha) wanted.set(f.id, f)
      }
      for (const id of [...slots.keys()]) {
        const f = wanted.get(id)
        const slot = slots.get(id)!
        // A stale slot goes too, so this list's sync loads it again.
        if (!f || slot.sha !== f.clientSha256 || slot.version !== f.version || slot.manifestSha256 !== f.manifestSha256 || slot.result.kind === 'stale') slots.delete(id)
      }
      for (const [id, f] of wanted) if (!slots.has(id)) start(f, f.clientSha256!)
      publish()
    },
    retry(id) {
      const slot = slots.get(id)
      const f = order.find((x) => x.id === id)
      if (!slot || !f || slot.result.kind === 'loaded' || slot.result.kind === 'loading') return
      start(f, slot.sha)
      publish()
    },
    plugins: () => pluginsSnapshot,
    states: () => statesSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
