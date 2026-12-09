// Plugins' tabs in a worktree's or the Global panel's row (sessionTabs slot, shell terminals): which there are, their
// buttons (select, rename, close), their panes and the + ▾ menu's items. pluginTabIds.ts decides; this renders.
import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useAppStore } from '../store'
import { PluginScope, pluginEntriesNow, usePluginEntries, type PluginEntry } from './PluginHost'
import { activeSlotEntries } from './slots.ts'
import {
  collectPluginTabs,
  forgetRowPluginTabs,
  pluginTabId,
  pluginTabIdsFromKey,
  pluginTabIdsKey,
  setRowPluginTabs,
  shownPluginTabId,
  splitPluginTabId,
  staleChoice,
  withPluginTabClosed,
  type CollectedPluginTab
} from './pluginTabIds.ts'

export type ShownPluginTab = CollectedPluginTab<PluginEntry>

/** Where a row's plugin tabs are: the server's worktree id, null for the Global panel; undefined for none (not mapped yet) */
export type PluginTabPlace = string | null | undefined

/** What failed already: the window renders often, so each failure is logged once */
const warned = new Set<string>()
const logOnce = (message: string, err: unknown): void => {
  if (warned.has(message)) return
  warned.add(message)
  console.error(message, err)
}

/** The active plugins that fill the slot, the same array while they don't change */
function useTabEntries(): PluginEntry[] {
  const all = usePluginEntries()
  return useMemo(() => activeSlotEntries(all, 'sessionTabs'), [all])
}

/** The active plugins' tabs for a row, kept current */
export function usePluginTabs(place: PluginTabPlace): ShownPluginTab[] {
  const entries = useWatchedTabEntries()
  if (place === undefined) return []
  return collectPluginTabs(entries, place, logOnce)
}

/** Every row's plugin tabs, kept current (the sidebar's rows, which can't each call usePluginTabs) */
export function usePluginTabsOf(): (place: PluginTabPlace) => ShownPluginTab[] {
  const entries = useWatchedTabEntries()
  return (place) => (place === undefined ? [] : collectPluginTabs(entries, place, logOnce))
}

/** The active sessionTabs entries, re-rendering when any plugin's tabs change */
function useWatchedTabEntries(): PluginEntry[] {
  const entries = useTabEntries()
  const [, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    const offs: (() => void)[] = []
    for (const e of entries) {
      try {
        const off = e.plugin.slots!.sessionTabs!.subscribe(e.host, bump)
        if (typeof off === 'function') offs.push(off)
      } catch (err) {
        console.error(`[plugin ${e.plugin.manifest.id}] its tabs subscription failed`, err)
      }
    }
    return () =>
      offs.forEach((off) => {
        try {
          off()
        } catch (err) {
          console.error('[plugin] a tabs unsubscribe failed', err)
        }
      })
  }, [entries])
  return entries
}

/**
 * The plugin tab a row shows (the store's `pluginTab[rowId]` while its tabs list it), or null. A choice
 * missing from the row's list for the whole grace (closed, its plugin turned off, an open whose tab never
 * came) is cleared, so the row's session counts as in view again; not while the list can't be trusted
 * (the server offline, the worktree not mapped yet: `place` undefined). Publishes the row's tabs for
 * ⌘W and ⌘{ / ⌘} (rowPluginTabs).
 */
export function useShownPluginTab(rowId: string | null, place: PluginTabPlace, tabs: readonly ShownPluginTab[]): string | null {
  const chosen = useAppStore((s) => (rowId === null ? undefined : s.pluginTab[rowId]))
  const offline = useAppStore((s) => s.serverOffline)
  const shown = shownPluginTabId(tabs, chosen)
  const listed = shown !== null
  const paused = offline || place === undefined
  const missingSince = useRef<number | null>(null)
  const [recheck, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    const verdict = staleChoice({ chosen, listed, paused, missingSince: missingSince.current, now: Date.now() })
    missingSince.current = verdict.missingSince
    if (verdict.clear && rowId !== null) useAppStore.getState().setPluginTab(rowId, null)
    if (verdict.recheckInMs === null) return
    const timer = setTimeout(bump, verdict.recheckInMs)
    return () => clearTimeout(timer)
  }, [rowId, chosen, listed, paused, recheck])
  // `tabs` is a new array each render: key on the ids themselves, so the row is published only when they change.
  const idsKey = pluginTabIdsKey(tabs.map((t) => t.id))
  useEffect(() => {
    if (rowId === null) return
    setRowPluginTabs(rowId, pluginTabIdsFromKey(idsKey), shown)
    return () => forgetRowPluginTabs(rowId)
  }, [rowId, idsKey, shown])
  return shown
}

/** The user closed plugin tab `id` in row `rowId`: when the row showed it, its session shows and counts as in view at once */
function clearClosedChoice(rowId: string | null, id: string): void {
  if (rowId === null) return
  useAppStore.setState((state) => ({ pluginTab: withPluginTabClosed(state.pluginTab, rowId, id) }))
}

/**
 * Closes a plugin tab by its id, outside React (⌘W on a row whose plugin tab is shown), and drops it as row
 * `rowId`'s choice. False when no active plugin owns it: nothing happens then, the row's session is never
 * closed in its place.
 */
export function closePluginTab(id: string, rowId: string | null = null): boolean {
  const parts = splitPluginTabId(id)
  if (!parts) return false
  const entry = activeSlotEntries(pluginEntriesNow(), 'sessionTabs').find((e) => e.plugin.manifest.id === parts.pluginId)
  if (!entry) return false
  try {
    entry.plugin.slots!.sessionTabs!.close(entry.host, parts.key)
    clearClosedChoice(rowId, id)
  } catch (err) {
    console.error(`[plugin ${parts.pluginId}] its close failed`, err)
  }
  return true
}

export interface PluginTabMenuItem {
  key: string
  label: string
  description: string
  onPick: () => void
}

/** The + ▾ menu's items for the active plugins' tabs; `onOpened` gets the new tab's id (`<pluginId>:<key>`) */
export function usePluginTabMenuItems(place: PluginTabPlace, onOpened: (id: string) => void): PluginTabMenuItem[] {
  const entries = useTabEntries()
  if (place === undefined) return []
  return entries.map((entry) => {
    const slot = entry.plugin.slots!.sessionTabs!
    const pluginId = entry.plugin.manifest.id
    const label = String(slot.menuItem?.label ?? pluginId)
    return {
      key: pluginId,
      label,
      description: String(slot.menuItem?.description ?? ''),
      onPick: () => {
        // A throw before its promise counts as a rejection.
        Promise.resolve()
          .then(() => slot.open(entry.host, place))
          .then(
            (key) => onOpened(pluginTabId(pluginId, key)),
            (err: unknown) => void entry.host.showError(`Could not open ${label}`, err instanceof Error ? err.message : String(err))
          )
      }
    }
  })
}

interface ButtonsProps {
  /** The store's row id (an instance's, or GLOBAL_WORKTREE_ID); null: none */
  rowId: string | null
  tabs: readonly ShownPluginTab[]
  shownId: string | null
  offline: boolean
  /** The row's tab class: 'session-tab' or 'global-tab' */
  tabClass: 'session-tab' | 'global-tab'
  onSelect: (id: string) => void
}

/** The plugin tabs' buttons: click selects, double-click renames, × (or a middle click) closes */
export function PluginTabButtons({ rowId, tabs, shownId, offline, tabClass, onSelect }: ButtonsProps): React.JSX.Element {
  const [editing, setEditingState] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  // The edit in progress, read synchronously: Enter commits and ends it, so the blur that follows (the input
  // unmounting) finds none and commits nothing a second time.
  const editingRef = useRef<string | null>(null)
  const setEditing = (id: string | null): void => {
    editingRef.current = id
    setEditingState(id)
  }
  useEffect(() => {
    if (offline) setEditing(null)
  }, [offline])
  const call = (t: ShownPluginTab, what: string, run: () => void): boolean => {
    try {
      run()
      return true
    } catch (err) {
      console.error(`[plugin ${t.source.plugin.manifest.id}] its ${what} failed`, err)
      return false
    }
  }
  const commit = (t: ShownPluginTab): void => {
    if (editingRef.current !== t.id) return
    const title = draft.trim()
    if (title && title !== t.tab.title) call(t, 'rename', () => t.slot.rename(t.source.host, t.tab.key, title))
    setEditing(null)
  }
  const close = (t: ShownPluginTab): void => {
    if (!offline && call(t, 'close', () => t.slot.close(t.source.host, t.tab.key))) clearClosedChoice(rowId, t.id)
  }
  return (
    <>
      {tabs.map((t) => (
        <div
          key={t.id}
          className={`${tabClass} plugin-tab ${t.id === shownId ? 'active' : ''} ${t.tab.exited ? 'status-exited' : ''}`}
          data-plugin-tab={t.id}
          onClick={() => onSelect(t.id)}
          onDoubleClick={() => {
            if (offline) return
            setEditing(t.id)
            setDraft(t.tab.title)
          }}
          onMouseDown={(e) => {
            if (e.button === 1) e.preventDefault()
          }}
          onAuxClick={(e) => {
            if (e.button === 1) close(t)
          }}
          title="Double-click to rename"
        >
          {t.tab.glyph && <span className="plugin-tab-glyph">{t.tab.glyph}</span>}
          {editing === t.id ? (
            <input
              className="tab-title-input"
              value={draft}
              autoFocus
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => commit(t)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit(t)
                if (e.key === 'Escape') setEditing(null)
              }}
              onMouseDown={(e) => e.stopPropagation()}
            />
          ) : (
            <span className={tabClass === 'global-tab' ? 'global-tab-title' : 'session-tab-title'}>{t.tab.title}</span>
          )}
          <span
            className={`session-tab-close ${offline ? 'disabled' : ''}`}
            title={offline ? 'Server disconnected' : 'Close'}
            onClick={(e) => {
              e.stopPropagation()
              close(t)
            }}
          >
            ×
          </span>
        </div>
      ))}
    </>
  )
}

/** The plugin tabs' panes, each in its plugin's scope (a pane that throws hides itself, not the row) */
export function PluginTabPanes({ tabs, shownId }: { tabs: readonly ShownPluginTab[]; shownId: string | null }): React.JSX.Element {
  return (
    <>
      {tabs.map((t) => {
        const Pane = t.slot.Pane
        return (
          <PluginScope key={`${t.source.key}:${t.tab.key}`} entry={t.source}>
            <Pane tabKey={t.tab.key} visible={t.id === shownId} />
          </PluginScope>
        )
      })}
    </>
  )
}
