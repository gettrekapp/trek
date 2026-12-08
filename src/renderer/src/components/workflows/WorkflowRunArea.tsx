// src/renderer/src/components/workflows/WorkflowRunArea.tsx
// Runs mode: the run shown, drawn on the canvas (its own snapshot, read-only, each card marked by the
// run) with the run list and its detail in the side panel. A card picked unfolds its record; a record
// picked selects its card. With no runs the canvas shows the workflow as it is now, dimmed; while a run
// is on its way it keeps the run it drew before (under that run's own label), or says Loading….
import { useCallback, useMemo, useRef, useState } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import type { Workflow, WorkflowProblem, WorkflowRefs, WorkflowRun } from '../../../../shared/model/workflows'
import { useAppStore } from '../../store'
import { runMarks, type RunMarks } from '../../workflowFlow'
import type { Graph } from '../../workflowGraph'
import { runPin, runToShow, runVersionLabel } from '../../workflowRuns'
import { WorkflowCanvas } from '../WorkflowCanvas'
import type { StepFocus } from '../WorkflowCanvas'
import { OFFLINE_LINE, useRun, useRunList, when } from './runHooks'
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
  /** The step a canvas click last picked: its records unfold (`seq` grows with every one, over all runs) */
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
  // With nothing chosen the newest run shows, and stays: a run that starts later (a trigger's) joins the
  // list without taking the canvas and the detail from the one being read. This area is one workflow's
  // (the workspace is keyed by it) and mounts when Runs shows, so the pin is that visit's.
  const [pin, setPin] = useState<string | null>(null)
  const pinNow = runPin(pin, chosen, runs)
  if (pinNow !== pin) setPin(pinNow)
  const runId = runToShow(chosen, runs, pinNow)
  const { run, error: runError, refetch } = useRun(runId, workflow.id, visible, offline)

  // The run on the canvas: the one shown, or, while that one is on its way (or its fetch failed), the
  // one drawn before it, which keeps its own label and picks. With no run to show: none.
  const before = useRef<WorkflowRun | null>(null)
  if (run !== null) before.current = run
  const onCanvasRun = run ?? (runId !== null ? before.current : null)
  /** No run and no word yet on whether there is one: neither a run nor the workflow as it is can be drawn */
  const pending = onCanvasRun === null && (runId !== null || (runs === null && listError === null && !offline))

  // The run drawn (null with none: cards picked then pick nothing)
  const drawn = onCanvasRun?.id ?? null
  const drawnNow = useRef(drawn)
  drawnNow.current = drawn
  const [picked, setPicked] = useState<Picked | null>(null)
  const [expandSeq, setExpandSeq] = useState(0)
  /** Counts the reveals, and the last one whose records have unfolded: a detail mounted anew (the side panel folded and shown) does not unfold them again */
  const revealCount = useRef(0)
  const [revealed, setRevealed] = useState(0)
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

  const marks = useMemo(() => (onCanvasRun ? runMarks(onCanvasRun) : NO_MARKS), [onCanvasRun])
  const shown = useMemo<Graph>(() => (onCanvasRun ? { nodes: onCanvasRun.snapshot.nodes, edges: onCanvasRun.snapshot.edges, notes: [], frames: [] } : graph), [onCanvasRun, graph])
  const shownNow = useRef(shown)
  shownNow.current = shown

  /** A card picked on the canvas: its records unfold and come into view, and a folded panel opens */
  const reveal = useCallback((at: string, id: string): void => {
    const seq = ++revealCount.current
    setPicked((p) => ({ ...(p !== null && p.run === at ? p : nothing(at)), step: id, reveal: { nodeId: id, seq } }))
    setExpandSeq((n) => n + 1)
  }, [])
  /**
   * The canvas's selection (React Flow reports it when it mounts, when it changes, and again whenever
   * this function is a new one: so it is one function for good, and a report of what it said last is
   * dropped). A card selected by a click was revealed by the click already (onCardClick, which comes
   * first); one selected from the keyboard is revealed here. A card a record's head selected: nothing
   * more (the head's own click folds or unfolds that record). The empty canvas clicked: nothing is picked.
   */
  const onCard = useCallback(
    (id: string | null): void => {
      const at = drawnNow.current
      if (at === null) return
      const was = onCanvas.current?.run === at ? onCanvas.current.id : null
      if (id === was) return
      onCanvas.current = { run: at, id }
      const own = id !== null && asked.current?.run === at && asked.current.id === id
      asked.current = null
      if (id === null) setPicked(nothing(at))
      else if (own) setPicked((p) => ({ ...(p !== null && p.run === at ? p : nothing(at)), step: id }))
      else reveal(at, id)
    },
    [reveal]
  )
  /**
   * A card clicked, selected already or not: revealed, so a click on the selected card unfolds its
   * record again (folded by its head, or the panel folded). The selection this click makes is noted
   * here, so its report (onCard) does not reveal it a second time.
   */
  const onCardClick = useCallback(
    (id: string): void => {
      const at = drawnNow.current
      if (at === null) return
      onCanvas.current = { run: at, id }
      asked.current = null
      reveal(at, id)
    },
    [reveal]
  )
  /** A record's head clicked: its card is selected and brought into view */
  const onRecord = useCallback((id: string): void => {
    const at = drawnNow.current
    if (at === null) return
    const selected = onCanvas.current?.run === at ? onCanvas.current.id : null
    // A card the graph drawn lacks is never selected, so no report of it comes: nothing to wait for
    // (left set, it would swallow the reveal of a later selection of that id)
    const there = shownNow.current.nodes.some((n) => n.id === id)
    asked.current = selected === id || !there ? null : { run: at, id }
    setPicked((p) => {
      const base = p !== null && p.run === at ? p : nothing(at)
      return { ...base, step: id, focus: { id, seq: (base.focus?.seq ?? 0) + 1 } }
    })
  }, [])

  const version = onCanvasRun ? runVersionLabel(onCanvasRun.workflowVersion, workflow.version) : null
  const pendingReveal = mine?.reveal && mine.reveal.seq !== revealed ? mine.reveal : null
  return (
    <div className="wf-run">
      <div className="wf-run-canvas">
        {pending ? (
          // The panel says why when the fetch failed
          !runError && <p className="muted wf-run-loading">{offline ? OFFLINE_LINE : 'Loading…'}</p>
        ) : (
          // Keyed by the run: each one is fitted to the view when it shows
          <WorkflowCanvas key={drawn ?? 'none'} graph={shown} problems={NO_PROBLEMS} readOnly visible={visible} focus={mine?.focus ?? null} onSelect={onCard} onNodeClick={onCardClick} onChange={ignore} refs={refs} marks={marks} />
        )}
        {/* The run drawn, which is the one before while the run shown is on its way */}
        {onCanvasRun && (
          <span className="wf-run-label" data-run={onCanvasRun.id}>
            Run of {when(onCanvasRun.startedAt)} · read-only{version ? ` · ${version}` : ''}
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
          picked={run ? (mine?.step ?? null) : null}
          reveal={run ? pendingReveal : null}
          onRevealed={setRevealed}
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
