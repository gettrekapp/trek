// Plugins' tabs in a tab row (sessionTabs slot, shell terminals), decided: which there are, by their
// window-wide id, and which one the row shows. Pure: pluginTabs.tsx renders what this picks.
import type { ClientPlugin, ClientPluginHost, PluginTab, SessionTabsSlot } from '../../../shared/plugins/client.ts'

/** A plugin tab's id in the window and the store's `pluginTab`: `<pluginId>:<key>` */
export const pluginTabId = (pluginId: string, key: string): string => `${pluginId}:${key}`

export interface PluginTabSource {
  plugin: Pick<ClientPlugin, 'manifest' | 'slots'>
  host: ClientPluginHost
}

export interface CollectedPluginTab<S extends PluginTabSource> {
  source: S
  slot: SessionTabsSlot
  tab: PluginTab
  /** `<pluginId>:<key>` */
  id: string
}

export type TabLog = (message: string, err: unknown) => void

/**
 * Each source's tabs for the row (null: the Global panel), in source order. A plugin whose tabs()
 * throws, or answers with something other than an array, adds none and is logged; the row goes on.
 */
export function collectPluginTabs<S extends PluginTabSource>(
  sources: readonly S[],
  worktreeId: string | null,
  log: TabLog = (message, err) => console.error(message, err)
): CollectedPluginTab<S>[] {
  return sources.flatMap((source) => {
    const slot = source.plugin.slots?.sessionTabs
    if (!slot) return []
    const pluginId = source.plugin.manifest.id
    let tabs: unknown
    try {
      tabs = slot.tabs(source.host, worktreeId)
    } catch (err) {
      log(`[plugin ${pluginId}] its tabs failed`, err)
      return []
    }
    if (!Array.isArray(tabs)) {
      log(`[plugin ${pluginId}] its tabs are not a list`, tabs)
      return []
    }
    return (tabs as PluginTab[])
      .filter((tab) => tab && typeof tab.key === 'string')
      .map((tab) => ({ source, slot, tab, id: pluginTabId(pluginId, tab.key) }))
  })
}

/** The plugin tab a row shows: the chosen one while it still exists; else none (the session tab shows) */
export function shownPluginTabId(tabs: readonly { id: string }[], chosen: string | null | undefined): string | null {
  return chosen && tabs.some((t) => t.id === chosen) ? chosen : null
}

/**
 * The store's `pluginTab` with the row's plugin tab set to `id` (null: none, its session tab shows);
 * the same object when that changes nothing, so selectors over it don't re-render.
 */
export function withPluginTab(map: Readonly<Record<string, string>>, rowId: string, id: string | null): Record<string, string> {
  if ((Object.hasOwn(map, rowId) ? map[rowId] : null) === id) return map as Record<string, string>
  const { [rowId]: _old, ...rest } = map
  return id === null ? rest : { ...rest, [rowId]: id }
}

/**
 * The store's `pluginTab` after the user closed plugin tab `closedId` in row `rowId`: the row's choice goes at
 * once when it was that tab (its session shows and counts as in view now, not after the grace); else unchanged.
 */
export function withPluginTabClosed(map: Readonly<Record<string, string>>, rowId: string, closedId: string): Record<string, string> {
  return Object.hasOwn(map, rowId) && map[rowId] === closedId ? withPluginTab(map, rowId, null) : (map as Record<string, string>)
}

/** A row's plugin tab ids as one string, stable across renders while they don't change (a memo or effect key) */
export const pluginTabIdsKey = (ids: readonly string[]): string => ids.join('\u0000')

/** pluginTabIdsKey's ids back */
export const pluginTabIdsFromKey = (key: string): string[] => (key === '' ? [] : key.split('\u0000'))

/** A plugin tab id's plugin and key (plugin ids hold no ':', keys may); null for one that isn't */
export function splitPluginTabId(id: string): { pluginId: string; key: string } | null {
  const at = id.indexOf(':')
  return at > 0 && at < id.length - 1 ? { pluginId: id.slice(0, at), key: id.slice(at + 1) } : null
}

/** How long a chosen plugin tab may be missing from its row's list (just opened, not listed yet) before the choice goes */
export const PLUGIN_TAB_GRACE_MS = 2000

export interface ChoiceCheck {
  /** The store's pluginTab for the row */
  chosen: string | null | undefined
  /** The row's tabs list it now */
  listed: boolean
  /** The list can't be trusted now (the server is offline, the worktree not mapped yet): keep the choice, restart the grace after */
  paused: boolean
  /** Since when it has been missing, as the last check said; null: it wasn't */
  missingSince: number | null
  now: number
  graceMs?: number
}

export interface ChoiceVerdict {
  missingSince: number | null
  /** Clear the row's choice now: the session tab shows and counts as in view again */
  clear: boolean
  /** Check again after this long (the grace runs out then); null: no need */
  recheckInMs: number | null
}

/**
 * Whether a row's chosen plugin tab is gone: missing from a trusted list for the whole grace. A tab
 * the user closed goes after the grace too (the row shows its session tab at once meanwhile).
 */
export function staleChoice(c: ChoiceCheck): ChoiceVerdict {
  if (!c.chosen || c.listed || c.paused) return { missingSince: null, clear: false, recheckInMs: null }
  const since = c.missingSince ?? c.now
  const left = (c.graceMs ?? PLUGIN_TAB_GRACE_MS) - (c.now - since)
  return left <= 0 ? { missingSince: null, clear: true, recheckInMs: null } : { missingSince: since, clear: false, recheckInMs: left }
}

export type RowTabStep = { session: string } | { plugin: string }

/**
 * ⌘{ / ⌘}: the tab `step` away in a row whose session tabs come first and its plugin tabs after, wrapping.
 * The current one is the shown plugin tab, else the active session; none of them: the first (or last). Null: no tabs.
 */
export function cycleRowTabs(
  sessions: readonly string[],
  plugins: readonly string[],
  activeSession: string | undefined,
  shownPlugin: string | null | undefined,
  step: -1 | 1
): RowTabStep | null {
  const all = [...sessions.map((id) => ({ session: id }) as RowTabStep), ...plugins.map((id) => ({ plugin: id }) as RowTabStep)]
  if (all.length === 0) return null
  const index = shownPlugin ? sessions.length + plugins.indexOf(shownPlugin) : activeSession === undefined ? -1 : sessions.indexOf(activeSession)
  const valid = shownPlugin ? plugins.includes(shownPlugin) : index >= 0
  if (!valid) return all[step > 0 ? 0 : all.length - 1]
  return all[(index + step + all.length) % all.length]
}

/**
 * Each mounted row's plugin tabs as it shows them (by store row id: an instance's, or GLOBAL_WORKTREE_ID), for
 * what acts on a row outside React: ⌘W and ⌘{ / ⌘}. Written by useShownPluginTab.
 */
const rows = new Map<string, { ids: readonly string[]; shown: string | null }>()

export function setRowPluginTabs(rowId: string, ids: readonly string[], shown: string | null): void {
  rows.set(rowId, { ids, shown })
}

export function forgetRowPluginTabs(rowId: string): void {
  rows.delete(rowId)
}

/** The row's plugin tabs and the one it shows; none for a row not mounted */
export function rowPluginTabs(rowId: string): { ids: readonly string[]; shown: string | null } {
  return rows.get(rowId) ?? { ids: [], shown: null }
}
