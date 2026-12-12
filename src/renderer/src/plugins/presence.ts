// Which plugins a project window shows (plugin system phase 1). Pure: imported by tests.
import { legacyCapabilitiesOf, pluginEnabled, type PluginManifest, type PluginPresence, type ProjectPluginSettings } from '../../../shared/plugins/manifest.ts'
import type { ClientPlugin } from '../../../shared/plugins/client.ts'
import { CAPABILITY } from '../../../shared/protocolV2.ts'
import { isInstalledPlugin } from './installedFeatures.ts'

/** What the window's server said in its welcome. */
export interface PluginWelcome {
  /** Undefined from a server older than plugins */
  plugins?: readonly PluginPresence[]
  capabilities?: readonly string[]
  /** The server's name (its welcome's serverName); for rows that name it */
  serverName?: string
}

/**
 * How a plugin the app knows stands on the window's server:
 * - `on`/`off`: the server has it, and it is on or off for the project;
 * - `legacy`: a server older than plugins that has it (its legacy capability, or built in there:
 *   `legacyBuiltIn`), always on there. Also a `legacyBuiltIn` plugin a server lists plugins
 *   without: one with legacy capabilities (Colima's `env`) where the server says one of them (core
 *   served it there: before plugins E2, P3 or not); one without (GitHub) where the server predates
 *   plugins P3 (no `prResolve`): GitHub was core in releases 0.3–0.10;
 *   also a plugin core used to be (its manifest's `coreBefore`, plugins A2: the agents) where the server says neither it nor that capability;
 * - `missing`: the server lists plugins but not this one (too old for it, or its setup failed there:
 *   a P3+ server leaves out a built-in whose setup failed, so a `legacyBuiltIn` one is missing only there);
 * - `unknown`: no welcome yet (or no project).
 */
export type PluginStatus = 'on' | 'off' | 'legacy' | 'missing' | 'unknown'

/**
 * Whether a server's leaving a built-in out of its plugin list means it doesn't have it: true from
 * plugins P3 on (it says `prResolve` whenever a PR provider is registered). An older server that
 * lists plugins (0.3–0.10) had GitHub in core, so its absence there is no answer.
 * (Residual: a P3+ server where every PR provider failed to set up has no `prResolve` either.)
 */
const listsAllItHas = (welcome: PluginWelcome): boolean => welcome.capabilities?.includes(CAPABILITY.prResolve) === true

export function pluginStatus(manifest: PluginManifest, welcome: PluginWelcome | undefined, settings: ProjectPluginSettings | undefined): PluginStatus {
  if (!welcome) return 'unknown'
  if (!welcome.plugins) {
    const capability = legacyCapabilitiesOf(manifest).some((c) => welcome.capabilities?.includes(c) === true)
    return capability || manifest.legacyBuiltIn === true || manifest.coreBefore !== undefined ? 'legacy' : 'missing'
  }
  // An installed plugin's entry (it carries a type or a hash) is never a built-in's, whatever its id.
  const listed = welcome.plugins.find((p) => p.id === manifest.id && p.type === undefined && p.sha256 === undefined)
  if (!listed) {
    // Core ran it before its extraction (plugins A2: the agents): a server without the capability that came with it.
    if (manifest.coreBefore !== undefined && welcome.capabilities?.includes(manifest.coreBefore) !== true) return 'legacy'
    if (manifest.legacyBuiltIn !== true) return 'missing'
    // A built-in with legacy capabilities (Colima's `env`, plugins E3): core served it on a server
    // that says one of them without listing it, P3 or not. From E2 on a server says it only through
    // the plugin, while the plugin is set up: one whose setup failed says neither, so it is missing.
    const caps = legacyCapabilitiesOf(manifest)
    if (caps.length > 0) return caps.some((c) => welcome.capabilities?.includes(c) === true) ? 'legacy' : 'missing'
    // One without (GitHub): core's only on a server before P3.
    return listsAllItHas(welcome) ? 'missing' : 'legacy'
  }
  // Registered there, but not for its platform (plugins E1): as good as missing.
  if (listed.available === false) return 'missing'
  // The server's default, not this app's: the two decide the same project's tools and UI.
  // A `required` plugin (plugins A1b) is on whatever the project says.
  return pluginEnabled(settings, { id: manifest.id, defaultEnabled: listed.defaultEnabled, ...(listed.required === true ? { required: true as const } : {}) }) ? 'on' : 'off'
}

/**
 * A client plugin's status in the window: a built-in's by pluginStatus; an installed feature's by
 * its listed `feature` entry (on or off by the project's setting, off by default), `missing` once
 * the server no longer lists it.
 */
export function clientPluginStatus(plugin: Pick<ClientPlugin, 'manifest'>, welcome: PluginWelcome | undefined, settings: ProjectPluginSettings | undefined): PluginStatus {
  return isInstalledPlugin(plugin) ? installedFeatureStatus(plugin.manifest.id, welcome, settings) : pluginStatus(plugin.manifest, welcome, settings)
}

/**
 * An installed feature's status in the project, whether or not this app runs its UI (the server
 * gates its handlers, tools and events by the same setting): on or off by the project's setting
 * (off by default) while the server lists it as a `feature`, `missing` once it doesn't.
 */
export function installedFeatureStatus(id: string, welcome: PluginWelcome | undefined, settings: ProjectPluginSettings | undefined): PluginStatus {
  if (!welcome) return 'unknown'
  const listed = welcome.plugins?.some((p) => p.id === id && p.type === 'feature') === true
  if (!listed) return 'missing'
  return pluginEnabled(settings, { id, defaultEnabled: false }) ? 'on' : 'off'
}

/** The window mounts the plugin's Runtime and slots. */
export const pluginActive = (status: PluginStatus): boolean => status === 'on' || status === 'legacy'

/** Whether the server lists the built-in as `required` (plugins A1b): on in every project, its switch locked. */
export function pluginRequired(manifest: PluginManifest, welcome: PluginWelcome | undefined): boolean {
  return welcome?.plugins?.some((p) => p.id === manifest.id && p.type === undefined && p.sha256 === undefined && p.required === true) === true
}

/** A project's `plugins` setting with one plugin turned on or off (the others kept). */
export function withPluginEnabled(settings: ProjectPluginSettings | undefined, id: string, enabled: boolean): ProjectPluginSettings {
  return { ...(settings ?? {}), [id]: { enabled } }
}

/** A `plugins.changed` (or, from a server older than plugins, `integrations.changed`) for this plugin. */
export function changedFor(manifest: PluginManifest, event: string, payload: unknown, serverHasPlugins: boolean): boolean {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  if (event === 'plugins.changed') return p.id === manifest.id
  // A server with plugins sends both; heed only its plugins.changed.
  return event === 'integrations.changed' && !serverHasPlugins && legacyCapabilitiesOf(manifest).some((c) => p[c] === true)
}

/** An event payload for another project (it names a different `projectId`) is not this window's. */
export function forProject(payload: unknown, projectId: string): boolean {
  const named = payload && typeof payload === 'object' ? (payload as { projectId?: unknown }).projectId : undefined
  return typeof named !== 'string' || named === projectId
}
