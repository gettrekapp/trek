// src/renderer/src/components/WorktreeWorkflowStrip.tsx
// Under the worktree header: each workflow run going on this worktree, with the answer it waits for
// (an Approve each step gate or a Request decision), Cancel run and Open run, so the run need not be
// hunted down on the Workflows page. While a run is held paused it names the step it goes to next ("next: …"), or none.
import { useCallback, useEffect, useState } from 'react'
import type { WorkflowRun } from '../../../shared/model/workflows'
import { getBackend } from '../backend'
import { mainCheckoutBlocked, rowWorkflowRuns, type CardWorkflowRun } from '../sidebarRow'
import { useAppStore } from '../store'
import { requestWait, runFollowKey, runStepText } from '../workflowRuns'
import { runBlockedText } from '../../../shared/workflows/runs.ts'
import { RequestAnswer } from './workflows/RunAnswer'
import { WorkflowMark } from './workflows/WorkflowMark'

/**
 * The active runs on the worktree `worktreeId`, oldest first; on a main checkout (`main`), also the runs whose Promote
 * waits for it and is blocked by it (its uncommitted changes, another branch). Nothing when there are none
 */
export function WorktreeWorkflowStrip({
  worktreeId,
  main,
  offline
}: {
  worktreeId: string
  /** The row is a main checkout: its repository and server ('home' or a worker's id) */
  main?: { repoId: string | undefined; server: string }
  offline: boolean
}): React.JSX.Element | null {
  const runs = useAppStore((s) => s.project?.workflowRuns)
  const workflows = useAppStore((s) => s.project?.workflows)
  const repositories = useAppStore((s) => s.project?.repositories)
  const rows = rowWorkflowRuns(runs, workflows, worktreeId)
  const blocking = main ? mainCheckoutBlocked(runs, workflows, repositories, main) : null
  const showWorkflow = useAppStore((s) => s.showWorkflow)
  if (rows.length === 0 && !blocking) return null
  const firstBlocked = blocking ? runs?.find((r) => r.id === blocking.runIds[0]) : undefined
  return (
    <section className="wt-workflow-strip" aria-label="Workflows running on this worktree">
      {blocking && (
        <div className="wt-workflow-run wt-workflow-blocking" role="status">
          <div className="wt-workflow-run-line">
            <span className="workflow-warning wt-workflow-blocking-text">{blocking.text}</span>
            <span className="wt-workflow-run-spacer" />
            {firstBlocked && (
              <button type="button" className="detail-notice-link wt-workflow-open" onClick={() => showWorkflow(firstBlocked.workflowId, firstBlocked.id)}>
                Open run
              </button>
            )}
          </div>
        </div>
      )}
      {rows.map((r) => (
        <WorkflowRunRow key={r.runId} row={r} offline={offline} />
      ))}
    </section>
  )
}

/**
 * The full run (the summary has no wait): fetched again whenever its summary moves, and on `refetch`
 * (after an answer, so a failed fetch can't leave the buttons on "Sending…"). A failed fetch keeps the
 * last run; the row still shows from its summary.
 */
function useStripRun(runId: string, offline: boolean): { run: WorkflowRun | null; refetch(): void } {
  const followKey = useAppStore((s) => runFollowKey(runId, s.project?.workflowRuns))
  const [run, setRun] = useState<WorkflowRun | null>(null)
  const [again, setAgain] = useState(0)
  useEffect(() => {
    if (offline) return
    let current = true
    getBackend()
      .workflows.runs.get(runId)
      .then(
        (r) => {
          if (current) setRun(r)
        },
        () => {
          // Ended or gone between the summary and the fetch: the summary drops the row
        }
      )
    return () => {
      current = false
    }
  }, [runId, followKey, again, offline])
  const refetch = useCallback(() => setAgain((n) => n + 1), [])
  return { run: run !== null && run.id === runId ? run : null, refetch }
}

function WorkflowRunRow({ row, offline }: { row: CardWorkflowRun; offline: boolean }): React.JSX.Element {
  const { run, refetch } = useStripRun(row.runId, offline)
  const showWorkflow = useAppStore((s) => s.showWorkflow)
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const wait = run ? requestWait(run) : null
  const step = run ? runStepText(run) : null
  // A Promote waiting for the main checkout: what blocks it there (uncommitted changes, another branch)
  const blocked = useAppStore((s) => runBlockedText(row.runId, s.project?.workflowRuns))
  const cancel = async (): Promise<void> => {
    setCancelling(true)
    setCancelError(null)
    try {
      await getBackend().workflows.runs.cancel(row.runId)
    } catch (err) {
      setCancelError(getBackend().errors.inline(err))
    } finally {
      setCancelling(false)
    }
  }
  return (
    <div className={`wt-workflow-run${wait ? ' waiting' : ''}`} data-run={row.runId}>
      <div className="wt-workflow-run-line">
        <WorkflowMark status={row.status} label={row.word} decorative />
        <strong className="wt-workflow-run-name">{row.name}</strong>
        <span className="wt-workflow-run-word">{row.word}</span>
        {step && <span className="muted wt-workflow-run-step">· {step}</span>}
        <span className="wt-workflow-run-spacer" />
        <button type="button" className="detail-notice-link wt-workflow-open" onClick={() => showWorkflow(row.workflowId, row.runId)}>
          Open run
        </button>
        <button type="button" className="detail-notice-link wt-workflow-cancel" disabled={offline || cancelling} onClick={() => void cancel()}>
          {cancelling ? 'Cancelling…' : 'Cancel run'}
        </button>
      </div>
      {blocked && (
        <div className="workflow-warning wt-workflow-run-blocked" role="status">
          {blocked}
        </div>
      )}
      {wait && run && <RequestAnswer key={`${run.id}:${wait.step}`} runId={run.id} wait={wait} offline={offline} onAnswered={refetch} />}
      {cancelError && (
        <div className="error-text" role="alert">
          {cancelError}
        </div>
      )}
    </div>
  )
}
