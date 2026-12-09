// The keys a project's settings may hold and the kind of value each takes.
// Values are checked by kind only: their contents are client preferences the
// server stores and returns, not acts on.
import type { BranchData, ProjectSettings, Repository } from '../../../src/shared/model/types'
import { DEFAULT_WORKTREE_TAGS } from '../../../src/shared/types.ts'
import { MAX_STACK_LIMIT } from '../../../src/shared/stacks.ts'
import { AGENT_ID_RE } from '../../../src/shared/plugins/agents.ts'
import { codedError } from '../errors.ts'
import { checkTitle, MAX_QUEUE_ENTRY, MAX_SESSION_TYPES } from '../sessions/limits.ts'
import { assertNoProtoKeys, isRecord } from '../validate.ts'
import { pluginSettingsProblem } from '../../../src/shared/plugins/manifest.ts'

type Kind = 'string' | 'boolean' | 'array' | 'stringArray' | 'object' | 'count'

const KIND_TEXT: Record<Kind, string> = {
  string: 'a string',
  boolean: 'a boolean',
  array: 'an array',
  stringArray: 'an array of strings',
  object: 'an object',
  count: `a whole number from 1 to ${MAX_STACK_LIMIT}`
}

/**
 * ProjectSettings keys a built-in plugin owns (plugin system phase 2): declared in its manifest's
 * `projectSettings` and checked by it, not in the table below. The claude plugin's three (plugins
 * A1) keep the names core gave them, so files and the wire are unchanged. shellPath: the shell plugin's.
 */
export const PLUGIN_OWNED_SETTINGS = ['azureDevOpsBaseUrl', 'linearWorkspace', 'shellPath', 'claudeCommand', 'claudeArgs', 'claudePermissionMode'] as const
type PluginOwnedSetting = (typeof PLUGIN_OWNED_SETTINGS)[number]

/** Every core ProjectSettings key; the Record type makes the compiler flag a missing one. */
const SETTINGS_KINDS: Record<Exclude<keyof ProjectSettings, PluginOwnedSetting>, Kind> = {
  dockerFavorites: 'stringArray',
  maxRunningStacks: 'count',
  worktreeTags: 'array',
  customTags: 'array',
  audioAlerts: 'boolean',
  tasksEnabled: 'boolean',
  titleBarColor: 'string',
  logoImage: 'string',
  bannerImage: 'string',
  terminalButtons: 'array',
  globalTerminalButtons: 'array',
  globalSystemPrompt: 'string',
  bot: 'object',
  sessionSystemPrompt: 'string',
  sessionTypes: 'array',
  llmDefault: 'object',
  globalLlm: 'object',
  worktreeOrder: 'stringArray',
  plugins: 'object'
}

/**
 * The project settings the registered plugins own (plugin system phase 2: their manifests'
 * `projectSettings`, checked by their server halves), beside the table above.
 */
export interface PluginSettingRules {
  kind(key: string): 'string' | undefined
  /** A value's problem, or null; only called with a value of the declared kind */
  check(key: string, value: string): string | null
  /** Whether a session type's agent is one this server has (plugins A1: the set-up plugins' agents) */
  knownAgent?(id: string): boolean
  /**
   * Whether a plugin is always on (its manifest's `required`, plugins A1b): a live edit that switches
   * it off (`plugins.<id>.enabled: false`) is refused. An import or a load keeps the value; it is ignored.
   */
  required?(pluginId: string): boolean
}

/** Whether `key` is a core project setting (an own key of the settings table). */
export function isCoreSettingsKey(key: string): key is keyof typeof SETTINGS_KINDS {
  return Object.hasOwn(SETTINGS_KINDS, key)
}

/** Whether `key` is a project setting: a core one, or one a registered plugin owns. */
export function isSettingsKey(key: string, plugins?: PluginSettingRules): boolean {
  return isCoreSettingsKey(key) || plugins?.kind(key) !== undefined
}

/**
 * Session types are acted on at every session.start, so their fields are checked, not just their kind.
 * `before`: the stored list, on a live edit. A type whose agent is unchanged from the stored type of
 * that id isn't held to `knownAgent` (plugins A1b): an old client resends the whole list to edit
 * another type, and a stale type (its plugin gone) mustn't block that.
 */
function checkSessionTypes(types: unknown[], field: string, knownAgent: (id: string) => boolean, before?: unknown): void {
  const stored = new Map<string, unknown>()
  if (Array.isArray(before)) for (const t of before) if (isRecord(t) && typeof t.id === 'string' && isRecord(t.llm)) stored.set(t.id, t.llm.provider)
  const bad = (message: string): Error => codedError('BAD_REQUEST', `${field}${message}`)
  if (types.length > MAX_SESSION_TYPES) throw bad(` must hold at most ${MAX_SESSION_TYPES} session types`)
  types.forEach((t, i) => {
    const at = `[${i}]`
    if (!isRecord(t)) throw bad(`${at} must be an object`)
    if (typeof t.id !== 'string' || !t.id) throw bad(`${at}.id must be a non-empty string`)
    if (typeof t.name !== 'string') throw bad(`${at}.name must be a string`)
    checkTitle(t.name, `${field}${at}.name`)
    if (typeof t.systemPrompt !== 'string') throw bad(`${at}.systemPrompt must be a string`)
    if (t.systemPrompt.length > MAX_QUEUE_ENTRY) throw bad(`${at}.systemPrompt must be at most ${MAX_QUEUE_ENTRY} characters`)
    if (t.initialMessage !== undefined) {
      if (typeof t.initialMessage !== 'string') throw bad(`${at}.initialMessage must be a string`)
      if (t.initialMessage.length > MAX_QUEUE_ENTRY) throw bad(`${at}.initialMessage must be at most ${MAX_QUEUE_ENTRY} characters`)
    }
    if (t.llm !== undefined && (!isRecord(t.llm) || typeof t.llm.provider !== 'string' || (stored.get(t.id) !== t.llm.provider && !knownAgent(t.llm.provider)))) {
      throw bad(`${at}.llm must have a known provider`)
    }
    if (t.icon !== undefined && typeof t.icon !== 'string') throw bad(`${at}.icon must be a string`)
  })
}

/** `current`: the stored settings, on a live edit (applySettingsPatch); absent for a whole settings object (an import). */
function checkValue(key: string, value: unknown, field: string, plugins?: PluginSettingRules, current?: ProjectSettings): void {
  if (!isCoreSettingsKey(key)) {
    const kind = plugins?.kind(key)
    if (!kind) throw codedError('BAD_REQUEST', `${field}.${key} is not a project setting`)
    if (typeof value !== 'string') throw codedError('BAD_REQUEST', `${field}.${key} must be ${KIND_TEXT[kind]}`)
    const problem = plugins!.check(key, value)
    if (problem) throw codedError('BAD_REQUEST', `${field}.${key}: ${problem}`)
    return
  }
  const kind = SETTINGS_KINDS[key]
  const ok =
    kind === 'string' ? typeof value === 'string'
    : kind === 'boolean' ? typeof value === 'boolean'
    : kind === 'array' ? Array.isArray(value)
    : kind === 'stringArray' ? Array.isArray(value) && value.every((v) => typeof v === 'string')
    : kind === 'count' ? Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_STACK_LIMIT
    : isRecord(value)
  if (!ok) throw codedError('BAD_REQUEST', `${field}.${key} must be ${KIND_TEXT[kind]}`)
  assertNoProtoKeys(value, `${field}.${key}`)
  // Without the plugins' rules (a server with no plugins: tests), any well-formed agent id.
  if (key === 'sessionTypes') {
    const knownAgent = plugins?.knownAgent ? (id: string) => plugins.knownAgent!(id) : (id: string) => AGENT_ID_RE.test(id)
    checkSessionTypes(value as unknown[], `${field}.${key}`, knownAgent, current?.sessionTypes)
  }
  if (key === 'plugins') {
    const problem = pluginSettingsProblem(value as Record<string, unknown>)
    if (problem) throw codedError('BAD_REQUEST', `${field}.plugins: ${problem}`)
    // A live edit may not switch a required plugin off (plugins A1b). An import may, and a resent
    // stored `false` (an old client sends the whole map) passes: either way it is ignored, still on.
    if (current) {
      const was = current.plugins
      const off = Object.entries(value as Record<string, { enabled: boolean }>).find(
        ([id, entry]) => entry.enabled === false && plugins?.required?.(id) === true && !(was && Object.hasOwn(was, id) && was[id]?.enabled === false)
      )
      if (off) throw codedError('BAD_REQUEST', `${field}.plugins.${off[0]}: it is always on and can't be turned off`)
    }
  }
}

/** One setting's value, checked as `project.updateSettings` checks it (`current`: the stored settings). Throws BAD_REQUEST. */
export function checkSetting(key: string, value: unknown, field: string, plugins?: PluginSettingRules, current?: ProjectSettings): void {
  checkValue(key, value, field, plugins, current)
}

/** A whole settings object (from an import). */
export function validateSettings(value: unknown, field: string, plugins?: PluginSettingRules): ProjectSettings {
  if (!isRecord(value)) throw codedError('BAD_REQUEST', `${field} must be an object`)
  for (const [key, v] of Object.entries(value)) if (v !== undefined) checkValue(key, v, field, plugins)
  return value as ProjectSettings
}

/** Shallow merge; a key set to null is removed. Returns a new object. */
export function applySettingsPatch(current: ProjectSettings, patch: Record<string, unknown>, plugins?: PluginSettingRules): ProjectSettings {
  const next: Record<string, unknown> = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      if (!isSettingsKey(key, plugins)) throw codedError('BAD_REQUEST', `settings.${key} is not a project setting`)
      delete next[key]
    } else if (value !== undefined) {
      checkValue(key, value, 'settings', plugins, current)
      next[key] = value
    }
  }
  return next as ProjectSettings
}

/** The ids of a tag list; entries without a string id name no tag. */
function tagIds(tags: unknown): Set<string> {
  const ids = new Set<string>()
  if (Array.isArray(tags)) for (const t of tags) if (isRecord(t) && typeof t.id === 'string') ids.add(t.id)
  return ids
}

/**
 * The tag cascade of a settings patch (Settings' setWorktreeTags and
 * setCustomTags): when the patch sets `worktreeTags` (or removes it, which
 * brings back DEFAULT_WORKTREE_TAGS), every branch whose `tag` is not in the new
 * list becomes untagged; when it sets or removes `customTags`, every branch keeps
 * only the custom tag ids still listed, and an emptied list is dropped. A branch
 * left with no data is dropped, as `branch.*` does. A patch that does not name
 * either key changes nothing. `settings` is the project's settings after the
 * patch. Returns the repositories, the unchanged ones as they were.
 */
export function pruneDeletedTags(repositories: Repository[], settings: ProjectSettings, patch: Record<string, unknown>): Repository[] {
  return pruneDeletedTagsReporting(repositories, settings, patch).repositories
}

/** What a tag cascade took off one branch */
export interface RemovedTags {
  repoId: string
  branch: string
  tag?: string
  customTags: string[]
}

/** pruneDeletedTags, also saying which tag and custom tag ids it took off which branches */
export function pruneDeletedTagsReporting(
  repositories: Repository[],
  settings: ProjectSettings,
  patch: Record<string, unknown>
): { repositories: Repository[]; removed: RemovedTags[] } {
  const removed: RemovedTags[] = []
  const tags = Object.hasOwn(patch, 'worktreeTags') && patch.worktreeTags !== undefined
    ? tagIds(settings.worktreeTags ?? DEFAULT_WORKTREE_TAGS)
    : undefined
  const custom = Object.hasOwn(patch, 'customTags') && patch.customTags !== undefined ? tagIds(settings.customTags) : undefined
  if (!tags && !custom) return { repositories, removed }
  const next = repositories.map((repo) => {
    let branchData: Record<string, BranchData> | undefined
    for (const [branch, data] of Object.entries(repo.branchData)) {
      const dropTag = tags !== undefined && data.tag !== undefined && !tags.has(data.tag)
      const kept = custom && data.customTags?.filter((id) => custom.has(id))
      const dropCustom = kept !== undefined && kept.length !== data.customTags!.length
      if (!dropTag && !dropCustom) continue
      const nextData: BranchData = { ...data }
      if (dropTag) delete nextData.tag
      if (dropCustom && kept.length > 0) nextData.customTags = kept
      else if (dropCustom) delete nextData.customTags
      removed.push({
        repoId: repo.id,
        branch,
        ...(dropTag ? { tag: data.tag } : {}),
        customTags: dropCustom ? data.customTags!.filter((id) => !custom!.has(id)) : []
      })
      branchData ??= { ...repo.branchData }
      if (Object.keys(nextData).length === 0) delete branchData[branch]
      else branchData[branch] = nextData
    }
    return branchData ? { ...repo, branchData } : repo
  })
  return { repositories: next, removed }
}
