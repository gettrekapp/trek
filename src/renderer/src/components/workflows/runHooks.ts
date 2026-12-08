// src/renderer/src/components/workflows/runHooks.ts
// What the run list and the run detail share: times as the page writes them, a ticking clock, the
// branch a run's worktree is on, and the two fetches (the list, one run followed live).
import { useCallback, useEffect, useState } from 'react'
import type { Workflow, WorkflowRun, WorkflowRunSummary } from '../../../../shared/model/workflows'
import { formatWall } from '../../../../shared/cron.ts'
import { getBackend } from '../../backend'
import { mergedWorktrees, useAppStore } from '../../store'
import { runFollowKey, runsListKey, subjectLabel, subjectWorktree } from '../../workflowRuns'

/** Runs the list asks for: the server keeps the last 50 ended ones */
const RUNS_SHOWN = 50
const localTz = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
export const when = (ms: number): string => formatWall(ms, localTz(), true)
export const at = (ms: number): string => formatWall(ms, localTz())
/** Mounted offline with nothing fetched yet: no endless Loading… */
export const OFFLINE_LINE = 'Not connected. Runs show once the server is back.'

/** Now, ticking each second while `live` (a duration still counting) */
export function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [live])
  return now
}

/** The branch a run's subject worktree is on, by the window's rows */
export function useSubjectLabel(): (subject: WorkflowRunSummary['subject']) => string {
  const project = useAppStore((s) => s.project)
  const hostWorktrees = useAppStore((s) => s.hostWorktrees)
  const worktrees = project ? mergedWorktrees(project, hostWorktrees) : []
  const idOf = (path: string): string | undefined => getBackend().plugins.worktreeId(path)
  return (subject) => subjectLabel(subject, subjectWorktree(subject, worktrees, idOf))
}

/** The workflow's runs, newest first: fetched while the page shows, and again when one of its runs starts, changes state or ends */
export function useRunList(workflow: Pick<Workflow, 'id' | 'lastRun'>, visible: boolean, offline: boolean): { runs: WorkflowRunSummary[] | null; error: string | null } {
  const active = useAppStore((s) => s.project?.workflowRuns)
  const [runs, setRuns] = useState<WorkflowRunSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const listKey = runsListKey(workflow.id, workflow.lastRun, active)
  useEffect(() => {
    if (!visible || offline) return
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
  }, [workflow.id, listKey, visible, offline])
  return { runs, error }
}

/**
 * One run, refetched whenever its summary moves and once when it ends. `run` is null until the run asked
 * for has arrived (never the one shown before it). A run of another workflow (left chosen from before)
 * is not shown: the choice is dropped. `refetch` asks once more (after an answer is sent, so a refetch
 * that failed then can't leave the answer box on "Sending…").
 */
export function useRun(runId: string | null, workflowId: string, visible: boolean, offline: boolean): { run: WorkflowRun | null; error: string | null; refetch(): void } {
  const followKey = useAppStore((s) => (runId === null ? '' : runFollowKey(runId, s.project?.workflowRuns)))
  const [got, setGot] = useState<WorkflowRun | null>(null)
  /** The fetch's refusal, with the run it was for: another run's is not shown */
  const [failed, setFailed] = useState<{ runId: string; text: string | null } | null>(null)
  const [again, setAgain] = useState(0)
  useEffect(() => {
    if (runId === null || !visible || offline) return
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
          setGot(r)
          setFailed(null)
        },
        (err: unknown) => {
          if (current) setFailed({ runId, text: getBackend().errors.inline(err) })
        }
      )
    return () => {
      current = false
    }
  }, [runId, workflowId, followKey, again, visible, offline])
  const refetch = useCallback(() => setAgain((n) => n + 1), [])
  return { run: got !== null && got.id === runId ? got : null, error: failed !== null && failed.runId === runId ? failed.text : null, refetch }
}
