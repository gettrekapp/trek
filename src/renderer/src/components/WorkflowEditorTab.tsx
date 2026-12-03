// The Editor tab: the workflow's steps on a canvas — palette, canvas, inspector, problems strip.
// Its edits go through a canvas session (useCanvasSession): autosaved, undoable, with a prompt when
// another window changed the steps meanwhile. The page mounts it with `key={workflow.id}`.
import { useMemo, useState } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { Workflow } from '../../../shared/model/workflows'
import { validateWorkflow } from '../../../shared/workflows/validate'
import { saveStateText } from '../canvasSession'
import { useCanvasSession } from './useCanvasSession'
import { WorkflowCanvas } from './WorkflowCanvas'
import type { StepFocus } from './WorkflowCanvas'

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
  const problems = useMemo(() => validateWorkflow({ inputs: workflow.inputs, ...state.graph }), [workflow.inputs, state.graph])
  const selectedNode = selected === null ? undefined : state.graph.nodes.find((n) => n.id === selected)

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
      <div className="wf-editor-main">
        <WorkflowCanvas graph={state.graph} problems={problems} readOnly={offline} visible={visible} focus={focus} onSelect={setSelected} onChange={session.change} />
        <aside className="wf-inspector" aria-label="Step">
          <p className="muted">{selectedNode ? `${selectedNode.id} selected` : 'Select a step to edit it.'}</p>
        </aside>
      </div>
    </div>
  )
}
