// The learn plugin's own short notice (Trek has no toasts): one message at a time (with at most one button),
// cleared after a while, and the text for learn.start's and learn.suggest's answers and a suggestion pass's end.
// Pure: Notice.tsx renders it in the overlay slot and watches for a pass's end there.
import type { ClientPluginHost } from '../../../src/shared/plugins/client.ts'
import type { LearnStartResult, PassFinished } from '../shared/types.ts'
import { SUGGESTION_TARGETS, TARGET_NAMES } from '../shared/suggestions.ts'
import { learnTab } from './settingsTab.ts'

/** How long a notice shows */
export const NOTICE_MS = 6000

export interface NoticeAction {
  label: string
  run(): void
}

export interface Notice {
  id: number
  text: string
  action?: NoticeAction
}

export interface NoticeStore {
  /** The notice showing, or null; the same object until it changes */
  current(): Notice | null
  /** Shows `text` (and its one button) in place of the notice showing, for NOTICE_MS */
  show(text: string, action?: NoticeAction): void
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
    show(text, action) {
      if (handle !== undefined) timers.clearTimeout(handle)
      current = { id: ++n, text, ...(action ? { action } : {}) }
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

/** The notice for learn.suggest's answer */
export function suggestStartMessage(r: LearnStartResult): string {
  if (r.started) return `Looking for improvements in ${plural(r.sessions, 'session')}…${r.skipped.length ? ` (${r.skipped.length} skipped: no transcript)` : ''}`
  if (r.reason === 'nothing-new') return 'Nothing new: every session here was read for suggestions already.'
  if (r.reason === 'ended') return 'The suggestion session ended before it could start; try again.'
  return `No transcripts to read (${plural(r.skipped.length, "session's transcript", "sessions' transcripts")} couldn't be read).`
}

/** The notice when a suggestion pass ends (null for a Learn pass's: it has none) */
export function finishedMessage(f: PassFinished): string | null {
  if (f.mode !== 'suggest') return null
  const parts = SUGGESTION_TARGETS.filter((t) => (f.counts[t] ?? 0) > 0).map((t) => {
    const n = f.counts[t]
    const [one, many] = TARGET_NAMES[t]
    return `${n} ${n === 1 ? one : many}${t === 'workflow' ? ' (saved off)' : ''}`
  })
  return parts.length ? `Suggestions from ${f.branch}: ${parts.join(', ')}` : `No suggestions from ${f.branch}`
}

/** Shows a suggestion pass's end, with Review (Learn's Suggestions tab in plugin settings); returns the unsubscribe */
export function watchFinished(host: Pick<ClientPluginHost, 'onEvent' | 'openPage'>, show: NoticeStore['show']): () => void {
  return host.onEvent<PassFinished>('finished', (f) => {
    const text = finishedMessage(f)
    if (text)
      show(text, {
        label: 'Review',
        run: () => {
          learnTab.set('suggestions')
          host.openPage('pluginSettings')
        }
      })
  })
}

/** The window's notices (one store per window: the plugin's module is loaded once) */
export const notices = createNoticeStore()
