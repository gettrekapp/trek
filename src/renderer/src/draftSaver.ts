// One Workflows page field's edit and its saves (Settings tab). Pure: useDraftValue wraps it for
// React, and its save goes through the window's save queue (workflowSaveQueue.ts). The rules:
// - The edit shows at once; it is saved SAVE_DELAY_MS after the last change, on `commit` (blur, or
//   a select or checkbox right after its change) and on `dispose` (the editor going away).
// - A value `same` as the stored one is not sent. A pause keeps such an edit (a trailing space
//   being typed); a commit drops it.
// - A value not `ready` (an input row the server would refuse) waits, unsent, until it is.
// - After a commit's save the field follows the stored value again; after a pause's save the edit
//   stays until the next commit, so the text under the cursor never changes while typing.
// - One save of the field at a time: a save asked for meanwhile is sent after it (the queue then
//   builds it from the newest stored workflow and version).
// - A failure keeps the edit with its error (CONFLICT included: another window saved first and
//   this one had not seen it yet; typing again saves the edit over it). A failure once the field
//   is gone has nobody to show it to: it goes to `lost` (createLostEdits makes the dialogs).
// - An edit made while another window saved the same field overwrites it: accepted, the last
//   save wins for one field.

import { errorCode } from './v2/errors.ts'

export const SAVE_DELAY_MS = 800

export interface DraftSaverState<T> {
  /** The edit, while there is one; null: the field shows the stored value */
  draft: { value: T } | null
  saving: boolean
  error: string | null
}

export interface DraftSaverDeps<T> {
  /** The field's stored value now */
  stored(): T
  /** The edit says nothing new over the stored value */
  same(edit: T, stored: T): boolean
  /** The edit may be sent; absent: always */
  ready?(edit: T): boolean
  /** Saves the value; rejects with the error */
  save(value: T): Promise<void>
  /** A failure's inline text */
  errorText(err: unknown): string
  /** A save that failed after dispose: its text, the value not saved and the error */
  lost(text: string, value: T, err: unknown): void
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
}

export interface DraftSaver<T> {
  state(): DraftSaverState<T>
  /** Called on each state change; returns the unsubscribe */
  subscribe(listener: () => void): () => void
  change(next: T): void
  /** Save now */
  commit(): void
  /** The editor goes away: an unsaved edit is sent now, and later edits are ignored */
  dispose(): void
  /** Back after a dispose (React StrictMode runs effects twice) */
  attach(): void
}

type Mode = 'auto' | 'commit'

const realTimers = {
  set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clear: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

export function createDraftSaver<T>(deps: DraftSaverDeps<T>): DraftSaver<T> {
  const timers = deps.timers ?? realTimers
  let state: DraftSaverState<T> = { draft: null, saving: false, error: null }
  const listeners = new Set<() => void>()
  let timer: unknown = null
  let busy = false
  let again: Mode | null = null
  let disposed = false

  const update = (patch: Partial<DraftSaverState<T>>): void => {
    state = { ...state, ...patch }
    for (const l of listeners) l()
  }
  const clearTimer = (): void => {
    if (timer !== null) timers.clear(timer)
    timer = null
  }

  const send = async (mode: Mode): Promise<void> => {
    clearTimer()
    if (busy) {
      again = again === 'commit' ? 'commit' : mode
      return
    }
    const d = state.draft
    if (!d) return
    const settle = (): void => {
      if (mode === 'commit' && state.draft === d) update({ draft: null })
    }
    if (deps.same(d.value, deps.stored())) {
      settle()
      return
    }
    if (deps.ready && !deps.ready(d.value)) return
    busy = true
    update({ saving: true, error: null })
    let failed = false
    try {
      await deps.save(d.value)
      settle()
    } catch (err) {
      failed = true
      const text = deps.errorText(err)
      if (disposed) deps.lost(text, d.value, err)
      else update({ error: text })
    } finally {
      busy = false
      update({ saving: false })
    }
    const next = again
    again = null
    // After a failure, only a newer edit is worth sending again
    if (next && !(failed && state.draft === d)) void send(next)
  }

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    change(next) {
      if (disposed) return
      update({ draft: { value: next }, error: null })
      clearTimer()
      timer = timers.set(() => void send('auto'), SAVE_DELAY_MS)
    },
    commit: () => void send('commit'),
    dispose() {
      clearTimer()
      void send('commit')
      disposed = true
    },
    attach() {
      disposed = false
    }
  }
}

/** An edit whose save failed after its editor went away */
export interface LostEdit {
  /** The workflow's name, for the dialog */
  workflow: string
  /** The field's label ("Name") */
  field: string
  /** The failure's text */
  text: string
  /** The edit: shown when it is text */
  value: unknown
  err: unknown
}

export interface LostEdits {
  add(workflowId: string, edit: LostEdit): void
}

/**
 * The dialogs for lost edits: one per workflow for the edits lost in the same tick (a dropped
 * connection fails every field's save together), listing each field and its text. None for a
 * workflow that was deleted (NOT_FOUND): there is nothing left to save the edit to.
 */
export function createLostEdits(deps: { show(title: string, message: string): void; defer?(fn: () => void): void }): LostEdits {
  const defer = deps.defer ?? ((fn: () => void): void => void setTimeout(fn, 0))
  const pending = new Map<string, LostEdit[]>()
  const flush = (): void => {
    const groups = [...pending.values()]
    pending.clear()
    for (const edits of groups) {
      const texts = [...new Set(edits.map((e) => e.text))]
      const lines = edits.map((e) => (typeof e.value === 'string' && e.value ? `${e.field}: ${e.value}` : e.field))
      const title = edits.length === 1 ? 'A workflow edit was not saved' : 'Workflow edits were not saved'
      deps.show(title, `${texts.join('\n')}\n\nIn ${edits[0].workflow}:\n${lines.join('\n')}`)
    }
  }
  return {
    add(workflowId, edit) {
      if (errorCode(edit.err) === 'NOT_FOUND') return
      const list = pending.get(workflowId)
      if (list) list.push(edit)
      else {
        if (pending.size === 0) defer(flush)
        pending.set(workflowId, [edit])
      }
    }
  }
}
