// src/renderer/src/components/workflows/RunDetail.tsx
// The run shown: its heading, Cancel while it goes on, the answer it waits for, its notes, and each
// step's record. The canvas beside it draws the same run; a card picked there unfolds its record here.
import { useEffect, useRef, useState } from 'react'
import type { WorkflowRun, WorkflowRunSummary } from '../../../../shared/model/workflows'
import { primaryLines, shownRunStatus, stackLines } from '../../../../shared/workflows/runs.ts'
import { getBackend } from '../../backend'
import { useAppStore } from '../../store'
import { isActiveStatus, startedByText, triggerDetailText } from '../../workflows'
import { RUN_STATUS_WORDS, cancelledByText, parentRunOf, requestWait, runDuration, runVersionLabel, stepRows } from '../../workflowRuns'
import { RequestAnswer } from './RunAnswer'
import { useNow, when } from './runHooks'
import { StepRecord } from './StepRecord'
import { WorkflowMark } from './WorkflowMark'

interface Props {
  run: WorkflowRun
  /** The workflow's version now: a run of another says so */
  currentVersion: number
  /** The time zone a schedule slot is shown in: the workflow's schedule's, as "Next:" and the missed-runs prompt use */
  timeZone: string
  offline: boolean
  visible: boolean
  label(subject: WorkflowRunSummary['subject']): string
  /** The step whose card is picked */
  picked: string | null
  /** The step a canvas click just picked, with a count that grows each time: its records unfold. Null once its records have (onRevealed) */
  reveal: { nodeId: string; seq: number } | null
  /** That reveal's records have unfolded: it is not done again when this mounts anew (the side panel folded and shown) */
  onRevealed(seq: number): void
  onPickStep(nodeId: string): void
  /** An answer was sent: fetch the run once more */
  onAnswered(): void
}

/** Mounted with `key={run.id}`: what it holds (Cancel's refusal) is one run's */
export function RunDetail({ run, currentVersion, timeZone, offline, visible, label, picked, reveal, onRevealed, onPickStep, onAnswered }: Props): React.JSX.Element {
  const [cancelling, setCancelling] = useState(false)
  /** Cancel's refusal: its own, so a refetch does not wipe it */
  const [cancelError, setCancelError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  /** Laid out: false while it has no boxes (the page or the workspace hidden). Starts false, so a hidden detail is never reported in view before its first measure. A folded side panel does not mount it at all. */
  const [laidOut, setLaidOut] = useState(false)
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = (): void => setLaidOut(el.getClientRects().length > 0)
    measure()
    // Hidden or shown by a container above: its size goes to or from zero
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  // On screen while the page shows and this is laid out: main leaves this run's decision notification
  // out (attentionSelect reports it)
  const onScreen = visible && laidOut
  const runId = run.id
  useEffect(() => {
    if (!onScreen) return
    useAppStore.getState().setWorkflowRunInView(runId)
    return () => {
      if (useAppStore.getState().workflowRunInView === runId) useAppStore.getState().setWorkflowRunInView(null)
    }
  }, [runId, onScreen])

  // After the records' own effects (a child's run first): each reveal unfolds and scrolls once
  const revealSeq = reveal?.seq ?? null
  useEffect(() => {
    if (revealSeq !== null) onRevealed(revealSeq)
  }, [revealSeq, onRevealed])

  const going = isActiveStatus(run.status)
  const wait = requestWait(run)
  const now = useNow(visible && going)
  const cancel = async (): Promise<void> => {
    setCancelling(true)
    setCancelError(null)
    try {
      await getBackend().workflows.runs.cancel(runId)
    } catch (err) {
      setCancelError(getBackend().errors.inline(err))
    } finally {
      setCancelling(false)
    }
  }
  /** What the event was ("checks failed: build", "the 2026-01-05 09:00 slot"); null for a hand run */
  const detail = triggerDetailText(run.trigger, timeZone)
  /** W4a: the agent that cancelled it over MCP; null otherwise */
  const cancelledBy = cancelledByText(run)
  /** Run workflow: the run whose step started this one */
  const parent = parentRunOf(run)
  const showWorkflow = useAppStore((s) => s.showWorkflow)
  const version = runVersionLabel(run.workflowVersion, currentVersion)
  const status = shownRunStatus(run)
  const rows = stepRows(run)
  const seen = new Set<string>()

  return (
    <div className="workflow-run-view" ref={rootRef}>
      {cancelError && <div className="error">{cancelError}</div>}
      <div className="workflow-run-head">
        <WorkflowMark status={status} label={RUN_STATUS_WORDS[status]} decorative />
        <strong>{RUN_STATUS_WORDS[status]}</strong>
        {going && (
          <button type="button" className="workflow-cancel" disabled={offline || cancelling} onClick={() => void cancel()}>
            {cancelling ? 'Cancelling…' : 'Cancel run'}
          </button>
        )}
        <span className="muted wf-run-head-line">
          {when(run.startedAt)} · <span className="workflow-run-by">{startedByText(run)}</span>
          {detail ? ` · ${detail}` : ''} · {label(run.subject)} · {runDuration(run, now)} · {version ?? `version ${run.workflowVersion}`}
        </span>
      </div>
      {parent && (
        <button type="button" className="link-button workflow-run-parent" onClick={() => showWorkflow(parent.workflowId, parent.runId)}>
          {parent.label}
        </button>
      )}
      {wait && <RequestAnswer key={`${run.id}:${wait.step}`} runId={run.id} wait={wait} offline={offline} onAnswered={onAnswered} />}
      {run.error && <div className="error-text">{run.error}</div>}
      {cancelledBy && <div className="muted workflow-run-cancelled-by">{cancelledBy}</div>}
      {primaryLines(run).map((text) => (
        <div key={text} className="muted workflow-run-primary">
          {text}
        </div>
      ))}
      {stackLines(run).map((text) => (
        <div key={text} className="muted workflow-run-primary">
          {text}
        </div>
      ))}
      {run.notes && run.notes.length > 0 && (
        <ul className="workflow-run-notes">
          {run.notes.map((text, i) => (
            <li key={i} className="muted">
              {text}
            </li>
          ))}
        </ul>
      )}
      <h4 className="wf-inspector-heading">Steps</h4>
      <ol className="workflow-run-steps">
        {rows.map((s, i) => {
          const first = !seen.has(s.nodeId)
          seen.add(s.nodeId)
          return (
            <StepRecord
              key={i}
              run={run}
              row={s}
              index={i}
              last={i === rows.length - 1}
              picked={picked === s.nodeId}
              reveal={reveal?.nodeId === s.nodeId ? reveal.seq : 0}
              first={first}
              onPick={onPickStep}
            />
          )
        })}
      </ol>
    </div>
  )
}
