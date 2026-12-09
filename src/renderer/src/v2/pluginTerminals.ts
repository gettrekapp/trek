// Plugins' terminals in a server window (shell terminals, host.components.Terminal), decided: which ones the
// window holds and what each one's link does on a sync. Pure: terminals.ts carries it out on its xterm entries.
import type { AttachFailure } from './terminalSync.ts'

/** What a plugin terminal's pane asked for: the pty to show (null: none) and the element it opens into */
export interface PluginTerminalWant<E> {
  ptyId: string | null
  element: E | null
}

/**
 * The plugin terminals the mounted panes asked for, by entry id. `clear` (the server window closing or
 * switching) forgets them all and bumps the generation: a pane still mounted asks again (useSyncExternalStore
 * over `generation`), so only a pane's current pty is ever attached on the next stream, never a stale one.
 */
export interface PluginTerminalRegistry<E> {
  get(id: string): PluginTerminalWant<E> | undefined
  has(id: string): boolean
  ids(): string[]
  set(id: string, want: PluginTerminalWant<E>): void
  /** False when it had none (a drop before any attach, or twice): nothing to do */
  delete(id: string): boolean
  clear(): void
  generation(): number
  subscribe(listener: () => void): () => void
}

export function pluginTerminalRegistry<E>(): PluginTerminalRegistry<E> {
  const wants = new Map<string, PluginTerminalWant<E>>()
  const listeners = new Set<() => void>()
  let generation = 0
  return {
    get: (id) => wants.get(id),
    has: (id) => wants.has(id),
    ids: () => [...wants.keys()],
    set: (id, want) => void wants.set(id, want),
    delete: (id) => wants.delete(id),
    clear: () => {
      wants.clear()
      generation++
      for (const listener of [...listeners]) listener()
    },
    generation: () => generation,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}

/** A plugin terminal's link as the step reads it */
export interface PluginLinkState {
  /** Its entry is on another stream than the window's now (the url changed): the old one is closed */
  streamChanged: boolean
  ptyId: string | null
  spent: string | null
  failed: AttachFailure | null
}

export interface PluginLinkStep {
  /** Move to the new stream: forget the pty, the spent one, the size and the failure (nothing to detach, the old stream is closed) */
  resetStream: boolean
  /** Forget the failure: it was for another pty */
  clearFailed: boolean
  /** Detach the pty attached now */
  detach: boolean
  /** Attach this pty; null: none */
  attach: string | null
}

/** What a plugin terminal's link does on a sync, to show `wanted` (null: nothing) */
export function pluginLinkStep(link: PluginLinkState, wanted: string | null, now: number): PluginLinkStep {
  const resetStream = link.streamChanged
  const ptyId = resetStream ? null : link.ptyId
  const spent = resetStream ? null : link.spent
  const failed = resetStream ? null : link.failed
  const clearFailed = !!failed && failed.ptyId !== wanted
  const stillFailed = clearFailed ? null : failed
  const step = { resetStream, clearFailed, detach: false, attach: null as string | null }
  if (wanted === null) return { ...step, detach: ptyId !== null }
  if (ptyId === wanted || spent === wanted) return step
  if (stillFailed?.ptyId === wanted && stillFailed.retryAt > now) return step
  return { ...step, detach: ptyId !== null, attach: wanted }
}
