// Settings → Worktrees → "Load the Pull request tab in the background": a preference of this
// computer's app (the tab is desktop only), kept in the window's localStorage and shared by
// every window through the storage event.

import { useSyncExternalStore } from 'react'

const KEY = 'trek.prTabPreload'
const listeners = new Set<() => void>()

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function setPrTabPreload(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch {
    // Storage refused: the setting stays as it was
  }
  for (const l of listeners) l()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  // Another window changed it
  const onStorage = (e: StorageEvent): void => {
    if (e.key === KEY) listener()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

/** Whether the selected worktree's pull request page loads as soon as the worktree is selected. */
export function usePrTabPreload(): boolean {
  return useSyncExternalStore(subscribe, read, () => false)
}
