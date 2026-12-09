// Which plugins fill a slot (campsite): the active ones that have it, in built-in order; and the
// plugins' worktree slots, decided (plugins E3): which Run-menu entries show for a worktree and the
// Run button's dot. Pure: WorktreeSlots.tsx renders what this picks.
import type { ClientPlugin, ClientPluginHost, PluginMenuItem, PluginPanelEntry, PluginRunDot, PluginSlotName, PluginWorktree } from '../../../shared/plugins/client.ts'
import { pluginActive, type PluginStatus } from './presence.ts'

interface SlotEntry {
  plugin: Pick<ClientPlugin, 'slots'>
  status: PluginStatus
}

export function activeSlotEntries<E extends SlotEntry>(entries: readonly E[], name: PluginSlotName): E[] {
  return entries.filter((e) => pluginActive(e.status) && e.plugin.slots?.[name])
}

/** For a slot only one plugin may fill (sessionIndicator) */
export function firstActiveSlot<E extends SlotEntry>(entries: readonly E[], name: PluginSlotName): E | undefined {
  return activeSlotEntries(entries, name)[0]
}

/** A plugin and its host in this window */
export interface SlotSource {
  plugin: ClientPlugin
  host: ClientPluginHost
}

/** A shown Run-menu entry: the panel it opens is `panelId` */
export interface PluginPanel {
  pluginId: string
  panelId: `plugin:${string}`
  entry: PluginPanelEntry
}

/** A plugin's panel or Settings tab id in the window: `plugin:<id>` */
export const pluginSlotId = (pluginId: string): `plugin:${string}` => `plugin:${pluginId}`

export type Log = (message: string, err?: unknown) => void

const consoleLog: Log = (message, err) => console.error(message, err)

/** The plugins already warned about, by plugin and what failed: the window renders often, so each is logged once. */
const warned = new Set<string>()

function warnOnce(pluginId: string, what: string, message: string, err: unknown, log: Log): void {
  const key = `${pluginId} ${what}`
  if (warned.has(key)) return
  warned.add(key)
  log(message, err)
}

const DOTS: readonly PluginRunDot[] = ['running', 'exited', 'attention']

/** A plugin's entry as plain data the window can stringify and render: a string label, a string title, a known dot. */
function normalEntry(raw: PluginPanelEntry): PluginPanelEntry {
  const label = String(raw.label)
  const title: unknown = raw.title
  const dot: unknown = raw.dot
  return {
    label,
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof dot === 'string' && (DOTS as readonly string[]).includes(dot) ? { dot: dot as PluginRunDot } : {})
  }
}

/**
 * Each plugin's Run-menu entry for the worktree, in plugin order, normalised; one whose `entry`
 * throws (or whose label can't be read) is left out, warned about once.
 */
export function panelEntries(sources: readonly SlotSource[], worktree: PluginWorktree | undefined, log: Log = consoleLog): PluginPanel[] {
  if (!worktree) return []
  return sources.flatMap(({ plugin, host }) => {
    const slot = plugin.slots?.worktreePanel
    if (!slot) return []
    try {
      const entry = slot.entry(host, worktree)
      return entry && typeof entry === 'object'
        ? [{ pluginId: plugin.manifest.id, panelId: pluginSlotId(plugin.manifest.id), entry: normalEntry(entry) }]
        : []
    } catch (err) {
      warnOnce(plugin.manifest.id, 'entry', `[plugin ${plugin.manifest.id}] its Run menu entry failed and is left out`, err, log)
      return []
    }
  })
}

/** A plugin's entry in a worktree's menus, with its plugin's id */
export interface PluginMenuEntry {
  pluginId: string
  label: string
  title?: string
  disabled: boolean
  run(): void
}

/**
 * Each plugin's entries for the worktree's menus (learn plugin), in plugin order; a plugin whose
 * `items` throws is left out, warned about once; malformed items (no string label or no run) are dropped.
 */
export function menuItems(sources: readonly SlotSource[], worktree: PluginWorktree | undefined, log: Log = consoleLog): PluginMenuEntry[] {
  if (!worktree) return []
  return sources.flatMap(({ plugin, host }) => {
    const slot = plugin.slots?.worktreeMenu
    if (!slot) return []
    try {
      const items: unknown = slot.items(host, worktree)
      return (Array.isArray(items) ? (items as unknown[]) : [])
        .filter((i): i is PluginMenuItem => !!i && typeof i === 'object' && typeof (i as PluginMenuItem).label === 'string' && typeof (i as PluginMenuItem).run === 'function')
        .map((i) => ({
          pluginId: plugin.manifest.id,
          label: i.label,
          ...(typeof i.title === 'string' ? { title: i.title } : {}),
          disabled: i.disabled === true,
          run: () => i.run()
        }))
    } catch (err) {
      warnOnce(plugin.manifest.id, 'menu', `[plugin ${plugin.manifest.id}] its worktree menu items failed and are left out`, err, log)
      return []
    }
  })
}

/** Which of a plugin's own subscriptions `subscribeAll` takes: its Run-menu entry's, or another slot's */
export interface SlotSubscription {
  subscribe(plugin: ClientPlugin, listener: () => void): unknown
  has(plugin: ClientPlugin): boolean
  what: string
}

const RUN_MENU: SlotSubscription = {
  has: (plugin) => !!plugin.slots?.worktreePanel,
  subscribe: (plugin, listener) => plugin.slots!.worktreePanel!.subscribe(listener),
  what: 'Run menu subscription'
}

/** The worktree menus' subscription (learn plugin), for `subscribeAll` */
export const WORKTREE_MENU: SlotSubscription = {
  has: (plugin) => !!plugin.slots?.worktreeMenu,
  subscribe: (plugin, listener) => plugin.slots!.worktreeMenu!.subscribe(listener),
  what: 'worktree menu subscription'
}

/**
 * Subscribes `listener` to each plugin's own state behind its Run-menu entry (or `slot`'s) and to its
 * host's repositories. A subscribe that throws is warned about once; one that returns no function, and
 * an unsubscribe that throws (logged), change nothing else. Returns the unsubscribe of them all.
 */
export function subscribeAll(sources: readonly SlotSource[], listener: () => void, log: Log = consoleLog, slot: SlotSubscription = RUN_MENU): () => void {
  const offs: { pluginId: string; off: () => void }[] = []
  const add = (pluginId: string, subscribe: () => unknown, what: string): void => {
    try {
      const off = subscribe()
      if (typeof off === 'function') offs.push({ pluginId, off: off as () => void })
    } catch (err) {
      warnOnce(pluginId, what, `[plugin ${pluginId}] its ${what} failed`, err, log)
    }
  }
  for (const { plugin, host } of sources) {
    const id = plugin.manifest.id
    if (slot.has(plugin)) add(id, () => slot.subscribe(plugin, listener), slot.what)
    add(id, () => host.onReposChanged(listener), 'repositories subscription')
  }
  return () => {
    for (const { pluginId, off } of offs) {
      try {
        off()
      } catch (err) {
        log(`[plugin ${pluginId}] its unsubscribe failed`, err)
      }
    }
  }
}

/** The Run button's dot: busy anywhere is attention, else running anywhere is running, else exited. */
export function runDot(dots: readonly (PluginRunDot | undefined)[]): PluginRunDot {
  if (dots.includes('attention')) return 'attention'
  return dots.includes('running') ? 'running' : 'exited'
}
