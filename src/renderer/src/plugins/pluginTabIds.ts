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

/** A plugin tab id's plugin and key (plugin ids hold no ':', keys may); null for one that isn't */
export function splitPluginTabId(id: string): { pluginId: string; key: string } | null {
  const at = id.indexOf(':')
  return at > 0 && at < id.length - 1 ? { pluginId: id.slice(0, at), key: id.slice(at + 1) } : null
}
