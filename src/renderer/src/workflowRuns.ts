// The Workflows page's Runs mode, pure: run words, durations, a run's step records as the run view
// shows them, and when the window refetches. There is no workflows topic: an active run's summary in
// Project.workflowRuns moves (updatedAt) with every change to the run and drops out when it ends.
import type { DecisionRecord, RequestOption, RunSubject, StepRecord, StepStatus, WorkflowRun, WorkflowRunSummary } from '../../shared/model/workflows.ts'
import { requestOptions } from '../../shared/workflows/registry.ts'
import { mentionsJevFailure } from '../../shared/workflows/decide.ts'
import { agentSessionsOf, manualText, shownStepStatus } from '../../shared/workflows/runs.ts'
import { stepLabels } from '../../shared/workflows/handling.ts'
import { stepServerText } from '../../shared/workflows/workerSteps.ts'
import { FINDING_STEPS, findingGroups, findingsAt, findingsCountText, fixedLabel, type FindingGroup } from '../../shared/workflows/findings.ts'
import type { GitWorktreeInfo } from '../../shared/types'
import { errorCode } from './v2/errors.ts'

/** Run handling: the shared words, keys and step actions (src/shared/workflows/handling.ts, which the phone uses too) */
export {
  RUN_STATE_WORDS,
  RUN_STATUS_WORDS,
  SEND_HOLD_MS,
  STEP_ASK_WORDS,
  completePorts,
  holdLeft,
  runFollowKey,
  runStepLabel,
  runStepText,
  runsListKey,
  sendHold,
  stepActions,
  stepAskOffered,
  stepAskText,
  stepRecordOpen
} from '../../shared/workflows/handling.ts'
export type { SendHold, StepActions, StepAsk } from '../../shared/workflows/handling.ts'

export const STEP_STATUS_WORDS: Record<StepStatus, string> = {
  running: 'Running',
  waiting: 'Waiting',
  succeeded: 'Succeeded',
  failed: 'Failed',
  interrupted: 'Interrupted',
  cancelled: 'Cancelled'
}

/** Who started a run, in the History page's words (historyText.ts actorLabel) */
export const STARTED_BY_WORDS: Record<WorkflowRunSummary['by'], string> = { user: 'You', mcp: 'MCP', trek: 'Trek', schedule: 'Schedule', pr: 'PR event', task: 'Task', ticket: 'Ticket', automation: 'Automation', workflow: 'Workflow' }

/** Who started it: a summary's `by`, or a full run's `trigger.by` (a newer server's unknown `by` as it is) */
export function byLabel(r: Pick<WorkflowRunSummary, 'by'> | Pick<WorkflowRun, 'trigger'>): string {
  const by = 'by' in r ? r.by : r.trigger.by
  return STARTED_BY_WORDS[by] ?? String(by)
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

/** The window's row of the run's subject, by its worktree id */
export function subjectWorktree(subject: RunSubject | null, worktrees: readonly GitWorktreeInfo[]): GitWorktreeInfo | undefined {
  return subject ? worktrees.find((w) => w.worktreeId === subject.worktreeId) : undefined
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
  /** Its node kind, as recorded */
  kind: string
  status: StepStatus
  /** 2c-1: "on mac-mini", "mac-mini offline", or '' on home */
  server: string
  startedAt: number
  endedAt?: number
  port?: string
  error?: string
  sessionId?: string
  /** W7a: a Start agents step's agents and their sessions (Show <key>) */
  agents?: { key: string; sessionId: string }[]
  /** W7b: a Start agent or Start agents step's findings (its record's pass), by severity; absent when none */
  findings?: FindingGroup[]
  /** W7b: "1 critical, 1 important"; absent when none */
  findingsText?: string
  /** W7b: Work through findings' "fixing 3 of 7", "fixed 7 of 7", "no findings" */
  fixed?: string
  /** A Decide step's record */
  decision?: DecisionRecord
  /** A Decide step's answer as recorded (null: an invalid agent reply sent to low_confidence); absent without one */
  answer?: string | null
  /** A Request decision step's `answeredBy` as recorded ('' when it timed out); absent without one */
  answeredBy?: string
  /** W4a: an agent answered it over MCP; its session's title when the call named one */
  answeredByAgent?: { sessionTitle?: string }
  /** W5: when it read its ticket and PR just before it ran (ms), as recorded */
  reads?: StepRecord['reads']
  /** Run handling: kept in the run's history but no longer counts (retried, or from a Run from here point on): greyed and tagged */
  setAside?: true
  /** Run handling: "Marked complete by you", "Retried by an agent"…; absent when nobody acted on it by hand */
  manual?: string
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
export function stepRows(run: Pick<WorkflowRun, 'steps'> & Partial<Pick<WorkflowRun, 'findings' | 'wait'>>): StepRow[] {
  // W8: a step that runs more than once in the run (a loop) is labelled with its pass. Run handling: passes count live
  // records only, as the server's steps.<id>.passes do; a set-aside record has no pass of its own
  const labels = stepLabels(run.steps)
  return run.steps.map((s, i) => {
    const live = s.setAside !== true
    const found = FINDING_STEPS.includes(s.kind) ? findingsAt(run, i) : undefined
    const fixed = fixedLabel(s)
    return {
      nodeId: s.nodeId,
      label: labels[i],
      kind: String(s.kind),
      // Waiting only on a decision or the main checkout; the run's wait belongs to its last step
      status: shownStepStatus(s, i === run.steps.length - 1 ? run.wait : undefined),
      server: stepServerText(s),
      startedAt: s.startedAt,
      ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
      ...(s.port ? { port: s.port } : {}),
      ...(s.error ? { error: s.error } : {}),
      ...(s.sessionId ? { sessionId: s.sessionId } : {}),
      ...(s.kind === 'action.startAgents' ? { agents: agentSessionsOf(s.outputs).map(({ key, sessionId }) => ({ key, sessionId })) } : {}),
      ...(found && found.total > 0 ? { findings: findingGroups(found), findingsText: findingsCountText(found) } : {}),
      ...(fixed ? { fixed } : {}),
      ...(s.decision ? { decision: s.decision } : {}),
      ...(s.decision && s.outputs && (typeof s.outputs.answer === 'string' || s.outputs.answer === null) ? { answer: s.outputs.answer } : {}),
      ...(s.kind === 'decide.request' && typeof s.outputs?.answeredBy === 'string' ? { answeredBy: s.outputs.answeredBy } : {}),
      ...(s.kind === 'decide.request' && s.answeredBy?.kind === 'mcp'
        ? { answeredByAgent: s.answeredBy.sessionTitle !== undefined ? { sessionTitle: s.answeredBy.sessionTitle } : {} }
        : {}),
      ...(s.reads ? { reads: s.reads } : {}),
      ...(live ? {} : { setAside: true as const }),
      ...(s.manual ? { manual: manualText(s.manual) } : {}),
      inputs: fields(s.inputs),
      outputs: fields(s.outputs)
    }
  })
}

export interface DecisionBar {
  key: string
  /** 0–1 */
  probability: number
  /** `82%`: the bar's value as text, so it never rests on the bar alone */
  percent: string
  /** It is the answer */
  chosen: boolean
  /** The step left by its port */
  taken: boolean
  /** After the percent: ` · taken`, ` · answer` (the answer, but it left by low_confidence), or '' */
  note: string
}

/** Jev's probabilities as bars, most likely first; none from an agent. `port` is the way the step left. */
export function decisionBars(probabilities: Record<string, number> | undefined, answer: unknown, port: string | undefined): DecisionBar[] {
  return Object.entries(probabilities ?? {})
    .filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]))
    .map(([key, p]): [string, number] => [key, Math.min(1, Math.max(0, p))])
    .sort((a, b) => b[1] - a[1])
    .map(([key, probability]) => {
      const chosen = key === answer
      const taken = key === port
      return { key, probability, percent: `${Math.round(probability * 100)}%`, chosen, taken, note: taken ? ' · taken' : chosen ? ' · answer' : '' }
    })
}

/**
 * Who answered; `label` gives an agent's name (the window's catalog). With the step's `error`, or an
 * `answer` of null (an invalid reply sent to low_confidence), it was asked but didn't answer. Why Jev
 * failed is said once: not here when the error already says it.
 */
export function decisionProviderLine(d: DecisionRecord, label: (agentId: string | undefined) => string, error?: string, answer?: string | null): string {
  const failed = (error !== undefined && error !== '') || answer === null
  const who = d.provider === 'jev' ? 'Jev' : label(d.agent)
  const line = failed ? `Asked ${who}` : `Answered by ${who}`
  if (d.provider === 'jev' || !d.fellBack) return line
  return error !== undefined && mentionsJevFailure(error) ? `${line} (fell back from Jev)` : `${line} (fell back from Jev: ${d.fellBack.error})`
}

export function decisionUsageText(d: DecisionRecord): string | null {
  return d.usage ? `${d.usage.inputTokens} tokens in, ${d.usage.outputTokens} out` : null
}

/** What a low confidence did; null when it was over the threshold */
export function decisionConfidenceLine(d: DecisionRecord, port: string | undefined): string | null {
  if (!d.lowConfidence) return null
  return port === 'low_confidence' ? 'Under the confidence threshold: it took low_confidence' : 'Under the confidence threshold: with low_confidence unconnected, it took the top answer'
}

/** A waiting Request decision (W2b): the step it waits at (node and index in the run's steps), its question, answers and time limit */
export interface RequestWait {
  nodeId: string
  /** The waiting step's index in `run.steps`: an answer names it, so a late click can't answer a later visit of the node */
  step: number
  question: string
  options: RequestOption[]
  timeoutAt?: number
}

/** The decision a run waits on (a Request decision step, W2b); null for any other wait or state */
export function requestWait(run: Pick<WorkflowRun, 'status' | 'wait' | 'steps'>): RequestWait | null {
  if (run.status !== 'waiting' || run.wait?.kind !== 'decision') return null
  let step = run.steps.length - 1
  while (step >= 0 && run.steps[step].status !== 'waiting') step--
  if (step < 0) return null
  const { question, options, timeoutAt } = run.wait
  return { nodeId: run.steps[step].nodeId, step, question, options, ...(timeoutAt !== undefined ? { timeoutAt } : {}) }
}

/** Who answered a Request decision: the shared words (src/shared/workflows/runs.ts), which the phone's step sheet uses too */
export { answeredByText } from '../../shared/workflows/runs.ts'

/** Who cancelled a run, when an agent did over MCP (W4a); null for a run a window cancelled, or one not cancelled */
export function cancelledByText(run: Pick<WorkflowRun, 'status' | 'cancelledBy'>): string | null {
  if (run.status !== 'cancelled' || !run.cancelledBy) return null
  return run.cancelledBy.sessionTitle ? `Cancelled by ${run.cancelledBy.sessionTitle} (agent)` : 'Cancelled by an agent'
}

/**
 * An answer's refusal as the panel says it: `inline` is the window's line for it (null: say nothing,
 * as when the connection dropped). Another window or the phone answering first reads as such.
 */
export function answerErrorText(err: unknown, inline: string | null): string | null {
  if (inline === null) return null
  return errorCode(err) === 'CONFLICT' && inline === 'already answered' ? 'Someone already answered this' : inline
}

/** The label of the answer a Request decision step's record picked, from the run's snapshot of the node (the record keeps only the key); null when it timed out or the option isn't there */
export function requestAnswerLabel(run: Pick<WorkflowRun, 'snapshot'>, row: Pick<StepRow, 'nodeId' | 'kind' | 'outputs' | 'answeredBy'>): string | null {
  if (row.kind !== 'decide.request' || !row.answeredBy) return null
  const key = row.outputs.find((f) => f.name === 'answer')?.text
  const node = run.snapshot.nodes.find((n) => n.id === row.nodeId)
  if (key === undefined || !node) return null
  // Trimmed, as the step trims the labels it waits with
  return requestOptions(node.config).find((o) => o.key === key)?.label.trim() || null
}

/** The run Runs mode shows: the one chosen (a row clicked, a notification, the Run dialog), else the one held by default (runPin), else the newest; null with no runs or while the list loads */
export function runToShow(chosen: string | null, runs: readonly { id: string }[] | null, pin: string | null = null): string | null {
  return chosen ?? pin ?? runs?.[0]?.id ?? null
}

/**
 * The run Runs mode shows by default, held: with no run chosen, the newest run of the first list that has
 * one, and that same run from then on (a run that starts later joins the list without taking the view). A
 * chosen run drops it, so a choice dropped later gives the newest run again.
 */
export function runPin(pin: string | null, chosen: string | null, runs: readonly { id: string }[] | null): string | null {
  if (chosen !== null) return null
  return pin ?? runs?.[0]?.id ?? null
}

/** On a run of another version than the workflow has now; null when they match */
export function runVersionLabel(runVersion: number, currentVersion: number): string | null {
  return runVersion === currentVersion ? null : `version ${runVersion}, current is ${currentVersion}`
}

/** Run workflow: the run a step started, to open it (its workflow's Runs tab); null for other steps or before it started one */
export function childRunOf(s: Pick<StepRecord, 'kind' | 'inputs' | 'outputs'>): { workflowId: string; runId: string; label: string } | null {
  if (s.kind !== 'action.runWorkflow') return null
  const workflowId = s.inputs?.workflowId
  const runId = s.outputs?.runId
  if (typeof workflowId !== 'string' || typeof runId !== 'string') return null
  const name = typeof s.inputs?.workflowName === 'string' ? s.inputs.workflowName : 'workflow'
  return { workflowId, runId, label: `Open the ${name} run` }
}

/** The run whose Run workflow step started this one, to open it; null when none did */
export function parentRunOf(run: Partial<Pick<WorkflowRun, 'startedByRun'>>): { workflowId: string; runId: string; label: string } | null {
  const p = run.startedByRun
  return p ? { workflowId: p.workflowId, runId: p.runId, label: `Open the ${p.workflowName} run that started it` } : null
}
