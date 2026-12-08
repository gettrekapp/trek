// src/renderer/src/components/workflows/WorkflowRunArea.tsx
// Runs mode: the run shown, drawn on the canvas (its own snapshot, read-only, each card marked by the
// run) with the run list and its detail in the side panel. A card picked unfolds its record; a record
// picked selects its card. With no runs the canvas shows the workflow as it is now, dimmed.
import { useCallback, useMemo, useRef, useState } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import type { Workflow, WorkflowProblem, WorkflowRefs } from '../../../../shared/model/workflows'
import { useAppStore } from '../../store'
import { runMarks, type RunMarks } from '../../workflowFlow'
import type { Graph } from '../../workflowGraph'
import { runToShow, runVersionLabel } from '../../workflowRuns'
import { WorkflowCanvas } from '../WorkflowCanvas'
import type { StepFocus } from '../WorkflowCanvas'
import { useRun, useRunList, when } from './runHooks'
import { WorkflowRunsPanel } from './WorkflowRunsPanel'
import { WorkflowSidePanel } from './WorkflowSidePanel'

interface Props {
  workflow: Workflow
  /** The workflow's steps now: what the canvas shows while there is no run */
  graph: Graph
  refs: WorkflowRefs
  offline: boolean
  visible: boolean
  runBlocked: string | null
  onRun(): void
}

const NO_PROBLEMS: readonly WorkflowProblem[] = []
/** No run to draw: every card unreached */
const NO_MARKS: RunMarks = { status: new Map(), taken: new Set(), result: new Map(), runs: new Map() }
const ignore = (): void => {}

/** What is picked, with the run it was picked in: another run starts with nothing picked, from its first render */
interface Picked {
  run: string
  /** The step whose card is selected */
  step: string | null
  /** The step a canvas click last picked: its records unfold */
  reveal: { nodeId: string; seq: number } | null
  /** The card a record's head asked the canvas to select */
  focus: StepFocus | null
}
const nothing = (run: string): Picked => ({ run, step: null, reveal: null, focus: null })

export function WorkflowRunArea(props: Props): React.JSX.Element {
  // Its own provider: this canvas's view and selection are not the editor's
  return (
    <ReactFlowProvider>
      <RunArea {...props} />
    </ReactFlowProvider>
  )
}

function RunArea({ workflow, graph, refs, offline, visible, runBlocked, onRun }: Props): React.JSX.Element {
  const chosen = useAppStore((s) => s.workflowRunChosen)
  const setChosen = useAppStore((s) => s.setWorkflowRunChosen)
  const { runs, error: listError } = useRunList(workflow, visible, offline)
  const runId = runToShow(chosen, runs)
  const { run, error: runError, refetch } = useRun(runId, workflow.id, visible, offline)

  // The run drawn (null while it loads and with no runs: cards picked then pick nothing)
  const drawn = run?.id ?? null
  const drawnNow = useRef(drawn)
  drawnNow.current = drawn
  const [picked, setPicked] = useState<Picked | null>(null)
  const [expandSeq, setExpandSeq] = useState(0)
  /** The card the canvas last said is selected, and the one a record asked it to select (its report is then no canvas click), each with its run */
  const onCanvas = useRef<{ run: string; id: string | null } | null>(null)
  const asked = useRef<{ run: string; id: string } | null>(null)
  // Another run drawn: what was picked in the one before is forgotten, so coming back to that run
  // does not hand its fresh canvas (keyed by the run, nothing selected) the old pick to select again
  const [pickedFor, setPickedFor] = useState(drawn)
  if (pickedFor !== drawn) {
    setPickedFor(drawn)
    setPicked(null)
    onCanvas.current = null
    asked.current = null
  }
  const mine = picked !== null && picked.run === drawn ? picked : null

  const marks = useMemo(() => (run ? runMarks(run) : NO_MARKS), [run])
  const shown = useMemo<Graph>(() => (run ? { nodes: run.snapshot.nodes, edges: run.snapshot.edges } : graph), [run, graph])

  /**
   * The canvas's selection (React Flow reports it when it mounts, when it changes, and again whenever
   * this function is a new one: so it is one function for good, and a report of what it said last is
   * dropped). A card clicked: its records unfold and come into view, and a folded panel opens. A card
   * a record's head selected: nothing more (the head's own click folds or unfolds that record). The
   * empty canvas clicked: nothing is picked.
   */
  const onCard = useCallback((id: string | null): void => {
    const at = drawnNow.current
    if (at === null) return
    const was = onCanvas.current?.run === at ? onCanvas.current.id : null
    if (id === was) return
    onCanvas.current = { run: at, id }
    const own = id !== null && asked.current?.run === at && asked.current.id === id
    asked.current = null
    setPicked((p) => {
      const base = p !== null && p.run === at ? p : nothing(at)
      if (id === null) return nothing(at)
      if (own) return { ...base, step: id }
      return { ...base, step: id, reveal: { nodeId: id, seq: (base.reveal?.seq ?? 0) + 1 } }
    })
    if (id !== null && !own) setExpandSeq((n) => n + 1)
  }, [])
  /** A record's head clicked: its card is selected and brought into view */
  const onRecord = useCallback((id: string): void => {
    const at = drawnNow.current
    if (at === null) return
    const selected = onCanvas.current?.run === at ? onCanvas.current.id : null
    asked.current = selected === id ? null : { run: at, id }
    setPicked((p) => {
      const base = p !== null && p.run === at ? p : nothing(at)
      return { ...base, step: id, focus: { id, seq: (base.focus?.seq ?? 0) + 1 } }
    })
  }, [])

  const version = run ? runVersionLabel(run.workflowVersion, workflow.version) : null
  return (
    <div className="wf-run">
      <div className="wf-run-canvas">
        {/* Keyed by the run: each one is fitted to the view when it shows. visible={false}: that only gates the Delete keys, which a run has no use for */}
        <WorkflowCanvas key={drawn ?? 'none'} graph={shown} problems={NO_PROBLEMS} readOnly visible={false} focus={mine?.focus ?? null} onSelect={onCard} onChange={ignore} refs={refs} marks={marks} />
        {run && (
          <span className="wf-run-label">
            Run of {when(run.startedAt)} · read-only{version ? ` · ${version}` : ''}
          </span>
        )}
      </div>
      <WorkflowSidePanel mode="runs" label="Runs" expandSeq={expandSeq}>
        <WorkflowRunsPanel
          workflow={workflow}
          runs={runs}
          listError={listError}
          runId={runId}
          run={run}
          runError={runError}
          offline={offline}
          visible={visible}
          picked={mine?.step ?? null}
          reveal={mine?.reveal ?? null}
          onSelectRun={setChosen}
          onPickStep={onRecord}
          onAnswered={refetch}
          runBlocked={runBlocked}
          onRun={onRun}
        />
      </WorkflowSidePanel>
    </div>
  )
}
