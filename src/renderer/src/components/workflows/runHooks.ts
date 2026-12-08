// src/renderer/src/components/workflows/runHooks.ts
// What the run list and the run detail share: times as the page writes them, a ticking clock, the
// branch a run's worktree is on, and the two fetches (the list, one run followed live).
import { useEffect, useState } from 'react'
import type { WorkflowRunSummary } from '../../../../shared/model/workflows'
import { formatWall } from '../../../../shared/cron.ts'
import { getBackend } from '../../backend'
import { mergedWorktrees, useAppStore } from '../../store'
import { subjectLabel, subjectWorktree } from '../../workflowRuns'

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
