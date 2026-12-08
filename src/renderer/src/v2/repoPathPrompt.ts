// "Add repository…" in a server window: the repository is on the server, so
// there is no native folder picker to show. The user browses the server's
// folders (`server.listDirs`, when it has the capability) or types the path.
// The backend asks with `requestRepoPath`, and the V2Workspace's RepoPathPrompt answers.
import { useSyncExternalStore } from 'react'
import type { DirListing } from '../../../shared/protocolV2'

/** Lists a folder on the server: the prompt's folder browser. */
export type ListDirs = (path?: string) => Promise<DirListing>

/** The prompt as it shows: `browse` when the server can list its folders. */
export interface RepoPathRequest {
  browse?: ListDirs
}

let pending: ((path: string | null) => void) | null = null
let current: RepoPathRequest | null = null
const listeners = new Set<() => void>()
const emit = (): void => {
  for (const listener of [...listeners]) listener()
}

/** Ends the pending request (if any) with `path`. */
function settle(path: string | null): void {
  const resolve = pending
  if (!resolve) return
  pending = null
  current = null
  emit()
  resolve(path)
}

/**
 * Shows the prompt, with a folder browser when `browse` is given; resolves with the trimmed path,
 * or null when cancelled (or asked again).
 */
export function requestRepoPath(browse?: ListDirs): Promise<string | null> {
  settle(null)
  return new Promise((resolve) => {
    pending = resolve
    current = browse ? { browse } : {}
    emit()
  })
}

/** The prompt's answer: a blank one is a cancel. Nothing pending, nothing happens. */
export function answerRepoPath(path: string | null): void {
  settle(path?.trim() || null)
}

/** The window left the project, or the prompt went away: the pending request resolves null. */
export function cancelRepoPath(): void {
  settle(null)
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The prompt while it is up, else null. */
export function useRepoPathRequest(): RepoPathRequest | null {
  return useSyncExternalStore(subscribe, () => current)
}

/** The prompt's request now (tests). */
export function repoPathRequest(): RepoPathRequest | null {
  return current
}
