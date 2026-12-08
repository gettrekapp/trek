// The learn plugin's own short notice (Trek has no toasts): one message at a time, cleared after a
// while, and the text for learn.start's answers. Pure: Notice.tsx renders it in the overlay slot.
import type { LearnStartResult } from '../shared/types.ts'

/** How long a notice shows */
export const NOTICE_MS = 6000

export interface Notice {
  id: number
  text: string
}

export interface NoticeStore {
  /** The notice showing, or null; the same object until it changes */
  current(): Notice | null
  /** Shows `text` in place of the notice showing, for NOTICE_MS */
  show(text: string): void
  /** Returns the unsubscribe */
  subscribe(listener: () => void): () => void
}

interface Timers {
  setTimeout(f: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realTimers: Timers = {
  setTimeout: (f, ms) => globalThis.setTimeout(f, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
}

export function createNoticeStore(timers: Timers = realTimers): NoticeStore {
  let current: Notice | null = null
  let handle: unknown
  let n = 0
  const listeners = new Set<() => void>()
  const emit = (): void => listeners.forEach((l) => l())
  return {
    current: () => current,
    show(text) {
      if (handle !== undefined) timers.clearTimeout(handle)
      current = { id: ++n, text }
      emit()
      handle = timers.setTimeout(() => {
        current = null
        handle = undefined
        emit()
      }, NOTICE_MS)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** The notice for learn.start's answer */
export function startMessage(r: LearnStartResult): string {
  if (r.started) return `Learning from ${plural(r.sessions, 'session')}…${r.skipped.length ? ` (${r.skipped.length} skipped: no transcript)` : ''}`
  if (r.reason === 'nothing-new') return 'Nothing new to learn: every session here was learned from already.'
  if (r.reason === 'ended') return 'The Learn session ended before it could start; try again.'
  return `No transcripts to learn from (${plural(r.skipped.length, "session's transcript", "sessions' transcripts")} couldn't be read).`
}

/** The window's notices (one store per window: the plugin's module is loaded once) */
export const notices = createNoticeStore()
