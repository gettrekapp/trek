// Worker servers: home's project settings that a worker's sessions start with (WORKER_SETTINGS),
// sent with each worker.bind and kept in the worker's hidden project.
import type { ProjectSettings } from '../../../src/shared/model/types'
import type { WorkerSettings } from '../../../src/shared/protocolV2.ts'
import { codedError } from '../errors.ts'
import { checkSetting, isSettingsKey, type PluginSettingRules } from '../projects/settings.ts'
import { isRecord } from '../validate.ts'

/**
 * The core settings a session start reads (SessionManager.start / defaultLlm, agentLaunch): session
 * types, the default agent, the shared session prompt, and `plugins` (which agents are on). Not the
 * agent plugins' own launch settings (`projectSettings`): those may name things on home's machine (a
 * command's path), so a worker launches with its plugins' defaults. Not the Global keys: Global
 * sessions are never placed on a worker.
 */
export const WORKER_SETTINGS = ['sessionTypes', 'llmDefault', 'sessionSystemPrompt', 'plugins'] as const satisfies readonly (keyof ProjectSettings)[]

/** Home: the synced keys the project's settings hold. */
export function pickWorkerSettings(settings: ProjectSettings | undefined): WorkerSettings {
  const out: Record<string, unknown> = {}
  if (!settings) return out as WorkerSettings
  for (const key of WORKER_SETTINGS) if (settings[key] !== undefined) out[key] = settings[key]
  return out as WorkerSettings
}

/** Home: compares two projects' synced settings (a change rebinds the project's workers). */
export function workerSettingsKey(settings: ProjectSettings | undefined): string {
  return JSON.stringify(pickWorkerSettings(settings))
}

/**
 * Worker: home's synced settings, each checked as project.updateSettings checks it. A value that
 * fails is left out (logged) rather than failing the bind: home checked it against its own plugins,
 * which may differ here (a session type naming an agent this worker lacks drops that type only).
 * A plugin-owned key no plugin here owns is skipped; of `plugins`, only this server's agents'
 * plugins' entries are taken.
 */
export function checkWorkerSettings(raw: unknown, current: ProjectSettings, rules: PluginSettingRules | undefined, agentPlugins: ReadonlySet<string>): WorkerSettings {
  if (!isRecord(raw)) throw codedError('BAD_REQUEST', 'settings must be an object')
  const out: Record<string, unknown> = {}
  const passes = (key: string, value: unknown, against: ProjectSettings | undefined): boolean => {
    try {
      checkSetting(key, value, 'settings', rules, against)
      return true
    } catch (err) {
      console.warn(`[workers] worker.bind: home's ${(err as Error).message}; left out`)
      return false
    }
  }
  for (const key of WORKER_SETTINGS) {
    const value = raw[key]
    if (value === undefined || value === null || !isSettingsKey(key, rules)) continue
    if (key === 'sessionTypes') {
      if (!Array.isArray(value)) {
        passes(key, value, current)
        continue
      }
      const types = value.filter((t) => passes(key, [t], current))
      if (types.length > 0 && passes(key, types, current)) out[key] = types
    } else if (key === 'plugins') {
      if (!isRecord(value)) continue
      const entries = Object.fromEntries(Object.entries(value).filter(([id]) => agentPlugins.has(id)))
      // As an import: a required plugin's stored `false` is ignored (it stays on), not refused.
      if (Object.keys(entries).length > 0 && passes(key, entries, undefined)) out[key] = entries
    } else if (passes(key, value, current)) out[key] = value
  }
  return out as WorkerSettings
}

/** Worker: the hidden project's settings with the synced keys replaced (absent ones removed); its own other settings stay. */
export function applyWorkerSettings(current: ProjectSettings, synced: WorkerSettings, agentPlugins: ReadonlySet<string>): ProjectSettings {
  const next: Record<string, unknown> = { ...current }
  for (const key of WORKER_SETTINGS) {
    if (key === 'plugins') continue
    if (synced[key] !== undefined) next[key] = synced[key]
    else delete next[key]
  }
  const plugins: Record<string, unknown> = Object.fromEntries(Object.entries(current.plugins ?? {}).filter(([id]) => !agentPlugins.has(id)))
  for (const [id, entry] of Object.entries(synced.plugins ?? {})) plugins[id] = entry
  if (Object.keys(plugins).length > 0) next.plugins = plugins
  else delete next.plugins
  return next as ProjectSettings
}
