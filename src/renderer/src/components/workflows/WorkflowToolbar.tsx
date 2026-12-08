// src/renderer/src/components/workflows/WorkflowToolbar.tsx
// The workspace's one row: the workflow's name, Edit | Runs, the status pill (its popover lists the
// problems; one clicked shows its step), Undo/Redo and the save state while editing, then the on/off
// switch, Run… and a ⋯ menu with Duplicate and Delete….
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { Workflow, WorkflowProblem } from '../../../../shared/model/workflows'
import type { Graph } from '../../workflowGraph'
import { problemTarget } from '../../workflowGraph'
import { statusPill, type WorkspaceMode } from '../../workflowLayout'
import { ENABLE_BLOCKED } from '../../workflows'

interface Props {
  workflow: Workflow
  mode: WorkspaceMode
  onMode(mode: WorkspaceMode): void
  /** "Runs", "Runs · 1 waiting" */
  runsLabel: string
  graph: Graph
  problems: readonly WorkflowProblem[]
  /** A problem was clicked: show its step (the workspace switches to Edit) */
  onShowStep(nodeId: string): void
  canUndo: boolean
  canRedo: boolean
  onUndo(): void
  onRedo(): void
  saveState: string
  offline: boolean
  /** A page action (save, duplicate, delete) is going */
  busy: boolean
  /** The canvas has unsaved or in-flight changes: turning on waits for them (turning off does not) */
  unsettled: boolean
  onToggle(enabled: boolean): void
  /** Why Run… can't start (runBlocked), or null */
  runBlocked: string | null
  onRun(): void
  onDuplicate(): void
  onDelete(): void
  /** A run of it is still going */
  hasActiveRun: boolean
}

/** Closes a popover on a click outside it or Esc; Esc with the focus inside it hands the focus back to the button that opened it */
function useDismiss(open: boolean, root: RefObject<HTMLElement | null>, opener: RefObject<HTMLElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) close()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      const inside = root.current?.contains(document.activeElement) ?? false
      close()
      if (inside) opener.current?.focus()
    }
    // In the capture phase: the canvas stops a mousedown from bubbling (d3-zoom, d3-drag)
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey)
    }
    // close is a new function each render; open and root are what matter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, root])
}

const MODES: readonly WorkspaceMode[] = ['edit', 'runs']

export function WorkflowToolbar(p: Props): React.JSX.Element {
  const errors = p.problems.filter((x) => x.severity === 'error').length
  const warnings = p.problems.length - errors
  const pill = statusPill(errors, warnings, p.workflow.enabled)
  const blocked = errors > 0 && !p.workflow.enabled

  const [problemsOpen, setProblemsOpen] = useState(false)
  const problemsRoot = useRef<HTMLSpanElement>(null)
  const pillButton = useRef<HTMLButtonElement>(null)
  useDismiss(problemsOpen, problemsRoot, pillButton, () => setProblemsOpen(false))
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRoot = useRef<HTMLSpanElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  useDismiss(menuOpen, menuRoot, more, () => setMenuOpen(false))
  const [confirmDelete, setConfirmDelete] = useState(false)
  const keep = useRef<HTMLButtonElement>(null)
  /** Keep was pressed: ⋯ (not drawn while the question shows) takes the focus when it is back */
  const kept = useRef(false)
  // The delete question opens on Keep; Keep hands the focus back to ⋯, which opened it
  useEffect(() => {
    if (confirmDelete) keep.current?.focus()
    else if (kept.current) {
      kept.current = false
      more.current?.focus()
    }
  }, [confirmDelete])

  return (
    <div className="wf-toolbar" role="toolbar" aria-label="Workflow">
      <h3 className="wf-toolbar-name" title={p.workflow.name}>
        {p.workflow.name}
      </h3>
      <span className="wf-mode" role="group" aria-label="View">
        {MODES.map((m) => (
          <button key={m} type="button" data-mode={m} aria-pressed={p.mode === m} className={p.mode === m ? 'active' : undefined} onClick={() => p.onMode(m)}>
            {m === 'edit' ? 'Edit' : p.runsLabel}
          </button>
        ))}
      </span>
      <span className="wf-status-wrap" ref={problemsRoot}>
        <button
          type="button"
          ref={pillButton}
          className={`wf-status ${pill.kind}`}
          data-kind={pill.kind}
          data-errors={errors}
          data-warnings={warnings}
          aria-expanded={problemsOpen}
          aria-haspopup="dialog"
          onClick={() => setProblemsOpen((o) => !o)}
        >
          {pill.text}
        </button>
        {problemsOpen && (
          <div className="wf-problems" role="dialog" aria-label="Problems">
            <p className="wf-problems-line">{pill.line}</p>
            {p.problems.length === 0 ? (
              <p className="muted">No problems.</p>
            ) : (
              <ul>
                {p.problems.map((x, i) => {
                  const at = problemTarget(p.graph, x)
                  const mark = x.severity === 'error' ? '⚠ ' : ''
                  return (
                    <li key={i}>
                      {at === null ? (
                        // The workflow's own (or a step that is gone): nothing to show on the canvas
                        <span className={`wf-problem-item ${x.severity}`}>
                          {mark}
                          {x.message}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={`wf-problem-item ${x.severity}`}
                          onClick={() => {
                            setProblemsOpen(false)
                            p.onShowStep(at)
                          }}
                        >
                          {mark}
                          <code>{at}</code>
                          {x.field ? ` · ${x.field}` : ''}
                          {': '}
                          {x.message}
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}
      </span>
      {p.mode === 'edit' && (
        <>
          <button type="button" className="wf-quiet" disabled={p.offline || !p.canUndo} onClick={p.onUndo} aria-label="Undo" title="Undo (⌘Z / Ctrl+Z)">
            ↶
          </button>
          <button type="button" className="wf-quiet" disabled={p.offline || !p.canRedo} onClick={p.onRedo} aria-label="Redo" title="Redo (⇧⌘Z / Ctrl+Y)">
            ↷
          </button>
          <span className="muted wf-save-state" role="status">
            {p.saveState}
          </span>
        </>
      )}
      <span className="wf-toolbar-end">
        {confirmDelete ? (
          <>
            <span className="wf-confirm">Delete “{p.workflow.name}” and its runs?</span>
            <button
              type="button"
              className="danger-button"
              disabled={p.offline || p.busy}
              onClick={() => {
                setConfirmDelete(false)
                p.onDelete()
              }}
            >
              Delete
            </button>
            <button
              type="button"
              ref={keep}
              onClick={() => {
                kept.current = true
                setConfirmDelete(false)
              }}
            >
              Keep
            </button>
          </>
        ) : (
          <>
            {/* A disabled input shows no title of its own: its wrapper carries why. */}
            <label className="wf-toolbar-switch" title={blocked ? ENABLE_BLOCKED : undefined}>
              <span className="muted">{p.workflow.enabled ? 'On' : 'Off'}</span>
              <input
                type="checkbox"
                role="switch"
                className="plugin-switch"
                aria-label={`${p.workflow.name} enabled`}
                checked={p.workflow.enabled}
                disabled={p.offline || p.busy || blocked || (p.unsettled && !p.workflow.enabled)}
                onChange={(e) => p.onToggle(e.target.checked)}
              />
            </label>
            <button type="button" className="primary wf-toolbar-run" disabled={p.offline || p.runBlocked !== null} title={p.runBlocked ?? undefined} onClick={p.onRun}>
              ▶ Run…
            </button>
            <span className="wf-menu-wrap" ref={menuRoot}>
              <button type="button" ref={more} className="wf-quiet wf-toolbar-more" aria-label="More actions" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
                ⋯
              </button>
              {menuOpen && (
                <div className="wf-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    data-action="duplicate"
                    disabled={p.offline || p.busy}
                    onClick={() => {
                      setMenuOpen(false)
                      p.onDuplicate()
                    }}
                  >
                    Duplicate
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-action="delete"
                    className="danger"
                    disabled={p.offline || p.busy}
                    title={p.hasActiveRun ? 'A run of it is still going: cancel the run first' : undefined}
                    onClick={() => {
                      setMenuOpen(false)
                      setConfirmDelete(true)
                    }}
                  >
                    Delete…
                  </button>
                </div>
              )}
            </span>
          </>
        )}
      </span>
    </div>
  )
}
