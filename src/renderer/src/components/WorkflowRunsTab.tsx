import { useEffect, useRef, useState } from 'react'
import type { Workflow, WorkflowRun, WorkflowRunSummary } from '../../../shared/model/workflows'
import { agentsLabel, primaryLines, readsText, shownRunStatus } from '../../../shared/workflows/runs.ts'
import { useAppStore } from '../store'
import { getBackend } from '../backend'
import { revealTerminal } from '../terminals'
import { isActiveStatus, scheduleTimeZone, startedByText, triggerDetailText } from '../workflows'
import {
  RUN_STATUS_WORDS,
  STEP_STATUS_WORDS,
  cancelledByText,
  runDuration,
  runFollowKey,
  runsListKey,
  requestWait,
  stepRows
} from '../workflowRuns'
import { WorkflowRunGraph } from './WorkflowRunGraph'
import { WorkflowMark } from './workflows/WorkflowMark'
import { OFFLINE_LINE, at, useNow, useSubjectLabel, when } from './workflows/runHooks'
import { RequestAnswer } from './workflows/RunAnswer'
import { AnsweredLine, DecisionDetail, FindingsList, StepFields } from './workflows/StepRecord'

/** Runs the list asks for: the server keeps the last 50 ended ones */
const RUNS_SHOWN = 50

interface Props {
  workflow: Workflow
  offline: boolean
  /** The page shows: only then does it fetch and tick */
  visible: boolean
}

/** The workflow's runs, newest first; one opens in the run view, followed live until it ends. */
export function WorkflowRunsTab({ workflow, offline, visible }: Props): React.JSX.Element {
  const active = useAppStore((s) => s.project?.workflowRuns)
  const openRun = useAppStore((s) => s.workflowRunChosen)
  const setOpenRun = useAppStore((s) => s.setWorkflowRunChosen)
  const [runs, setRuns] = useState<WorkflowRunSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const label = useSubjectLabel()
  const listKey = runsListKey(workflow.id, workflow.lastRun, active)
  const live = (active ?? []).some((r) => r.workflowId === workflow.id)
  // While a run is open the list is not on screen: no fetch, no ticker (it fetches once it shows again)
  const now = useNow(visible && live && !openRun)

  // While the tab shows: fetched, and again when one of its runs starts, changes state or ends.
  useEffect(() => {
    if (!visible || offline || openRun) return
    let current = true
    getBackend()
      .workflows.runs.list(workflow.id, RUNS_SHOWN)
      .then(
        (list) => {
          if (!current) return
          setRuns(list)
          setError(null)
        },
        (err: unknown) => {
          if (current) setError(getBackend().errors.inline(err))
        }
      )
    return () => {
      current = false
    }
  }, [workflow.id, listKey, visible, offline, openRun])

  if (openRun) return <RunView key={openRun} runId={openRun} workflowId={workflow.id} timeZone={scheduleTimeZone(workflow)} offline={offline} visible={visible} label={label} onBack={() => setOpenRun(null)} />
  return (
    <div className="workflow-runs">
      {error && <div className="error">{error}</div>}
      {runs === null ? (
        !error && <p className="muted">{offline ? OFFLINE_LINE : 'Loading…'}</p>
      ) : runs.length === 0 ? (
        <p className="muted">No runs yet. Run starts one.</p>
      ) : (
        <div className="automation-history">
          <table>
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Started</th>
                <th scope="col">Started by</th>
                <th scope="col">Worktree</th>
                <th scope="col">Took</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td>
                    <button type="button" className="link-button workflow-run-open" onClick={() => setOpenRun(r.id)}>
                      <WorkflowMark status={r.status} label={RUN_STATUS_WORDS[r.status]} /> {RUN_STATUS_WORDS[r.status]}
                    </button>
                    {r.error && (
                      <div className="muted workflow-run-error" title={r.error}>
                        {r.error}
                      </div>
                    )}
                  </td>
                  <td>{when(r.startedAt)}</td>
                  <td className="workflow-run-by">{startedByText(r)}</td>
                  <td>{label(r.subject)}</td>
                  <td>{runDuration(r, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

interface RunViewProps {
  runId: string
  /** The tab's workflow: a run of another one (left chosen from before) is not shown */
  workflowId: string
  /** The time zone a schedule slot is shown in: the workflow's schedule's, as "Next:" and the missed-runs prompt use */
  timeZone: string
  offline: boolean
  visible: boolean
  label: (subject: WorkflowRunSummary['subject']) => string
  onBack: () => void
}

/** One run: its head, Cancel while it goes on, and each step's record. Refetched whenever its summary moves, and once when it ends. */
function RunView({ runId, workflowId, timeZone, offline, visible, label, onBack }: RunViewProps): React.JSX.Element {
  const followKey = useAppStore((s) => runFollowKey(runId, s.project?.workflowRuns))
  const terminals = useAppStore((s) => s.terminals)
  const [run, setRun] = useState<WorkflowRun | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)
  /** Bumped after an answer is sent: one more fetch, so a refetch that failed then can't leave the panel on "Sending…" */
  const [refetch, setRefetch] = useState(0)
  /** Cancel's refusal: its own, so the next refetch (which clears `error`) does not wipe it */
  const [cancelError, setCancelError] = useState<string | null>(null)
  useEffect(() => setCancelError(null), [runId])
  const rootRef = useRef<HTMLDivElement>(null)
  /** Laid out: false while a narrow page shows the list instead of this detail (display: none, no boxes). Starts false, so a hidden detail is never reported in view before its first measure. */
  const [laidOut, setLaidOut] = useState(false)
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = (): void => setLaidOut(el.getClientRects().length > 0)
    measure()
    // A container query swapping the panes hides or shows this element: its size goes to or from zero.
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  // On screen while the page shows and its detail pane is laid out (a narrow page back on its list is
  // not): main leaves this run's decision notification out (attentionSelect reports it)
  const onScreen = visible && laidOut
  useEffect(() => {
    if (!onScreen) return
    useAppStore.getState().setWorkflowRunInView(runId)
    return () => {
      if (useAppStore.getState().workflowRunInView === runId) useAppStore.getState().setWorkflowRunInView(null)
    }
  }, [runId, onScreen])
  useEffect(() => {
    if (!visible || offline) return
    let current = true
    getBackend()
      .workflows.runs.get(runId)
      .then(
        (r) => {
          if (!current) return
          if (r.workflowId !== workflowId) {
            useAppStore.getState().setWorkflowRunChosen(null)
            return
          }
          setRun(r)
          setError(null)
        },
        (err: unknown) => {
          if (current) setError(getBackend().errors.inline(err))
        }
      )
    return () => {
      current = false
    }
  }, [runId, workflowId, followKey, refetch, visible, offline])
  const going = !!run && isActiveStatus(run.status)
  const wait = run ? requestWait(run) : null
  const now = useNow(visible && going)
  const stepsRef = useRef<HTMLOListElement>(null)
  /** A step on the graph: its first record into view */
  const showStep = (nodeId: string): void => {
    stepsRef.current?.querySelector(`[data-node="${CSS.escape(nodeId)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }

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
  const detail = run ? triggerDetailText(run.trigger, timeZone) : null
  /** W4a: the agent that cancelled it over MCP; null otherwise */
  const cancelledBy = run ? cancelledByText(run) : null

  return (
    <div className="workflow-run-view" ref={rootRef}>
      <button type="button" className="link-button" onClick={onBack}>
        ‹ All runs
      </button>
      {error && <div className="error">{error}</div>}
      {cancelError && <div className="error">{cancelError}</div>}
      {!run ? (
        !error && <p className="muted">{offline ? OFFLINE_LINE : 'Loading…'}</p>
      ) : (
        <>
          <div className="workflow-run-head">
            <WorkflowMark status={shownRunStatus(run)} label={RUN_STATUS_WORDS[shownRunStatus(run)]} />
            <strong>{RUN_STATUS_WORDS[shownRunStatus(run)]}</strong>
            <span className="muted">
              {when(run.startedAt)} · <span className="workflow-run-by">{startedByText(run)}</span>
              {detail ? ` · ${detail}` : ''} · {label(run.subject)} · {runDuration(run, now)} · version {run.workflowVersion}
            </span>
            {going && (
              <button type="button" className="workflow-cancel" disabled={offline || cancelling} onClick={() => void cancel()}>
                {cancelling ? 'Cancelling…' : 'Cancel run'}
              </button>
            )}
          </div>
          {run.error && <div className="error-text">{run.error}</div>}
          {cancelledBy && <div className="muted workflow-run-cancelled-by">{cancelledBy}</div>}
          {primaryLines(run).map((text) => (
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
          {wait && <RequestAnswer key={`${run.id}:${wait.step}`} runId={run.id} wait={wait} offline={offline} onAnswered={() => setRefetch((n) => n + 1)} />}
          <WorkflowRunGraph key={run.id} run={run} onPick={showStep} />
          <ol className="workflow-run-steps" ref={stepsRef}>
            {stepRows(run).map((s, i) => {
              const reads = readsText(s.reads, at)
              // W7a: "2 of 3 done": the run's wait belongs to its last step only
              const agentsText = agentsLabel(run.steps[i], i === run.steps.length - 1 ? run.wait : undefined)
              return (
                <li key={i} className={`workflow-run-step ${s.status}`} data-node={s.nodeId}>
                  <div className="workflow-step-head">
                    <WorkflowMark status={s.status} label={STEP_STATUS_WORDS[s.status]} />
                    <strong>{s.label}</strong> <code>{s.nodeId}</code>
                    <span className="muted">
                      {when(s.startedAt)}
                      {s.endedAt !== undefined ? ` – ${at(s.endedAt)}` : ''}
                      {s.port ? ` · left by ${s.port}` : ''}
                      {agentsText ? ` · ${agentsText}` : ''}
                      {s.findingsText ? ` · ${s.findingsText}` : ''}
                      {s.fixed ? ` · ${s.fixed}` : ''}
                    </span>
                    {s.sessionId && Object.hasOwn(terminals, s.sessionId) && (
                      <button type="button" className="link-button" onClick={() => revealTerminal(s.sessionId as string)}>
                        Show session
                      </button>
                    )}
                    {(s.agents ?? [])
                      .filter((a) => Object.hasOwn(terminals, a.sessionId))
                      .map((a) => (
                        <button key={a.key} type="button" className="link-button" onClick={() => revealTerminal(a.sessionId)}>
                          Show {a.key}
                        </button>
                      ))}
                  </div>
                  {reads && <div className="muted workflow-step-reads">{reads}</div>}
                  {s.error && <div className="error-text">{s.error}</div>}
                  {s.findings && <FindingsList groups={s.findings} />}
                  {s.decision && <DecisionDetail row={s} />}
                  {s.answeredBy !== undefined && <AnsweredLine run={run} row={s} />}
                  <StepFields title="Inputs" fields={s.inputs} />
                  <StepFields title="Outputs" fields={s.outputs} />
                </li>
              )
            })}
          </ol>
        </>
      )}
    </div>
  )
}

