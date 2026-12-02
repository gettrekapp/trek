// The campsite plugin's React hooks: the host's sessions, a shared slow clock for chores, its
// prefs, whether this window's strip is collapsed, the camp's snapshot and the seen heartbeat, a session's hiker look (wearing its member's
// gear), the sessions' latest tool calls (part 4), the window's project's notes (part 5), the
// document's visibility, reduced motion and an element's width.
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ClientPluginHost, PluginSession } from '../../../src/shared/plugins/client.ts'
import type { CampSnapshot } from '../shared/camp.ts'
import { sessionKit } from '../shared/crew.ts'
import { kitOf, lookFor, withKit, type Look } from '../shared/hiker.ts'
import type { HikerTool } from '../shared/pose.ts'
import type { CampsitePrefKey, CampsitePrefs } from '../shared/prefs.ts'
import type { Hemisphere } from '../shared/world.ts'
import { campers } from '../shared/campers.ts'
import { campStore, type NotesState } from './campStore.ts'
import { prefsStore, type PrefsSnapshot } from './prefsStore.ts'

/** The sessions at camp: the host's, less the automations' run tabs */
export function useSessions(host: ClientPluginHost): readonly PluginSession[] {
  return useSyncExternalStore(host.onSessionsChanged, () => campers(host.sessions()))
}

/** A session at camp; undefined for an automation's run tab (no hiker on its bar either) */
export function useSession(host: ClientPluginHost, terminalId: string): PluginSession | undefined {
  return useSyncExternalStore(host.onSessionsChanged, () => campers(host.sessions()).find((s) => s.terminalId === terminalId))
}

export function useSelected(host: ClientPluginHost): string | null {
  return useSyncExternalStore(host.onSessionsChanged, host.selectedTerminalId)
}

// One 5 s clock for every hiker: chores hold for 20 s or more.
const TICK_MS = 5000
let now = Date.now()
const ticks = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | null = null
function subscribeClock(listener: () => void): () => void {
  ticks.add(listener)
  if (!timer) {
    // The clock may have been stopped a while
    now = Date.now()
    timer = setInterval(() => {
      now = Date.now()
      for (const l of ticks) l()
    }, TICK_MS)
  }
  return () => {
    ticks.delete(listener)
    if (ticks.size === 0 && timer) {
      clearInterval(timer)
      timer = null
    }
  }
}
export function useNow(): number {
  return useSyncExternalStore(subscribeClock, () => now)
}

/** The plugin's prefs, shared by every component (one load, one change feed); `loaded` false until they are read */
export function usePrefs(host: ClientPluginHost): [PrefsSnapshot, <K extends CampsitePrefKey>(key: K, value: CampsitePrefs[K]) => void] {
  const store = prefsStore(host)
  return [useSyncExternalStore(store.subscribe, store.snapshot), store.set]
}

/** The camp's snapshot (wood, markers, crew), null until it loads */
/**
 * Whether this window's strip is collapsed: the window's own, not a shared pref, so collapsing it
 * in one project's window leaves the others as they are. Kept in the window's storage under its
 * project, so the window comes back the way it was left (unreadable storage: open, and not kept).
 */
export function useCollapsed(projectId: string): [boolean, (collapsed: boolean) => void] {
  const key = `trek.campsite.collapsed.${projectId}`
  const [collapsed, setCollapsed] = useState(() => readFlag(key))
  useEffect(() => {
    setCollapsed(readFlag(key))
  }, [key])
  const set = useCallback(
    (next: boolean): void => {
      setCollapsed(next)
      try {
        if (next) localStorage.setItem(key, '1')
        else localStorage.removeItem(key)
      } catch {
        // No storage: collapsed for as long as the window stays open
      }
    },
    [key]
  )
  return [collapsed, set]
}

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

export function useCamp(host: ClientPluginHost): CampSnapshot | null {
  const store = campStore(host)
  return useSyncExternalStore(store.subscribe, store.snapshot)
}

/** Every session's latest tool call (part 4) by terminalId: the same object while none changes */
export function useTools(host: ClientPluginHost): Readonly<Record<string, HikerTool>> {
  const store = campStore(host)
  return useSyncExternalStore(store.subscribe, store.tools)
}

/** The window's project's notes (part 5): the same object while they don't change */
export function useNotes(host: ClientPluginHost): NotesState {
  const store = campStore(host)
  return useSyncExternalStore(store.subscribe, store.notes)
}

/** A session's latest tool call (part 4), or undefined: the same object while it doesn't change */
export function useTool(host: ClientPluginHost, terminalId: string): HikerTool | undefined {
  const store = campStore(host)
  return useSyncExternalStore(store.subscribe, () => {
    const tools = store.tools()
    return Object.hasOwn(tools, terminalId) ? tools[terminalId] : undefined
  })
}

/**
 * A session's hiker: its own look (from its id and agent), wearing its crew member's gear (campsite
 * part 3b); the same object while neither changes. It listens for its kit alone (a string), so a push
 * that changes only the wood doesn't render it again.
 */
export function useHikerLook(host: ClientPluginHost, terminalId: string, provider: string): Look {
  const store = campStore(host)
  const kit = useSyncExternalStore(store.subscribe, () => {
    const camp = store.snapshot()
    return camp ? sessionKit(camp, terminalId) : ''
  })
  return useMemo(() => withKit(lookFor(terminalId, provider), kitOf(kit)), [terminalId, provider, kit])
}

/** How often a visible window tells the server the camp was seen */
const SEEN_EVERY_MS = 5 * 60_000

/** This computer's time zone ('' when the runtime can't say) */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  } catch {
    return ''
  }
}

/**
 * Tells the server this window saw the camp: on load, when the document becomes visible, and every
 * 5 minutes while it is (campsite part 3a: the away card), with this computer's time zone and the
 * Seasons setting (part 3d-2: they gate the wildlife; a new setting pings at once). Only while
 * `active` (the strip is shown): a hidden strip is time away from the camp.
 */
export function useSeen(host: ClientPluginHost, active: boolean, seasons: Hemisphere): void {
  useEffect(() => {
    if (!active) return
    const store = campStore(host)
    const ping = (): void => {
      if (!document.hidden) store.seen({ tz: localTimeZone(), seasons })
    }
    ping()
    const timer = setInterval(ping, SEEN_EVERY_MS)
    document.addEventListener('visibilitychange', ping)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', ping)
    }
  }, [host, active, seasons])
}

function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}
export function useDocumentHidden(): boolean {
  return useSyncExternalStore(subscribeVisibility, () => document.hidden)
}

const REDUCED = '(prefers-reduced-motion: reduce)'
function subscribeReducedMotion(listener: () => void): () => void {
  const query = window.matchMedia(REDUCED)
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, () => window.matchMedia(REDUCED).matches)
}

/**
 * An element's width, measured as it resizes. A callback ref, so an element that mounts later (the
 * strip after it is expanded) is measured too.
 */
export function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [el, setEl] = useState<T | null>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    if (!el) {
      setWidth(0)
      return
    }
    // Measured before the first paint (the content box, as the observer reports it), so nothing is drawn for a width of 0
    const style = getComputedStyle(el)
    setWidth(Math.round(el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)))
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)))
    observer.observe(el)
    return () => observer.disconnect()
  }, [el])
  return [setEl, width]
}
