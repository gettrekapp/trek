// The worktreeSide column's state (S1b-1): whether a plugin's column is open and how wide, per
// project and plugin in the window's storage; the width clamped so the terminal card keeps its
// room; a store whose changes re-render the column when the chip toggles it; and which plugin's
// column shows. Pure: WorktreeSlots.tsx renders what this decides.
import type { ClientPlugin, WorktreeSideSlot } from '../../../shared/plugins/client.ts'
import { pluginActive, type PluginStatus } from './presence.ts'

/** The window's storage, as much of it as the column needs (localStorage in the window) */
export interface SideStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

type SlotSize = Pick<WorktreeSideSlot, 'defaultWidth' | 'minWidth' | 'maxWidth'>

export interface SideSnapshot {
  open: boolean
  width: number
}

export interface SideState {
  read(): SideSnapshot
  setOpen(open: boolean): void
  setWidth(width: number): void
  toggle(): void
}

/**
 * The row's width the column never takes: the terminal card's 320 px, its 24 px left gutter, the
 * 12 px between it and the column (`.has-side`), and the column's 24 px right gutter. styles.css's
 * `.worktree-side` max-width says the same.
 */
export const TERMINAL_RESERVE = 320 + 24 + 12 + 24

/** The terminal card keeps its 320 px and the gutters; within that, min/max from the slot. */
export function clampWidth(width: number, slot: { minWidth: number; maxWidth: number }, rowWidth: number): number {
  const upper = Math.max(0, Math.min(slot.maxWidth, rowWidth - TERMINAL_RESERVE))
  return Math.max(Math.min(slot.minWidth, upper), Math.min(width, upper))
}

/** A plugin's column in a project: closed and `defaultWidth` until set; unreadable storage reads as the defaults, unwritable is not kept. */
export function sideState(storage: SideStorage, pluginId: string, projectId: string, slot: SlotSize, changed: () => void = () => {}): SideState {
  const prefix = `trek.worktreeSide.${pluginId}.${projectId}`
  const get = (key: string): string | null => {
    try {
      return storage.getItem(`${prefix}.${key}`)
    } catch {
      return null
    }
  }
  const set = (key: string, value: string): void => {
    try {
      storage.setItem(`${prefix}.${key}`, value)
    } catch {
      // Not kept: the column is as it was when the window opens again
    }
    changed()
  }
  const read = (): SideSnapshot => {
    const raw = get('width')
    const width = raw === null ? NaN : Number(raw)
    return { open: get('open') === '1', width: Number.isFinite(width) && width > 0 ? width : slot.defaultWidth }
  }
  return {
    read,
    setOpen: (open) => set('open', open ? '1' : '0'),
    setWidth: (width) => set('width', String(Math.round(width))),
    toggle: () => set('open', read().open ? '0' : '1')
  }
}

/** The columns' states over one storage, with a change feed (one per window) */
export interface SideStore {
  state(pluginId: string, projectId: string, slot: SlotSize): SideState
  subscribe(listener: () => void): () => void
  /** Changes on every write: useSyncExternalStore's snapshot */
  version(): number
}

/** Calls `onKey` with each storage key another window changed (null: storage cleared); returns the unwatch */
export type WatchStorage = (onKey: (key: string | null) => void) => () => void

const KEY_PREFIX = 'trek.worktreeSide.'

/** `watch` (the window's `storage` event) is held only while something subscribes. */
export function sideStore(storage: SideStorage, watch?: WatchStorage): SideStore {
  const listeners = new Set<() => void>()
  let version = 0
  let unwatch: (() => void) | undefined
  const changed = (): void => {
    version++
    for (const listener of [...listeners]) listener()
  }
  return {
    state: (pluginId, projectId, slot) => sideState(storage, pluginId, projectId, slot, changed),
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1 && watch) {
        unwatch = watch((key) => {
          if (key === null || key.startsWith(KEY_PREFIX)) changed()
        })
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return
        unwatch?.()
        unwatch = undefined
      }
    },
    version: () => version
  }
}

interface SideEntry {
  plugin: Pick<ClientPlugin, 'slots'>
  status: PluginStatus
}

/** The column that shows: the first active plugin with a worktreeSide whose column is open (at most one shows). */
export function pickSideSlot<E extends SideEntry>(entries: readonly E[], isOpen: (entry: E) => boolean): E | undefined {
  return entries.find((e) => pluginActive(e.status) && !!e.plugin.slots?.worktreeSide && isOpen(e))
}
