// The Editor tab: the workflow's steps on a canvas — palette, canvas, inspector, problems strip.
// Its edits go through a canvas session (useCanvasSession): autosaved, undoable, with a prompt when
// another window changed the steps meanwhile. The page mounts it with `key={workflow.id}`.
import { useMemo, useRef, useState } from 'react'
import { ReactFlowProvider, useReactFlow } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { NodeKind, Workflow } from '../../../shared/model/workflows'
import { DEFAULT_WORKTREE_TAGS } from '../../../shared/types'
import { isNodeKind } from '../../../shared/workflows/registry'
import { validateWorkflow } from '../../../shared/workflows/validate'
import { saveStateText } from '../canvasSession'
import { useAppStore } from '../store'
import type { DefaultsContext, Spot } from '../workflowGraph'
import { addNode, freeSpot } from '../workflowGraph'
import { useCanvasSession } from './useCanvasSession'
import { CARD_MID_Y, CARD_WIDTH, WorkflowCanvas } from './WorkflowCanvas'
import type { StepFocus } from './WorkflowCanvas'
import { WorkflowInspector } from './WorkflowInspector'
import { QUICK_ADD_HEIGHT, QUICK_ADD_WIDTH, QuickAdd, WorkflowPalette } from './WorkflowPalette'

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
  const { session, state } = useCanvasSession(workflow, setNotice)
  const [selected, setSelected] = useState<string | null>(null)
  const [focus, setFocus] = useState<StepFocus | null>(null)
  // The selected step, while it exists (a delete, an undo or another window's change can take it away)
  const current = selected !== null && state.graph.nodes.some((n) => n.id === selected) ? selected : null
  const problems = useMemo(() => validateWorkflow({ inputs: workflow.inputs, ...state.graph }), [workflow.inputs, state.graph])
  const flow = useReactFlow()
  const canvasRef = useRef<HTMLDivElement>(null)
  const mainRef = useRef<HTMLDivElement>(null)
  const repositories = useAppStore((s) => s.project?.repositories)
  const tags = useAppStore((s) => s.project?.worktreeTags)
  const ctx = useMemo<DefaultsContext>(
    () => ({ repositoryIds: (repositories ?? []).map((r) => r.id), tagIds: (tags ?? DEFAULT_WORKTREE_TAGS).map((t) => t.id) }),
    [repositories, tags]
  )
  const [quickAdd, setQuickAdd] = useState<{ at: Spot; left: number; top: number } | null>(null)

  /** Select a step and bring it into view */
  const show = (id: string): void => {
    setSelected(id)
    setFocus((f) => ({ id, seq: (f?.seq ?? 0) + 1 }))
  }
  const addAt = (kind: NodeKind, at: Spot): void => {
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

  return (
    <div className="wf-editor">
      <div className="wf-editor-bar">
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
      <div className="wf-editor-main" ref={mainRef}>
        <WorkflowPalette graph={state.graph} disabled={offline} onAdd={addInView} />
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
        />
        <WorkflowInspector
          workflow={workflow}
          graph={state.graph}
          nodeId={current}
          problems={problems}
          disabled={offline}
          onChange={session.change}
          onNotice={setNotice}
          onDeselect={() => setSelected(null)}
        />
        {quickAdd && (
          <QuickAdd
            graph={state.graph}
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
    </div>
  )
}
