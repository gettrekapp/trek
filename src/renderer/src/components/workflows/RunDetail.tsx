// src/renderer/src/components/workflows/RunDetail.tsx
// The run shown: its heading, Pause/Resume and Cancel while it goes on, the answer it waits for, its notes, and each
// step's record (with its ⋯ menu of hand actions, run handling). The canvas beside it draws the same run; a card picked
// there unfolds its record here.
import { useEffect, useRef, useState } from 'react'
import type { WorkflowRun, WorkflowRunSummary } from '../../../../shared/model/workflows'
import { pausedText, primaryLines, runBlockedText, shownRunState, stackLines } from '../../../../shared/workflows/runs.ts'
import { getBackend } from '../../backend'
import { useAppStore } from '../../store'
import { useFeatures } from '../../useFeatures'
import { isActiveStatus, startedByText, triggerDetailText } from '../../workflows'
import { RUN_STATE_WORDS, cancelledByText, holdLeft, parentRunOf, requestWait, runDuration, runVersionLabel, sendHold, stepRows, type SendHold } from '../../workflowRuns'
import { RequestAnswer } from './RunAnswer'
import { at, useNow, when } from './runHooks'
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
  /** An answer or a hand action (Pause, Resume, a step's) was sent: fetch the run once more */
  onAnswered(): void
}

/** Mounted with `key={run.id}`: what it holds (the head buttons' refusal) is one run's */
export function RunDetail({ run, currentVersion, timeZone, offline, visible, label, picked, reveal, onRevealed, onPickStep, onAnswered }: Props): React.JSX.Element {
  const [cancelling, setCancelling] = useState(false)
  /** Pause or Resume is being sent */
  const [pausing, setPausing] = useState(false)
  /** The server's run after a Pause or Resume (its updatedAt): the button holds until the window's copy is as new, never past its deadline */
  const [pauseHold, setPauseHold] = useState<SendHold | null>(null)
  /** Cancel's, Pause's or Resume's refusal: its own, so a refetch does not wipe it */
  const [headError, setHeadError] = useState<string | null>(null)
  /** Run handling: the server can pause runs and act on their steps */
  const handling = useFeatures().workflowRunHandling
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

  // A Pause or Resume holds the button until the run shown is as new as the server's answer (never past 10 s from the server's answer)
  const runUpdatedAt = run.updatedAt
  useEffect(() => {
    if (pauseHold === null) return
    if (runUpdatedAt >= pauseHold.until) {
      setPauseHold(null)
      return
    }
    const timer = setTimeout(() => setPauseHold(null), holdLeft(pauseHold, Date.now()))
    return () => clearTimeout(timer)
  }, [pauseHold, runUpdatedAt])

  const going = isActiveStatus(run.status)
  const wait = requestWait(run)
  const now = useNow(visible && going)
  const cancel = async (): Promise<void> => {
    setCancelling(true)
    setHeadError(null)
    try {
      await getBackend().workflows.runs.cancel(runId)
    } catch (err) {
      setHeadError(getBackend().errors.inline(err))
    } finally {
      setCancelling(false)
    }
  }
  /** Run handling: Pause (the current step finishes, then the run holds), or Resume a paused run */
  const togglePause = async (): Promise<void> => {
    setPausing(true)
    setHeadError(null)
    try {
      const answer = run.paused ? await getBackend().workflows.runs.resume(runId) : await getBackend().workflows.runs.pause(runId)
      setPauseHold(sendHold(answer, Date.now()))
      onAnswered()
    } catch (err) {
      setHeadError(getBackend().errors.inline(err))
    } finally {
      setPausing(false)
    }
  }
  /** What the event was ("checks failed: build", "the 2026-01-05 09:00 slot"); null for a hand run */
  const detail = triggerDetailText(run.trigger, timeZone)
  /** W4a: the agent that cancelled it over MCP; null otherwise */
  const cancelledBy = cancelledByText(run)
  /** Run workflow: the run whose step started this one */
  const parent = parentRunOf(run)
  const showWorkflow = useAppStore((s) => s.showWorkflow)
  // A Promote waiting for the main checkout: what blocks it (uncommitted changes there, another branch), live from the summaries
  const blocked = useAppStore((s) => runBlockedText(run.id, s.project?.workflowRuns))
  const version = runVersionLabel(run.workflowVersion, currentVersion)
  const state = shownRunState(run)
  /** "Paused by you at 10:12" once held, "Pausing after this step (…)" while its step finishes; null when not paused */
  const pausedLine = pausedText(run, at)
  /** A queued run can't be paused (cancel it instead); an ended one has nothing to pause */
  const canPause = handling && (run.status === 'running' || run.status === 'waiting')
  /** Sent, or sent and the window's run not caught up yet: the button still reads what it did before, held */
  const pauseHeld = pausing || (pauseHold !== null && run.updatedAt < pauseHold.until)
  const rows = stepRows(run)
  const seen = new Set<string>()

  return (
    <div className="workflow-run-view" ref={rootRef} tabIndex={-1}>
      {headError && <div className="error">{headError}</div>}
      <div className="workflow-run-head">
        <WorkflowMark status={state} label={RUN_STATE_WORDS[state]} decorative />
        <strong>{RUN_STATE_WORDS[state]}</strong>
        {canPause && (
          <button type="button" className="workflow-pause" data-action={run.paused ? 'resume' : 'pause'} disabled={offline || pauseHeld} onClick={() => void togglePause()}>
            {run.paused ? (pauseHeld ? 'Resuming…' : 'Resume') : pauseHeld ? 'Pausing…' : 'Pause'}
          </button>
        )}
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
      {pausedLine && <div className="muted workflow-run-paused">{pausedLine}</div>}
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
      {blocked && (
        <div className="workflow-warning workflow-run-blocked" role="status">
          {blocked}
        </div>
      )}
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
              handling={handling}
              currentVersion={currentVersion}
              offline={offline}
              onChanged={onAnswered}
            />
          )
        })}
      </ol>
    </div>
  )
}
