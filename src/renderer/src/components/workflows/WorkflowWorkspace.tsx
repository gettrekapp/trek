// src/renderer/src/components/workflows/WorkflowWorkspace.tsx
// One workflow, open: the toolbar, and under it either the edit area (palette, canvas and a side panel
// with the workflow's settings or the selected step's form) or, in Runs, the run shown on a read-only
// canvas with the run list and its detail beside it. Edits go through a canvas
// session (useCanvasSession): autosaved, undoable, with a prompt when another window changed the steps
// meanwhile. The edit area stays mounted while Runs shows, so the canvas keeps its view and selection.
// The page mounts it with `key={workflow.id}`.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ReactFlowProvider, useReactFlow } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './workflows.css'
import type { NodeKind, Workflow } from '../../../../shared/model/workflows'
import { DEFAULT_WORKTREE_TAGS } from '../../../../shared/types'
import { isNodeKind } from '../../../../shared/workflows/registry'
import { decideProblems, validateWorkflow } from '../../../../shared/workflows/validate'
import { editorShortcut, saveStateText } from '../../canvasSession'
import { useAppStore } from '../../store'
import { useFeatures } from '../../useFeatures'
import type { DefaultsContext, Spot } from '../../workflowGraph'
import { addNode, freeSpot, paletteGroups } from '../../workflowGraph'
import { runsLabel, type WorkspaceMode } from '../../workflowLayout'
import { activeRunsOf, runBlocked } from '../../workflows'
import { useCanvasSession } from '../useCanvasSession'
import { useDecideStatus } from '../useDecideStatus'
import { useWorkflowRefs } from '../useWorkflowRefs'
import { CANVAS_FIT, CARD_MID_Y, CARD_WIDTH, WorkflowCanvas } from '../WorkflowCanvas'
import type { StepFocus } from '../WorkflowCanvas'
import { WorkflowInspector } from '../WorkflowInspector'
import { QUICK_ADD_HEIGHT, QUICK_ADD_WIDTH, QuickAdd, WorkflowPalette } from '../WorkflowPalette'
import { WorkflowRunArea } from './WorkflowRunArea'
import { WorkflowSettingsPanel } from './WorkflowSettingsPanel'
import { WorkflowSidePanel } from './WorkflowSidePanel'
import { WorkflowToolbar } from './WorkflowToolbar'

interface Props {
  workflow: Workflow
  offline: boolean
  /** The page is shown (keyboard shortcuts only then) */
  visible: boolean
  mode: WorkspaceMode
  onMode(mode: WorkspaceMode): void
  /** A page action (save, duplicate, delete) is going */
  busy: boolean
  /** Just created: its name field takes the focus */
  focusName: boolean
  onToggle(enabled: boolean): void
  onRun(): void
  onDuplicate(): void
  onDelete(): void
}

export function WorkflowWorkspace(props: Props): React.JSX.Element {
  return (
    <ReactFlowProvider>
      <Workspace {...props} />
    </ReactFlowProvider>
  )
}

function Workspace({ workflow, offline, visible, mode, onMode, busy, focusName, onToggle, onRun, onDuplicate, onDelete }: Props): React.JSX.Element {
  const [notice, setNotice] = useState<string | null>(null)
  const { session, state } = useCanvasSession(workflow, setNotice)
  const [selected, setSelected] = useState<string | null>(null)
  const [focus, setFocus] = useState<StepFocus | null>(null)
  // The selected step, while it exists (a delete, an undo or another window's change can take it away)
  const current = selected !== null && state.graph.nodes.some((n) => n.id === selected) ? selected : null
  // A just-created workflow's name takes the focus once: not again each time a step is deselected and the
  // settings come back (that would take the focus from the canvas, its keys and the quick-add box)
  const [stepShown, setStepShown] = useState(false)
  useEffect(() => {
    if (current !== null) setStepShown(true)
  }, [current])
  // The side panel unfolds when what it shows was asked for: a step shown or picked, a new workflow's name
  const [expandSeq, setExpandSeq] = useState(0)
  const expandPanel = useCallback(() => setExpandSeq((n) => n + 1), [])
  // When it turns true, not only on mount (the settings panel's own focus effect says why)
  useEffect(() => {
    if (focusName) expandPanel()
  }, [focusName, expandPanel])
  const selectedNow = useRef(selected)
  selectedNow.current = selected
  /** The canvas's selection: a step newly picked unfolds the panel, a deselect leaves it as it is */
  const onSelect = useCallback(
    (id: string | null): void => {
      if (id !== null && id !== selectedNow.current) expandPanel()
      setSelected(id)
    },
    [expandPanel]
  )
  const decide = useDecideStatus()
  const refs = useWorkflowRefs()
  // The shared check with the project's quick buttons, session types and tags (as a save checks them), plus what
  // only this window knows: whether Jev and the chosen agents can answer (decideProblems). The server doesn't
  // check those: it doesn't refuse the switch for them, and the step fails when it runs instead.
  const problems = useMemo(() => {
    const draft = { id: workflow.id, inputs: workflow.inputs, ...state.graph }
    const own = validateWorkflow(draft, refs)
    return decide ? [...own, ...decideProblems(draft, decide)] : own
  }, [workflow.id, workflow.inputs, state.graph, decide, refs])
  const flow = useReactFlow()
  const canvasRef = useRef<HTMLDivElement>(null)
  const editRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const repositories = useAppStore((s) => s.project?.repositories)
  const tags = useAppStore((s) => s.project?.worktreeTags)
  const active = useAppStore((s) => s.project?.workflowRuns)
  const mine = activeRunsOf(workflow.id, active)
  const decideProvider = workflow.settings.decideProvider
  const ctx = useMemo<DefaultsContext>(
    () => ({ repositoryIds: (repositories ?? []).map((r) => r.id), tagIds: (tags ?? DEFAULT_WORKTREE_TAGS).map((t) => t.id), decideProvider }),
    [repositories, tags, decideProvider]
  )
  // Step kinds a server lacks the capability for are not offered (addAt refuses a kind the groups don't hold)
  const features = useFeatures()
  const decideOn = features.workflowDecide
  const requestOn = features.workflowRequest
  const triggersOn = features.workflowTriggers
  const writesOn = features.workflowWrites
  const ticketOn = features.workflowTicketTrigger
  const trekOn = features.workflowTrekSteps
  const primaryOn = features.workflowPrimary
  const agentsOn = features.workflowAgents
  const findingsOn = features.workflowFindings
  const readTicketOn = features.workflowReadTicket
  const reuseOn = features.workflowSessionReuse
  const assigneeOn = features.workflowTicketAssignee
  const subrunsOn = features.workflowSubruns
  const stacksOn = features.stackLimit
  const groups = useMemo(
    () => paletteGroups(decideOn, requestOn, triggersOn, writesOn, ticketOn, trekOn, primaryOn, agentsOn, findingsOn, readTicketOn, reuseOn, assigneeOn, subrunsOn, stacksOn),
    [decideOn, requestOn, triggersOn, writesOn, ticketOn, trekOn, primaryOn, agentsOn, findingsOn, readTicketOn, reuseOn, assigneeOn, subrunsOn, stacksOn]
  )
  const [quickAdd, setQuickAdd] = useState<{ at: Spot; left: number; top: number } | null>(null)
  const editing = mode === 'edit'

  /** Select a step and bring it into view, in Edit */
  const show = (id: string): void => {
    if (!editing) onMode('edit')
    setSelected(id)
    setFocus((f) => ({ id, seq: (f?.seq ?? 0) + 1 }))
    expandPanel()
  }
  const addAt = (kind: NodeKind, at: Spot): void => {
    if (!groups.some((g) => g.kinds.includes(kind))) return
    const added = addNode(state.graph, kind, freeSpot(state.graph, at), ctx)
    if (!added) return
    session.change(added.graph)
    show(added.id)
  }
  /** A palette click: at the middle of what the canvas shows */
  const addInView = (kind: NodeKind): void => {
    const box = canvasRef.current?.getBoundingClientRect()
    const mid = box ? flow.screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 }) : { x: 0, y: 0 }
    addAt(kind, { x: mid.x - CARD_WIDTH / 2, y: mid.y - CARD_MID_Y })
  }
  const openQuickAdd = (at: Spot, screen: Spot): void => {
    const box = editRef.current?.getBoundingClientRect()
    const left = screen.x - (box?.left ?? 0)
    const top = screen.y - (box?.top ?? 0)
    // keep the popover inside the edit area: pulled left at the right edge, flipped above the cursor at the bottom
    setQuickAdd({
      at: { x: at.x - CARD_WIDTH / 2, y: at.y - CARD_MID_Y },
      left: box ? Math.max(0, Math.min(left, box.width - QUICK_ADD_WIDTH)) : left,
      top: box && top + QUICK_ADD_HEIGHT > box.height ? Math.max(0, top - QUICK_ADD_HEIGHT) : top
    })
  }

  // Mounted while hidden (another workflow chosen while Runs shows, or the page not shown), the canvas fitted its
  // steps to a box of no size: fit them again, once, the first time it shows. Two frames on: the canvas learns its
  // size from a ResizeObserver, which runs after the frame's own callbacks.
  const shown = visible && editing
  const fitted = useRef(shown)
  useEffect(() => {
    if (fitted.current || !shown) return
    let second = 0
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        fitted.current = true
        void flow.fitView(CANVAS_FIT)
      })
    })
    return () => {
      cancelAnimationFrame(first)
      cancelAnimationFrame(second)
    }
  }, [shown, flow])

  // Back online: a save that failed while the connection was down goes out again (nothing to do when nothing is unsaved)
  useEffect(() => {
    if (!offline) session.commit()
  }, [offline, session])

  // Undo/redo keys: while the page shows the edit area, focus is in the workspace (or nowhere: a click on the
  // canvas leaves it on the body), and not in a text field (its own undo applies there)
  useEffect(() => {
    if (!visible || offline || !editing) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return
      const what = editorShortcut(e)
      if (!what) return
      const t = e.target
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input, textarea, select'))) return
      if (t instanceof Node && t !== document.body && !rootRef.current?.contains(t)) return
      e.preventDefault()
      if (what === 'undo') session.undo()
      else session.redo()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [visible, offline, editing, session])

  return (
    <div className="wf-workspace" ref={rootRef}>
      <WorkflowToolbar
        workflow={workflow}
        mode={mode}
        onMode={onMode}
        runsLabel={runsLabel(mine)}
        graph={state.graph}
        problems={problems}
        onShowStep={show}
        canUndo={state.canUndo}
        canRedo={state.canRedo}
        onUndo={session.undo}
        onRedo={session.redo}
        saveState={saveStateText(state, offline)}
        offline={offline}
        busy={busy}
        unsettled={state.dirty || state.saving}
        onToggle={onToggle}
        runBlocked={runBlocked(workflow)}
        onRun={onRun}
        onDuplicate={onDuplicate}
        onDelete={onDelete}
        hasActiveRun={mine.length > 0}
      />
      {state.clash && (
        <div className="wf-clash" role="alert">
          <span>The workflow's canvas was changed elsewhere while you were editing it.</span>
          <button type="button" onClick={session.keepMine}>
            Keep mine
          </button>
          <button type="button" onClick={session.takeTheirs}>
            Use theirs
          </button>
        </div>
      )}
      {notice && (
        <div className="workflow-notice" role="status">
          {notice}
        </div>
      )}
      {state.error && <div className="error">{state.error}</div>}
      <div className="wf-edit" ref={editRef} style={{ display: editing ? undefined : 'none' }}>
        <WorkflowPalette graph={state.graph} groups={groups} disabled={offline} onAdd={addInView} />
        <WorkflowCanvas
          graph={state.graph}
          problems={problems}
          readOnly={offline}
          visible={visible && editing}
          focus={focus}
          onSelect={onSelect}
          onChange={session.change}
          onPaneDoubleClick={openQuickAdd}
          onDropKind={(kind, at) => {
            if (isNodeKind(kind)) addAt(kind, at)
          }}
          containerRef={canvasRef}
          refs={refs}
          board={features.workflowBoard}
        />
        <WorkflowSidePanel mode="edit" label={current === null ? 'Workflow settings' : 'Step'} expandSeq={expandSeq}>
          {current === null ? (
            <WorkflowSettingsPanel workflow={workflow} offline={offline} focusName={focusName && !stepShown} />
          ) : (
            <WorkflowInspector
              workflow={workflow}
              graph={state.graph}
              nodeId={current}
              problems={problems}
              decide={decide}
              disabled={offline}
              onChange={session.change}
              onDeselect={() => setSelected(null)}
            />
          )}
        </WorkflowSidePanel>
        {quickAdd && (
          <QuickAdd
            graph={state.graph}
            groups={groups}
            left={quickAdd.left}
            top={quickAdd.top}
            onPick={(kind) => {
              addAt(kind, quickAdd.at)
              setQuickAdd(null)
            }}
            onClose={() => setQuickAdd(null)}
          />
        )}
      </div>
      {!editing && <WorkflowRunArea workflow={workflow} graph={state.graph} refs={refs} offline={offline} visible={visible} runBlocked={runBlocked(workflow)} onRun={onRun} />}
    </div>
  )
}
