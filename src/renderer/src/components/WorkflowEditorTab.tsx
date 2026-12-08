// The Editor tab: the workflow's steps on a canvas — palette, canvas, inspector, problems strip.
// Its edits go through a canvas session (useCanvasSession): autosaved, undoable, with a prompt when
// another window changed the steps meanwhile. The page mounts it with `key={workflow.id}`.
import { useEffect, useMemo, useRef, useState } from 'react'
import { ReactFlowProvider, useReactFlow } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { NodeKind, Workflow } from '../../../shared/model/workflows'
import { DEFAULT_WORKTREE_TAGS } from '../../../shared/types'
import { isNodeKind } from '../../../shared/workflows/registry'
import { decideProblems, validateWorkflow } from '../../../shared/workflows/validate'
import { getBackend } from '../backend'
import { editorShortcut, saveStateText } from '../canvasSession'
import { useAppStore } from '../store'
import { useFeatures } from '../useFeatures'
import { errorCode } from '../v2/errors'
import type { DefaultsContext, Spot } from '../workflowGraph'
import { addNode, freeSpot, paletteGroups } from '../workflowGraph'
import { saveNotice, withSettings } from '../workflows'
import { workflowSaves } from '../workflowSaves'
import { useCanvasSession } from './useCanvasSession'
import { useDecideStatus } from './useDecideStatus'
import { useWorkflowRefs } from './useWorkflowRefs'
import { CARD_MID_Y, CARD_WIDTH, WorkflowCanvas } from './WorkflowCanvas'
import type { StepFocus } from './WorkflowCanvas'
import { WorkflowInspector } from './WorkflowInspector'
import { QUICK_ADD_HEIGHT, QUICK_ADD_WIDTH, QuickAdd, WorkflowPalette } from './WorkflowPalette'
import { WorkflowProblemsStrip } from './WorkflowProblemsStrip'

interface Props {
  workflow: Workflow
  offline: boolean
  /** The page is shown (keyboard shortcuts only then) */
  visible: boolean
}

export function WorkflowEditorTab(props: Props): React.JSX.Element {
  return (
    <ReactFlowProvider>
      <EditorBody {...props} />
    </ReactFlowProvider>
  )
}

function EditorBody({ workflow, offline, visible }: Props): React.JSX.Element {
  const [notice, setNotice] = useState<string | null>(null)
  /** Turn it on's refusal */
  const [enableError, setEnableError] = useState<string | null>(null)
  const { session, state } = useCanvasSession(workflow, setNotice)
  const [selected, setSelected] = useState<string | null>(null)
  const [focus, setFocus] = useState<StepFocus | null>(null)
  // The selected step, while it exists (a delete, an undo or another window's change can take it away)
  const current = selected !== null && state.graph.nodes.some((n) => n.id === selected) ? selected : null
  const decide = useDecideStatus()
  const refs = useWorkflowRefs()
  // The shared check with the project's quick buttons, session types and tags (W6a, as a save checks them), plus
  // what only this window knows: whether Jev and the chosen agents can answer (decideProblems). The server doesn't
  // check those: it doesn't refuse Turn it on for them, and the step fails when it runs instead (spec §2).
  const problems = useMemo(() => {
    const draft = { inputs: workflow.inputs, ...state.graph }
    const own = validateWorkflow(draft, refs)
    return decide ? [...own, ...decideProblems(draft, decide)] : own
  }, [workflow.inputs, state.graph, decide, refs])
  const flow = useReactFlow()
  const canvasRef = useRef<HTMLDivElement>(null)
  const mainRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const repositories = useAppStore((s) => s.project?.repositories)
  const tags = useAppStore((s) => s.project?.worktreeTags)
  const decideProvider = workflow.settings.decideProvider
  const ctx = useMemo<DefaultsContext>(
    () => ({ repositoryIds: (repositories ?? []).map((r) => r.id), tagIds: (tags ?? DEFAULT_WORKTREE_TAGS).map((t) => t.id), decideProvider }),
    [repositories, tags, decideProvider]
  )
  // A server without workflowDecide refuses decide.ask, one without workflowRequest decide.request, one without
  // workflowTriggers the event triggers, one without workflowWrites Set ticket status and Comment on PR, and one
  // without workflowTicketTrigger the ticket trigger, one without workflowTrekSteps Run quick button, Custom tags
  // and Speak (W6a), and one without workflowPrimary Promote and Return from primary (W6b), and one without
  // workflowAgents Start agents (W7a), and one without workflowFindings Work through findings (W7b), and one
  // without workflowReadTicket Read ticket: the palette and the quick-add don't offer them (addAt refuses a kind the
  // groups don't hold)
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
  const groups = useMemo(
    () => paletteGroups(decideOn, requestOn, triggersOn, writesOn, ticketOn, trekOn, primaryOn, agentsOn, findingsOn, readTicketOn),
    [decideOn, requestOn, triggersOn, writesOn, ticketOn, trekOn, primaryOn, agentsOn, findingsOn, readTicketOn]
  )
  const [quickAdd, setQuickAdd] = useState<{ at: Spot; left: number; top: number } | null>(null)

  /** Select a step and bring it into view */
  const show = (id: string): void => {
    setSelected(id)
    setFocus((f) => ({ id, seq: (f?.seq ?? 0) + 1 }))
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
    const box = mainRef.current?.getBoundingClientRect()
    const left = screen.x - (box?.left ?? 0)
    const top = screen.y - (box?.top ?? 0)
    // keep the popover inside the editor: pulled left at the right edge, flipped above the cursor at the bottom
    setQuickAdd({
      at: { x: at.x - CARD_WIDTH / 2, y: at.y - CARD_MID_Y },
      left: box ? Math.max(0, Math.min(left, box.width - QUICK_ADD_WIDTH)) : left,
      top: box && top + QUICK_ADD_HEIGHT > box.height ? Math.max(0, top - QUICK_ADD_HEIGHT) : top
    })
  }

  // Back online: a save that failed while the connection was down goes out again (nothing to do when nothing is unsaved)
  useEffect(() => {
    if (!offline) session.commit()
  }, [offline, session])

  // Undo/redo keys: while the page shows, focus is in the editor (or nowhere: a click on the canvas
  // leaves it on the body), and not in a text field (its own undo applies there)
  useEffect(() => {
    if (!visible || offline) return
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
  }, [visible, offline, session])

  /** Turn it on: on the newest stored workflow, through the save queue (the server decides from the stored steps) */
  const enable = (): void => {
    setNotice(null)
    setEnableError(null)
    workflowSaves.enqueue(workflow.id, (latest) => withSettings(latest, { enabled: true })).then(
      (done) => {
        if (done.sent) setNotice(saveNotice(done.from, { enabled: true }, done.result.problems))
      },
      (err: unknown) =>
        setEnableError(errorCode(err) === 'CONFLICT' ? 'It was changed elsewhere meanwhile: try again' : (getBackend().errors.inline(err) ?? 'Not saved'))
    )
  }

  return (
    <div className="wf-editor" ref={rootRef}>
      <div className="wf-editor-bar">
        <button type="button" disabled={offline || !state.canUndo} onClick={session.undo} title="Undo (⌘Z / Ctrl+Z)">
          Undo
        </button>
        <button type="button" disabled={offline || !state.canRedo} onClick={session.redo} title="Redo (⇧⌘Z / Ctrl+Y)">
          Redo
        </button>
        <span className="muted wf-save-state" role="status">
          {saveStateText(state, offline)}
        </span>
      </div>
      {state.clash && (
        <div className="wf-clash" role="alert">
          <span>The steps were changed elsewhere while you were editing them.</span>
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
      {enableError && <div className="error">{enableError}</div>}
      <div className="wf-editor-main" ref={mainRef}>
        <WorkflowPalette graph={state.graph} groups={groups} disabled={offline} onAdd={addInView} />
        <WorkflowCanvas
          graph={state.graph}
          problems={problems}
          readOnly={offline}
          visible={visible}
          focus={focus}
          onSelect={setSelected}
          onChange={session.change}
          onPaneDoubleClick={openQuickAdd}
          onDropKind={(kind, at) => {
            if (isNodeKind(kind)) addAt(kind, at)
          }}
          containerRef={canvasRef}
          refs={refs}
        />
        <WorkflowInspector
          workflow={workflow}
          graph={state.graph}
          nodeId={current}
          problems={problems}
          decide={decide}
          disabled={offline}
          onChange={session.change}
          onNotice={setNotice}
          onDeselect={() => setSelected(null)}
        />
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
      <WorkflowProblemsStrip
        graph={state.graph}
        problems={problems}
        off={!workflow.enabled}
        disabled={offline || state.dirty || state.saving}
        onShow={show}
        onEnable={enable}
      />
    </div>
  )
}
