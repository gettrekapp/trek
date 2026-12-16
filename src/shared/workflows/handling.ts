// Run handling (H2 desktop + web, H3 phone + tablet): what a client offers on a workflow run and its step records, and
// what it says about them, in one copy. Pure, and dependency-free beyond the model, the node registry and runs.ts, so
// the phone imports it (scripts/sharedForMobile.test.mjs). The desktop re-exports it from src/renderer/src/workflowRuns.ts.
import type { RunStatus, StepRecord, WorkflowRun, WorkflowRunSummary } from '../model/workflows.ts'
import { NODE_DEFS, isNodeKind, portsOf, requestOptions } from './registry.ts'
import { pausedHeld, type RunState } from './runs.ts'

export const RUN_STATUS_WORDS: Record<RunStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  waiting: 'Waiting',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled'
}

/** A run's state (shownRunState, summaryRunState) in words: the status words, and Paused */
export const RUN_STATE_WORDS: Record<RunState, string> = { ...RUN_STATUS_WORDS, paused: 'Paused' }

/** Changes whenever the open run does: its summary's state and updatedAt while it is active, then 'ended' once the summary is gone. A run view refetches on every change. */
export function runFollowKey(runId: string, active: readonly WorkflowRunSummary[] | undefined): string {
  const s = (active ?? []).find((r) => r.id === runId)
  return s ? `${s.status}:${s.updatedAt}` : 'ended'
}

/** Changes when a run of the workflow starts, changes state (or is paused or resumed) or ends (not on every step): a runs list refetches on it */
export function runsListKey(workflowId: string, lastRun: WorkflowRunSummary | undefined, active: readonly WorkflowRunSummary[] | undefined): string {
  const mine = (active ?? [])
    .filter((r) => r.workflowId === workflowId)
    // A pause or resume changes the row's word (Paused) too
    .map((r) => `${r.id}:${r.status}${r.paused ? ':paused' : ''}`)
    .sort()
  return JSON.stringify([lastRun ? `${lastRun.id}:${lastRun.status}` : null, mine])
}

/** A node kind's label from the registry; a kind this client doesn't know as it is */
export function nodeKindLabel(kind: string): string {
  return isNodeKind(kind) ? NODE_DEFS[kind].label : String(kind)
}

/**
 * W8 + run handling: each record's pass in a loop, by index. A record's pass is its 1-based count among its node's live
 * records, when the node has more than one live record; otherwise null. Set-aside records are not counted (as the server's
 * steps.<id>.passes) and have no pass
 */
export function stepPasses(steps: readonly Pick<StepRecord, 'nodeId' | 'setAside'>[]): (number | null)[] {
  const visits = new Map<string, number>()
  for (const s of steps) if (s.setAside !== true) visits.set(s.nodeId, (visits.get(s.nodeId) ?? 0) + 1)
  const seen = new Map<string, number>()
  return steps.map((s) => {
    if (s.setAside === true) return null
    const pass = (seen.get(s.nodeId) ?? 0) + 1
    seen.set(s.nodeId, pass)
    return (visits.get(s.nodeId) ?? 0) > 1 ? pass : null
  })
}

/** Each record's label: its node kind's, with " · pass N" in a loop (stepPasses) */
export function stepLabels(steps: readonly Pick<StepRecord, 'nodeId' | 'kind' | 'setAside'>[]): string[] {
  const passes = stepPasses(steps)
  return steps.map((s, i) => {
    const base = nodeKindLabel(s.kind)
    const pass = passes[i]
    return pass === null ? base : `${base} · pass ${pass}`
  })
}

/** The label of the node a run goes to next (startAt), by its snapshot, with the pass that record will be; the id when the snapshot lacks it */
function startAtLabel(run: Pick<WorkflowRun, 'steps'> & Partial<Pick<WorkflowRun, 'snapshot'>>, id: string): string {
  const node = run.snapshot?.nodes.find((n) => n.id === id)
  if (!node) return id
  const base = nodeKindLabel(node.kind)
  const passes = run.steps.filter((s) => s.nodeId === id && s.setAside !== true).length
  return passes > 0 ? `${base} · pass ${passes + 1}` : base
}

/**
 * The step a run is on: its last record's label (with the pass in a loop); null before any step. Run handling: the last
 * record may be set aside while the run has `startAt` (a Retry step or Run from here whose new record isn't made yet).
 * Then it is the step the run goes to next, by the run's snapshot (the node id when the snapshot lacks it)
 */
export function runStepLabel(run: Pick<WorkflowRun, 'steps'> & Partial<Pick<WorkflowRun, 'startAt' | 'snapshot'>>): string | null {
  const last = run.steps.at(-1)
  if (!last) return null
  if (last.setAside === true && run.startAt) return startAtLabel(run, run.startAt.nodeId)
  return stepLabels(run.steps).at(-1) ?? null
}

/**
 * A step's record starts unfolded when its card is picked, when it is the run's last, or when it did anything but succeed.
 * A set-aside record (run handling) starts folded unless its card is picked
 */
export function stepRecordOpen(status: string, picked: boolean, last: boolean, setAside = false): boolean {
  return picked || (!setAside && (last || status !== 'succeeded'))
}

/** What a record's action menu offers */
export interface StepActions {
  /** Mark complete, Retry step, Fail step: the record is the step an active run is on (not held paused: then there is none) */
  current: boolean
  /** Run from here: a record of a failed or cancelled run that isn't set aside */
  runFrom: boolean
}

/** The actions record `index` of the run offers (the server checks again: a step mid-promote is refused there) */
export function stepActions(run: Pick<WorkflowRun, 'status' | 'steps'> & Partial<Pick<WorkflowRun, 'wait'>>, index: number): StepActions {
  const s = run.steps[index]
  if (!s) return { current: false, runFrom: false }
  const active = run.status === 'running' || run.status === 'waiting'
  const live = s.setAside !== true
  return {
    current: active && live && index === run.steps.length - 1 && (s.status === 'running' || s.status === 'waiting') && !pausedHeld(run),
    runFrom: (run.status === 'failed' || run.status === 'cancelled') && live
  }
}

/**
 * The ways Mark complete may go on from record `index`, by the run's snapshot of its node. These are its ports but `error`
 * (as the server takes them), each with a label: a Request decision's answer label, trimmed; its timeout reads
 * "Timed out"; any other port reads as itself. Empty for a node with no ports (End) or one the snapshot lacks
 */
export function completePorts(run: Pick<WorkflowRun, 'snapshot' | 'steps'>, index: number): { port: string; label: string }[] {
  const s = run.steps[index]
  const node = s ? run.snapshot.nodes.find((n) => n.id === s.nodeId) : undefined
  if (!node || !isNodeKind(node.kind)) return []
  const request = node.kind === 'decide.request'
  const options = request ? requestOptions(node.config) : []
  return portsOf(node)
    .filter((p) => p !== 'error')
    .map((port) => {
      const answer = options.find((o) => o.key === port)
      // A Request decision's timeout port (no answer of that key) reads as what happened
      const label = answer ? answer.label.trim() || port : request && port === 'timeout' ? 'Timed out' : port
      return { port, label }
    })
}

/** An action on a step that asks first (Mark complete with more than one way out asks which) */
export type StepAsk = 'complete' | 'retry' | 'fail' | 'runFrom'

/** What that action asks, about the step labelled `label`; Run from here names the workflow's saved `version` */
export function stepAskText(what: StepAsk, label: string, version: number): string {
  if (what === 'complete') return `Mark ${label} complete and go on by:`
  if (what === 'retry') return `Retry ${label}? What it is doing stops, and it runs again from the beginning.`
  if (what === 'fail') return `Fail ${label}? What it is doing stops, and its On error applies.`
  return `Runs again from ${label} on the saved workflow (version ${version}). Steps from here on are set aside.`
}

/** Each action on a step by name: its confirm button, its question's group label */
export const STEP_ASK_WORDS: Record<StepAsk, string> = { complete: 'Mark complete', retry: 'Retry step', fail: 'Fail step', runFrom: 'Run from here' }

/** Whether the record still offers the action a question asks: once the run moves on, the question goes */
export function stepAskOffered(actions: StepActions, what: StepAsk): boolean {
  return what === 'runFrom' ? actions.runFrom : actions.current
}

/** How long a sent hand action holds its controls at most after the server's answer, when the client's copy of the run never catches up (its refetch failed) */
export const SEND_HOLD_MS = 10_000

/** A sent hand action's hold: until the shown run is as new as the server's answer (`until`, its updatedAt), and never past `deadline` */
export interface SendHold {
  until: number
  deadline: number
}

/** The hold after a send the server answered with `answer` (the run as it is now), at `now`: when the answer arrived, so the deadline runs from the answer, not the click */
export function sendHold(answer: Pick<WorkflowRun, 'updatedAt'>, now: number): SendHold {
  return { until: answer.updatedAt, deadline: now + SEND_HOLD_MS }
}

/** How long until the hold lets go by its deadline (0 when past): the timer that ends it. A fixed deadline, so refetches never extend it */
export function holdLeft(hold: SendHold, now: number): number {
  return Math.max(0, hold.deadline - now)
}

/**
 * The step a run's one-line summary names (the worktree strip): runStepLabel's. While the run is held paused there is no
 * current step. It then reads "next: <step>" when the run knows its next one (startAt: a Retry step or Run from here
 * whose record isn't made yet), else nothing
 */
export function runStepText(run: Pick<WorkflowRun, 'status' | 'steps'> & Partial<Pick<WorkflowRun, 'wait' | 'startAt' | 'snapshot'>>): string | null {
  if (!pausedHeld(run)) return runStepLabel(run)
  return run.startAt ? `next: ${startAtLabel(run, run.startAt.nodeId)}` : null
}
