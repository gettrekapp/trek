// The Workflows page's Runs tab, pure: run words, durations, a run's step records as the run view
// shows them, and when the window refetches. There is no workflows topic: an active run's summary in
// Project.workflowRuns moves (updatedAt) with every change to the run and drops out when it ends.
import type { RunStatus, RunSubject, StepStatus, WorkflowRun, WorkflowRunSummary } from '../../shared/model/workflows.ts'
import { NODE_DEFS, isNodeKind } from '../../shared/workflows/registry.ts'
import type { GitWorktreeInfo } from '../../shared/types'

export const RUN_STATUS_WORDS: Record<RunStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  waiting: 'Waiting',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled'
}

export const STEP_STATUS_WORDS: Record<StepStatus, string> = {
  running: 'Running',
  waiting: 'Waiting',
  succeeded: 'Succeeded',
  failed: 'Failed',
  interrupted: 'Interrupted',
  cancelled: 'Cancelled'
}

/** Who started a run, in the History page's words (historyText.ts actorLabel) */
export const STARTED_BY_WORDS: Record<WorkflowRunSummary['by'], string> = { user: 'You', mcp: 'MCP', trek: 'Trek' }

/** Who started it: a summary's `by`, or a full run's `trigger.by` */
export function byLabel(r: Pick<WorkflowRunSummary, 'by'> | Pick<WorkflowRun, 'trigger'>): string {
  return STARTED_BY_WORDS['by' in r ? r.by : r.trigger.by]
}

/** How long it ran (to `now` while it goes on) */
export function runDuration(r: { startedAt: number; endedAt?: number }, now: number): string {
  const s = Math.max(0, Math.floor(((r.endedAt ?? now) - r.startedAt) / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}

/** Changes whenever the open run does: its summary's state and updatedAt while it is active, then 'ended' once the summary is gone. The run view refetches on every change. */
export function runFollowKey(runId: string, active: readonly WorkflowRunSummary[] | undefined): string {
  const s = (active ?? []).find((r) => r.id === runId)
  return s ? `${s.status}:${s.updatedAt}` : 'ended'
}

/** Changes when a run of the workflow starts, changes state or ends (not on every step): the Runs list refetches on it */
export function runsListKey(workflowId: string, lastRun: WorkflowRunSummary | undefined, active: readonly WorkflowRunSummary[] | undefined): string {
  const mine = (active ?? [])
    .filter((r) => r.workflowId === workflowId)
    .map((r) => `${r.id}:${r.status}`)
    .sort()
  return JSON.stringify([lastRun ? `${lastRun.id}:${lastRun.status}` : null, mine])
}

/** The window's row of the run's subject; `idOf` gives a row's server worktree id (backend.plugins.worktreeId) */
export function subjectWorktree(subject: RunSubject | null, worktrees: readonly GitWorktreeInfo[], idOf: (path: string) => string | undefined): GitWorktreeInfo | undefined {
  return subject ? worktrees.find((w) => idOf(w.path) === subject.worktreeId) : undefined
}

export function subjectLabel(subject: RunSubject | null, worktree: GitWorktreeInfo | undefined): string {
  if (!subject) return 'No worktree'
  return worktree ? (worktree.branch ?? worktree.path) : 'A worktree no longer here'
}

export interface StepField {
  name: string
  text: string
  /** Shown folded, in monospace: command output, or anything long or on several lines */
  long: boolean
}

export interface StepRow {
  nodeId: string
  label: string
  status: StepStatus
  startedAt: number
  endedAt?: number
  port?: string
  error?: string
  sessionId?: string
  inputs: StepField[]
  outputs: StepField[]
}

export function valueText(v: unknown): string {
  if (v === null || v === undefined) return 'empty'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v, null, 2)
}

const OUTPUT_STREAMS = new Set(['stdout', 'stderr'])

function fields(values: Record<string, unknown> | undefined): StepField[] {
  return Object.entries(values ?? {}).map(([name, v]) => {
    const text = valueText(v)
    return { name, text, long: OUTPUT_STREAMS.has(name) || text.includes('\n') || text.length > 160 }
  })
}

/** The run's steps in the order they ran, labelled from the node registry */
export function stepRows(run: Pick<WorkflowRun, 'steps'>): StepRow[] {
  return run.steps.map((s) => ({
    nodeId: s.nodeId,
    label: isNodeKind(s.kind) ? NODE_DEFS[s.kind].label : String(s.kind),
    status: s.status,
    startedAt: s.startedAt,
    ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
    ...(s.port ? { port: s.port } : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(s.sessionId ? { sessionId: s.sessionId } : {}),
    inputs: fields(s.inputs),
    outputs: fields(s.outputs)
  }))
}
