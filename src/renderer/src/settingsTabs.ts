// The Settings page's tabs. Pure: SettingsPanel renders what this picks.

export interface SettingsTab {
  id: string
  label: string
}

/** A core tab's id, or a plugin's (`plugin:<id>`, plugins E3) */
export type SettingsTabId = string

export const SETTINGS_TABS: readonly SettingsTab[] = [
  { id: 'usage', label: 'Usage' },
  { id: 'general', label: 'General' },
  { id: 'agents', label: 'Agents' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'worktrees', label: 'Worktrees' },
  { id: 'servers', label: 'Servers' },
  { id: 'plugins', label: 'Plugins' }
]

/**
 * The tabs to show: Usage first where the server reports usage (feature `agentUsage`), the plugins'
 * repository settings tabs (plugins E3) right before Plugins, Plugins where there is one to list, Servers
 * after Worktrees where the server can have worker servers (feature `worker`).
 */
export function visibleSettingsTabs(has: {
  plugins: boolean
  usage?: boolean
  servers?: boolean
  pluginTabs?: readonly SettingsTab[]
}): SettingsTab[] {
  const core = SETTINGS_TABS.filter(
    (t) => t.id !== 'plugins' && (t.id !== 'usage' || has.usage === true) && (t.id !== 'servers' || has.servers === true)
  )
  return [...core, ...(has.pluginTabs ?? []), ...(has.plugins ? SETTINGS_TABS.filter((t) => t.id === 'plugins') : [])]
}

/** The tab on screen: the chosen one while it shows, else (nothing chosen yet, or it is gone) the first one shown. */
export function resolveSettingsTab(chosen: SettingsTabId | null, visible: readonly SettingsTab[]): SettingsTabId {
  return chosen !== null && visible.some((t) => t.id === chosen) ? chosen : (visible[0]?.id ?? 'general')
}

/** The tab a key in the strip moves to; null where it moves nowhere (an end, or another key). */
export function nextSettingsTab(visible: readonly SettingsTab[], current: SettingsTabId, key: string): SettingsTabId | null {
  const at = visible.findIndex((t) => t.id === current)
  const to =
    key === 'ArrowRight' ? at + 1 : key === 'ArrowLeft' ? at - 1 : key === 'Home' ? 0 : key === 'End' ? visible.length - 1 : -1
  if (at < 0 || to === at) return null
  return visible[to]?.id ?? null
}
