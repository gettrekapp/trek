// Installed feature plugins in a window (installable feature plugins 0b): the ones the window's
// server lists, whether this app allows each one's client bundle, the words of the Allow dialog,
// and the mark the loader puts on its copies. Pure: imported by tests.
import type { ClientPlugin } from '../../../shared/plugins/client.ts'
import type { PluginPresence } from '../../../shared/plugins/manifest.ts'

/** A feature plugin the window's server has installed, as Settings lists it. */
export interface InstalledFeature {
  id: string
  version: string
  /** Server data, clamped: render as text */
  name: string
  description: string
  contract: number | undefined
  /** Its client.js's hash; absent when it has none */
  clientSha256?: string
  /** Its server.js's hash; absent when it has none */
  serverSha256?: string
  /** Its stored manifest's hash (a manifest-only change reloads it); absent from a server older than it */
  manifestSha256?: string
}

const MAX_NAME_CHARS = 64
const MAX_DESCRIPTION_CHARS = 300
const clamp = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
/** An installed plugin's name as Settings shows it: server data, clamped */
export const clampFeatureName = (name: string): string => clamp(name, MAX_NAME_CHARS)
/** An installed plugin's description as Settings shows it: server data, clamped */
export const clampFeatureDescription = (description: string): string => clamp(description, MAX_DESCRIPTION_CHARS)

/**
 * The server's installed feature plugins, in its order. One with the id of a built-in client plugin
 * (`builtinIds`) is left out: the app's built-in is the plugin of that id here.
 */
export function installedFeatures(presence: readonly PluginPresence[] | undefined, builtinIds?: ReadonlySet<string>): InstalledFeature[] {
  const out: InstalledFeature[] = []
  for (const p of presence ?? []) {
    if (p.type !== 'feature' || builtinIds?.has(p.id) === true) continue
    const client = p.clientSha256 ?? p.sha256
    out.push({
      id: p.id,
      version: p.version,
      name: clampFeatureName(p.name?.trim() || p.id),
      description: clampFeatureDescription(p.description?.trim() ?? ''),
      contract: p.contract,
      ...(client !== undefined ? { clientSha256: client } : {}),
      ...(p.serverSha256 !== undefined ? { serverSha256: p.serverSha256 } : {}),
      ...(p.manifestSha256 !== undefined ? { manifestSha256: p.manifestSha256 } : {})
    })
  }
  return out
}

/**
 * Whether this app runs the feature's client bundle:
 * - `noClient`: it has none (its server half is all there is);
 * - `notAllowed`: never allowed in this app;
 * - `updated`: another hash was allowed (the plugin changed): asked again;
 * - `allowed`: this exact bundle was allowed: the only state that loads.
 */
export type FeatureAllowance = 'noClient' | 'notAllowed' | 'updated' | 'allowed'

export function featureAllowance(feature: InstalledFeature, allowed: string | undefined): FeatureAllowance {
  if (feature.clientSha256 === undefined) return 'noClient'
  if (allowed === undefined) return 'notAllowed'
  return allowed === feature.clientSha256 ? 'allowed' : 'updated'
}

/** The question asked before a feature's client bundle is allowed (window.api.confirm's options). */
export function allowConfirm(feature: InstalledFeature, serverName: string): { title: string; message: string; detail: string; confirmLabel: string; defaultCancel: true } {
  return {
    title: 'Allow plugin',
    message: `Allow "${feature.name}" ${feature.version} in this app?`,
    detail: `It is installed on ${serverName || 'this server'}, and it runs code inside this app's windows for that server's projects. Allow only what you trust.\n\nBundle SHA-256: ${feature.clientSha256 ?? ''}`,
    confirmLabel: 'Allow',
    defaultCancel: true
  }
}

/** The loader's copies of installed plugins: told apart from the built-ins by this mark, never by shape. */
const installed = new WeakSet<object>()

export function markInstalled(plugin: object): void {
  installed.add(plugin)
}

export function isInstalledPlugin(plugin: Pick<ClientPlugin, 'manifest'> | object): boolean {
  return installed.has(plugin)
}
