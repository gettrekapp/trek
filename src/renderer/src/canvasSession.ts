// src/renderer/src/canvasSession.ts
// The Editor tab's graph: the edit, its undo and redo, and its saves. Pure: useCanvasSession wraps
// it for React; its saves go through the window's save queue (workflowSaves.ts). The rules:
// - An edit shows at once; it is saved SAVE_DELAY_MS after the last one, on `commit` and on
//   `dispose` (the tab going away). One save at a time; an edit made meanwhile is saved after it.
// - `base` is the stored graph the edit was made on. A save is sent only while the newest stored
//   graph is still `base` (or already the edit): the save replaces the stored graph whole, so
//   anything else would overwrite another window's steps.
// - A clash: the stored graph moved on while this tab had an unsaved edit. Saving stops until the
//   user keeps theirs (`keepMine`: saved over the newer one) or takes the stored one (`takeTheirs`).
//   With no unsaved edit, the stored graph is simply taken, and undo forgets the edits before it.
// - Undo and redo walk this session's edits (at most HISTORY_LIMIT). Edits with the same coalesce
//   key less than COALESCE_MS apart (typing into one field) are one step; `held` edits with the same
//   key are one step however far apart (a note's text, whose key is new for each edit of it).
// - A failure keeps the edit with its error; the next edit (or commit) tries again. A failure or a
//   clash once the tab is gone goes to `lost` (nobody is left to show it to).
import { SAVE_DELAY_MS } from './draftSaver.ts'
import type { Graph } from './workflowGraph.ts'
import { sameGraph } from './workflowGraph.ts'

export const HISTORY_LIMIT = 100
export const COALESCE_MS = 1000
export const CLASH_TEXT = "The workflow's canvas was changed elsewhere meanwhile, so these changes were not saved"

export interface CanvasState {
  graph: Graph
  /** The graph differs from the stored one it was made on */
  dirty: boolean
  saving: boolean
  error: string | null
  clash: boolean
  canUndo: boolean
  canRedo: boolean
}

export interface CanvasSessionDeps {
  /** The stored graph now; undefined when the workflow is gone */
  stored(): Graph | undefined
  /** Saves through the queue: `pick` gets the newest stored graph and returns the graph to save, or null to send nothing. `sent`: a save went out. */
  save(pick: (latest: Graph) => Graph | null): Promise<{ sent: boolean }>
  /** A failure's inline text */
  errorText(err: unknown): string
  /** A failure (or a clash) after `dispose`: its text and error (null for a clash) */
  lost(text: string, err: unknown): void
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
  now?(): number
}

export interface CanvasSession {
  state(): CanvasState
  /** Called on each state change; returns the unsubscribe */
  subscribe(listener: () => void): () => void
  /**
   * The graph is now `next`; `coalesce` names the field being typed into. `held`: joins the last edit
   * with this key however long ago it was (the caller makes the key new for each edit session)
   */
  change(next: Graph, coalesce?: string, held?: boolean): void
  undo(): void
  redo(): void
  /** The stored graph may have changed (a save landed, here or elsewhere) */
  storedChanged(): void
  /** Clash: save this tab's graph over the stored one */
  keepMine(): void
  /** Clash: drop this tab's edit and show the stored graph */
  takeTheirs(): void
  /** Save now */
  commit(): void
  /** The tab goes away: an unsaved edit is sent now, later edits are ignored */
  dispose(): void
  /** Back after a dispose (React StrictMode runs effects twice) */
  attach(): void
}

const realTimers = {
  set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clear: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

export function createCanvasSession(deps: CanvasSessionDeps): CanvasSession {
  const timers = deps.timers ?? realTimers
  const now = deps.now ?? Date.now
  const first = deps.stored() ?? { nodes: [], edges: [], notes: [], frames: [] }
  let base: Graph = first
  let inFlight: Graph | null = null
  let undoStack: Graph[] = []
  let redoStack: Graph[] = []
  let lastKey: string | null = null
  let lastAt = 0
  let timer: unknown = null
  let busy = false
  let again = false
  let disposed = false
  let state: CanvasState = { graph: first, dirty: false, saving: false, error: null, clash: false, canUndo: false, canRedo: false }
  const listeners = new Set<() => void>()

  /** `dirty`, `canUndo` and `canRedo` always follow the graph, `base` and the stacks */
  const update = (patch: Partial<Pick<CanvasState, 'graph' | 'saving' | 'error' | 'clash'>>): void => {
    const graph = patch.graph ?? state.graph
    state = { ...state, ...patch, graph, dirty: !sameGraph(graph, base), canUndo: undoStack.length > 0, canRedo: redoStack.length > 0 }
    for (const l of listeners) l()
  }
  const clearTimer = (): void => {
    if (timer !== null) timers.clear(timer)
    timer = null
  }
  const schedule = (): void => {
    clearTimer()
    if (state.dirty && !state.clash && !disposed) timer = timers.set(() => void send(), SAVE_DELAY_MS)
  }
  const show = (graph: Graph): void => {
    if (state.clash) {
      // An edit that makes this tab's graph the stored one ends the clash: nothing is left to overwrite
      const s = deps.stored()
      const ends = !!s && sameGraph(s, graph)
      if (ends) {
        base = s
        forgetHistory() // as Keep mine does: undo must not reach back past the clash
      }
      update({ graph, error: null, clash: !ends })
    } else update({ graph, error: null })
    schedule()
  }
  const forgetHistory = (): void => {
    undoStack = []
    redoStack = []
    lastKey = null
  }

  const send = async (): Promise<void> => {
    clearTimer()
    if (busy) {
      again = true
      return
    }
    if (!state.dirty) return
    if (state.clash) {
      if (disposed) deps.lost(CLASH_TEXT, null)
      return
    }
    const sent = state.graph
    const was = base
    let clashed = false
    let failed = false
    busy = true
    inFlight = sent
    update({ saving: true, error: null })
    try {
      await deps.save((latest) => {
        if (sameGraph(latest, was) || sameGraph(latest, sent)) return sent
        clashed = true
        return null
      })
      if (clashed) {
        if (disposed) deps.lost(CLASH_TEXT, null)
        // keepMine ran meanwhile (base moved on): no banner, the retry below sends against the new base
        else if (base === was) update({ clash: true })
        else again = true
      } else if (base === was) base = sent
    } catch (err) {
      failed = true
      const text = deps.errorText(err)
      if (disposed) deps.lost(text, err)
      else update({ error: text })
    } finally {
      busy = false
      inFlight = null
      update({ saving: false })
    }
    if (again) {
      again = false
      // After a failure, only a newer edit is worth sending again
      if (!failed || !sameGraph(state.graph, sent)) void send()
    } else if (!failed) schedule() // an undo back to the old base while the save was out is still an unsaved edit
  }

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    change(next, coalesce, held = false) {
      if (disposed || sameGraph(next, state.graph)) return
      const t = now()
      const merge = coalesce !== undefined && coalesce === lastKey && (held || t - lastAt < COALESCE_MS)
      if (!merge) {
        undoStack.push(state.graph)
        if (undoStack.length > HISTORY_LIMIT) undoStack.shift()
      }
      redoStack = []
      lastKey = coalesce ?? null
      lastAt = t
      show(next)
    },
    undo() {
      const prev = undoStack.pop()
      if (disposed || !prev) return
      redoStack.push(state.graph)
      lastKey = null
      show(prev)
    },
    redo() {
      const next = redoStack.pop()
      if (disposed || !next) return
      undoStack.push(state.graph)
      lastKey = null
      show(next)
    },
    storedChanged() {
      const s = deps.stored()
      if (!s) return
      if (sameGraph(s, base)) {
        // The other window put the steps back: nothing clashes any more
        if (state.clash) {
          forgetHistory()
          update({ clash: false })
          schedule()
        }
        return
      }
      if (inFlight && sameGraph(s, inFlight)) {
        // Our own save landing in the mirror
        base = s
        update({})
        schedule()
        return
      }
      if (sameGraph(s, state.graph)) {
        base = s
        update({ clash: false })
        return
      }
      if (!state.dirty && !busy) {
        base = s
        forgetHistory()
        update({ graph: s, clash: false, error: null })
        return
      }
      clearTimer()
      update({ clash: true })
    },
    keepMine() {
      const s = deps.stored()
      if (s) base = s
      // Undo must not bring back graphs from before the clash over the other window's change
      forgetHistory()
      update({ clash: false })
      void send()
    },
    takeTheirs() {
      const s = deps.stored()
      if (!s) return
      clearTimer()
      base = s
      forgetHistory()
      update({ graph: s, clash: false, error: null })
    },
    commit: () => void send(),
    dispose() {
      clearTimer()
      disposed = true
      void send()
    },
    attach() {
      disposed = false
    }
  }
}

/** The Editor bar's line on where the graph's saves are */
export function saveStateText(s: Pick<CanvasState, 'dirty' | 'saving' | 'clash'>, offline: boolean): string {
  if (offline) return 'Not connected: changes can’t be saved'
  if (s.saving) return 'Saving…'
  if (s.clash) return 'Not saved: changed elsewhere'
  if (s.dirty) return 'Unsaved changes'
  return 'All changes saved'
}

/** The editor's undo/redo keys: Cmd or Ctrl+Z undoes, with Shift redoes, Ctrl+Y redoes (Windows, Linux) */
export function editorShortcut(e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean }): 'undo' | 'redo' | null {
  if (e.altKey || !(e.metaKey || e.ctrlKey)) return null
  const key = e.key.toLowerCase()
  if (key === 'z') return e.shiftKey ? 'redo' : 'undo'
  if (key === 'y' && e.ctrlKey && !e.shiftKey) return 'redo'
  return null
}
