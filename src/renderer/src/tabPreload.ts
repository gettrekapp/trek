// Settings → Worktrees → "Load in the background", one for the Pull request tab and one for the
// ticket tab: preferences of this computer's app (the tabs are desktop only), kept in the window's
// localStorage and shared by every window through the storage event.

import { useSyncExternalStore } from 'react'

/** Which tab's page loads in the background: its localStorage key. */
export const PR_TAB_PRELOAD = 'trek.prTabPreload'
export const TICKET_TAB_PRELOAD = 'trek.ticketTabPreload'
export type TabPreloadKey = typeof PR_TAB_PRELOAD | typeof TICKET_TAB_PRELOAD

const listeners = new Set<() => void>()

function read(key: TabPreloadKey): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

export function setTabPreload(key: TabPreloadKey, on: boolean): void {
  try {
    if (on) localStorage.setItem(key, '1')
    else localStorage.removeItem(key)
  } catch {
    // Storage refused: the setting stays as it was
  }
  for (const l of listeners) l()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  // Another window changed one
  const onStorage = (e: StorageEvent): void => {
    if (e.key === PR_TAB_PRELOAD || e.key === TICKET_TAB_PRELOAD) listener()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

/** Whether the selected worktree's page for that tab loads as soon as the worktree is selected. */
export function useTabPreload(key: TabPreloadKey): boolean {
  return useSyncExternalStore(subscribe, () => read(key), () => false)
}
