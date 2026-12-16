// A project's workflows on the phone (W4b): the project screen's row, the Workflows list's cards and
// its "Waiting on you" cards, a workflow's runs (the snapshot's active ones, then workflowRun.list
// pages), the Run sheet (its worktree choices, fields, local checks and the server's refusals) and
// the run view (its header, a paused run (run handling, H3), step rows and a step's sheet), and run handling (H3): a
// step's action sheet, what each action sends, Pause/Resume, and set-aside records. A workflow's problems and trigger come
// from the shared code the desktop and the server use (validateWorkflow, the node registry,
// triggerNeedsWorktree), a run's words and the Run form's rules from src/shared/workflows/runs.ts;
// the rest follows the desktop's Workflows page (src/renderer/src/workflows.ts and workflowRuns.ts,
// which the phone cannot import). Runs have no number: a run is told by its worktree and its age.
// Pure.
import {
  FINDING_STEPS,
  NODE_DEFS,
  RUN_STATE_WORDS,
  RUN_STATUS_WORDS,
  STEP_ASK_WORDS,
  agentsLabel,
  anyTicketLabel,
  answeredByText,
  completePorts,
  describeCron,
  findingGroups,
  findingLocation,
  findingsAt,
  findingsCountText,
  fixedLabel,
  hasErrors,
  isNodeKind,
  manualText,
  pausedText,
  readsText,
  runInputsFrom,
  shownRunState,
  shownStepStatus,
  stepActions,
  stepLabels,
  stepServerText,
  startedByText,
  summaryRunState,
  ticketScopeOf,
  ticketSearchFilter,
  ticketSearchProblem,
  triggerNeedsWorktree,
  validateWorkflow
} from '../shared.ts'
import type {
  FindingItem,
  MethodParamsV2,
  PendingWorkflowDecision,
  Project,
  RequestOption,
  RunForm,
  RunState,
  RunStatus,
  StepAsk,
  StepStatus,
  Workflow,
  WorkflowInput,
  WorkflowNode,
  WorkflowProblem,
  WorkflowRun,
  WorkflowRunSummary
} from '../shared.ts'
import { ago } from './attention.ts'
import { historyTime } from './history.ts'

/** The list with no workflows. */
export const NO_WORKFLOWS = 'No workflows yet. Build them on the desktop.'
/** A workflow's screen whose workflow is no longer in the snapshot. */
export const WORKFLOW_GONE = 'This workflow is gone.'
/** A run view whose run the server no longer has (workflowRun.get answers NOT_FOUND). */
export const RUN_GONE = 'This run is gone.'
/** Under the run view's steps. */
export const STEP_HINT = 'Tap a step for its inputs and output.'
/** A decision on a server without `workflowRequest`: the phone can't answer it there. */
export const ANSWER_ON_DESKTOP = 'Answer this on the desktop'
/** A run without a worktree, and one whose worktree left the project. */
export const NO_WORKTREE = 'No worktree'
export const WORKTREE_GONE = 'A worktree no longer here'
/** Runs asked for per "Show more", and the most workflowRun.list gives. */
export const RUNS_PAGE = 20
export const MAX_RUNS_LIMIT = 200
/** A long run's rows shown before "Show earlier steps". */
export const STEPS_SHOWN = 50
/** Characters of one input or output a step's sheet shows. */
export const MAX_FIELD_TEXT = 20_000
/** The Run sheet's error keys besides the inputs' own (which start with a letter). */
export const WORKTREE_FIELD = '#worktree'
export const TOP_FIELD = '#top'
/** A set-aside record's tag (run handling): kept in the run's history, it no longer counts */
export const SET_ASIDE = 'Set aside'
/** Its line in the step's sheet */
export const SET_ASIDE_TEXT = "Set aside: kept in the run's history, but it no longer counts (retried, or the run ran again from here or before it)"

export const ACTIVE_STATUSES: readonly RunStatus[] = ['queued', 'running', 'waiting']
export const isActiveStatus = (s: RunStatus): boolean => ACTIVE_STATUSES.includes(s)

// ── Marks and words ──────────────────────────────────────────────────────────────────────────

export const RUN_MARK: Record<RunStatus, string> = { queued: '●', running: '●', waiting: '●', succeeded: '✓', failed: '✕', cancelled: '–' }
export const RUN_WORDS: Record<RunStatus, string> = RUN_STATUS_WORDS
export const STEP_MARK: Record<StepStatus, string> = { running: '●', waiting: '●', succeeded: '✓', failed: '✕', interrupted: '–', cancelled: '–' }
export const STEP_WORDS: Record<StepStatus, string> = { running: 'Running', waiting: 'Waiting', succeeded: 'Succeeded', failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Cancelled' }
/** Run handling: a run's state (a status, or paused) as marked: two bars while paused */
export const STATE_MARK: Record<RunState, string> = { ...RUN_MARK, paused: '‖' }

/** A status a newer server may send that this phone doesn't know: a grey dash, and the status as it came */
const UNKNOWN_MARK = '–'
const lookup = (table: Record<string, string>, status: string, fallback: string): string => (Object.hasOwn(table, status) ? table[status] : fallback)
export const runMark = (s: RunStatus): string => lookup(RUN_MARK, s, UNKNOWN_MARK)
export const runWords = (s: RunStatus): string => lookup(RUN_WORDS, s, String(s))
export const stepMark = (s: StepStatus): string => lookup(STEP_MARK, s, UNKNOWN_MARK)
export const stepWords = (s: StepStatus): string => lookup(STEP_WORDS, s, String(s))
export const stateMark = (s: RunState): string => lookup(STATE_MARK, s, UNKNOWN_MARK)
export const stateWords = (s: RunState): string => lookup(RUN_STATE_WORDS, s, String(s))

/** A mark's colour: green done, red failed, amber going, waiting or paused (as the desktop's Paused bars), grey stopped */
export type Tone = 'ok' | 'bad' | 'active' | 'muted'
export function toneOf(status: RunState | StepStatus): Tone {
  if (status === 'succeeded') return 'ok'
  if (status === 'failed') return 'bad'
  if (status === 'queued' || status === 'running' || status === 'waiting' || status === 'paused') return 'active'
  return 'muted'
}

// ── Workflows ────────────────────────────────────────────────────────────────────────────────

/** The desktop's order: by name (any case), then id */
export function sortWorkflows(list: readonly Workflow[] | undefined): Workflow[] {
  return [...(list ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id))
}

export function triggerOf(w: Pick<Workflow, 'nodes'>): WorkflowNode | undefined {
  return w.nodes.find((n) => isNodeKind(n.kind) && NODE_DEFS[n.kind].group === 'trigger')
}

function scheduleText(config: Record<string, unknown>): string {
  return describeCron(typeof config.cron === 'string' ? config.cron : '')
}

/** W7c: a ticket trigger for any ticket (not only a worktree's linked one) */
const isAnyTicket = (t: WorkflowNode): boolean => t.kind === 'trigger.ticket' && ticketScopeOf(t.config) === 'any'

/**
 * What starts it: "Run by hand", "Schedule · Weekdays at 09:00", "PR event", "Task started", "Ticket status";
 * W7c: "Any ticket in In Review, Ready" (" · mine" when only the user's), as the desktop's row says
 */
export function triggerLine(w: Pick<Workflow, 'nodes'>): string {
  const t = triggerOf(w)
  if (!t) return 'No trigger'
  if (isAnyTicket(t)) return anyTicketLabel(t.config)
  switch (t.kind) {
    case 'trigger.manual':
      return 'Run by hand'
    case 'trigger.schedule':
      return `Schedule · ${scheduleText(t.config ?? {})}`
    case 'trigger.pr':
      return 'PR event'
    case 'trigger.task':
      return 'Task started'
    case 'trigger.ticket':
      return 'Ticket status'
    default:
      return NODE_DEFS[t.kind].label
  }
}

/** An event-started workflow's line where Run… would be: "Starts on a schedule (Weekdays at 09:00)"; W7c "Starts when a ticket enters In Review (mine)" */
export function startsOnText(trigger: WorkflowNode): string {
  if (isAnyTicket(trigger)) {
    const { statuses, assignedToMe } = ticketSearchFilter(trigger.config ?? {})
    return `Starts when a ticket enters ${statuses.length ? statuses.join(', ') : 'a status'}${assignedToMe ? ' (mine)' : ''}`
  }
  switch (trigger.kind) {
    case 'trigger.schedule':
      return `Starts on a schedule (${scheduleText(trigger.config ?? {})})`
    case 'trigger.pr':
      return 'Starts on a PR event'
    case 'trigger.task':
      return 'Starts on a task starting'
    case 'trigger.ticket':
      return "Starts on a ticket's status change"
    default:
      return `Starts on ${isNodeKind(trigger.kind) ? NODE_DEFS[trigger.kind].label : String(trigger.kind)}`
  }
}

const problemCache = new WeakMap<Workflow, WorkflowProblem[]>()

/** The stored workflow's problems (the server's own check), cached per snapshot object */
export function problemsOf(w: Workflow): WorkflowProblem[] {
  let found = problemCache.get(w)
  if (!found) {
    found = validateWorkflow(w)
    problemCache.set(w, found)
  }
  return found
}

/** Its first error-level problem, which keeps it from running; null without one */
export function firstProblem(w: Workflow): string | null {
  const problems = problemsOf(w)
  return hasErrors(problems) ? (problems.find((p) => p.severity === 'error')?.message ?? null) : null
}

/** Why Run… isn't offered (the muted line in its place); null for a runnable workflow: Run by hand, on, no error-level problem */
export function runBlock(w: Workflow): string | null {
  const problem = firstProblem(w)
  if (problem) return `Can't run: ${problem}`
  if (!w.enabled) return 'Off: turn it on on the desktop'
  const t = triggerOf(w)
  if (!t) return "Can't run: it has no trigger"
  return t.kind === 'trigger.manual' ? null : startsOnText(t)
}

/** The state a card names for its workflow's active runs: running, then waiting, then paused, then queued (the desktop's order); the last run's when no active list has it */
function goingState(w: Workflow, active: readonly WorkflowRunSummary[] | undefined): RunState | undefined {
  const mine = (active ?? []).filter((r) => r.workflowId === w.id)
  return (
    (['running', 'waiting', 'paused', 'queued'] as const).find((s) => mine.some((r) => summaryRunState(r) === s)) ??
    (w.lastRun && isActiveStatus(w.lastRun.status) ? summaryRunState(w.lastRun) : undefined)
  )
}

/** A card's last-run line: an active run's state first (running, then waiting, then paused, then queued; a paused run reads ‖ paused), else the last run's mark and age */
export function lastRunLine(w: Workflow, active: readonly WorkflowRunSummary[] | undefined, now: number): string {
  const going = goingState(w, active)
  if (going) return `${stateMark(going)} ${stateWords(going).toLowerCase()}`
  if (!w.lastRun) return 'Not run yet'
  return `${runMark(w.lastRun.status)} ${ago(w.lastRun.endedAt ?? w.lastRun.startedAt, now)}`
}

/** The colour of a card's last-run line: the state lastRunLine names; muted when it has never run */
export function lastRunTone(w: Workflow, active: readonly WorkflowRunSummary[] | undefined): Tone {
  const going = goingState(w, active)
  if (going) return toneOf(going)
  return w.lastRun ? toneOf(w.lastRun.status) : 'muted'
}

export interface WorkflowCard {
  id: string
  name: string
  /** triggerLine; W7c: then " · Ticket search failed: …" while it is on and its search fails */
  trigger: string
  /** Turned off */
  off: boolean
  /** "Can't run: <first problem>", for one with error-level problems */
  problem: string | null
  last: string
  lastTone: Tone
}

export function workflowCard(w: Workflow, active: readonly WorkflowRunSummary[] | undefined, now: number): WorkflowCard {
  const problem = firstProblem(w)
  // W7c: a failing ticket search follows the trigger while the workflow is on (it is why no runs come)
  const searchProblem = ticketSearchProblem(w)
  return { id: w.id, name: w.name, trigger: searchProblem ? `${triggerLine(w)} · ${searchProblem}` : triggerLine(w), off: !w.enabled, problem: problem ? `Can't run: ${problem}` : null, last: lastRunLine(w, active, now), lastTone: lastRunTone(w, active) }
}

/** The project screen's row: "Workflows · <n>" and how many decisions wait; null when the project has no workflow and nothing waits */
export function workflowsRow(workflows: readonly Workflow[] | undefined, pending: readonly PendingWorkflowDecision[] | undefined): { text: string; waiting: string | null } | null {
  const count = workflows?.length ?? 0
  const waiting = pending?.length ?? 0
  if (count === 0 && waiting === 0) return null
  return { text: count > 0 ? `Workflows · ${count}` : 'Workflows', waiting: waiting > 0 ? `${waiting} waiting on you` : null }
}

// ── Worktrees and runs ───────────────────────────────────────────────────────────────────────

type Repos = Pick<Project, 'repositories'>

/** A run's worktree in words: its branch, "No worktree", or "A worktree no longer here" (also for one marked missing) */
export function worktreeLabel(project: Repos | null, worktreeId: string | null | undefined): string {
  if (!worktreeId) return NO_WORKTREE
  for (const repo of project?.repositories ?? []) {
    const w = repo.worktrees.find((x) => x.id === worktreeId)
    if (w) return w.missing ? WORKTREE_GONE : (w.branch ?? w.name)
  }
  return WORKTREE_GONE
}

export interface WaitingCard {
  key: string
  runId: string
  workflowId: string
  workflowName: string
  nodeId: string
  step: number
  question: string
  options: RequestOption[]
  /** "<branch or No worktree> · <age>" */
  line: string
}

/** The Workflows list's "Waiting on you" cards: one per pending decision, newest first */
export function waitingCards(pending: readonly PendingWorkflowDecision[] | undefined, project: Repos | null, now: number): WaitingCard[] {
  return [...(pending ?? [])]
    .sort((a, b) => b.since - a.since || a.runId.localeCompare(b.runId))
    .map((d) => ({
      key: `${d.runId}:${d.step}`,
      runId: d.runId,
      workflowId: d.workflowId,
      workflowName: d.workflowName,
      nodeId: d.nodeId,
      step: d.step,
      question: d.question,
      options: d.options,
      line: `${worktreeLabel(project, d.worktreeId)} · ${ago(d.since, now)}`
    }))
}

/** A workflow's runs: the snapshot's active summaries and the listed ones, each once (the newer copy), newest first */
export function mergeRuns(workflowId: string, active: readonly WorkflowRunSummary[] | undefined, listed: readonly WorkflowRunSummary[]): WorkflowRunSummary[] {
  const byId = new Map<string, WorkflowRunSummary>()
  for (const r of [...listed, ...(active ?? []).filter((x) => x.workflowId === workflowId)]) {
    const held = byId.get(r.id)
    if (!held || r.updatedAt >= held.updatedAt) byId.set(r.id, r)
  }
  return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id))
}

/** "Show more" while the last page came back full and the protocol's limit is not reached */
export function hasMoreRuns(listed: number, limit: number): boolean {
  return listed >= limit && limit < MAX_RUNS_LIMIT
}

export function nextRunsLimit(limit: number): number {
  return Math.min(MAX_RUNS_LIMIT, limit + RUNS_PAGE)
}

/** The runs list's and the run view's refetch keys: the desktop's (a pause or resume refetches the list) */
export { runFollowKey, runsListKey } from '../shared.ts'

export interface RunRow {
  id: string
  /** Its worktree: branch, "No worktree" or "A worktree no longer here" */
  where: string
  mark: string
  tone: Tone
  status: string
  age: string
  /** It waits on a Request decision */
  waiting: boolean
}

export function runRow(r: WorkflowRunSummary, project: Repos | null, pending: readonly PendingWorkflowDecision[] | undefined, now: number): RunRow {
  const state = summaryRunState(r)
  return {
    id: r.id,
    where: worktreeLabel(project, r.subject?.worktreeId),
    mark: stateMark(state),
    tone: toneOf(state),
    status: stateWords(state),
    age: ago(r.startedAt, now),
    waiting: (pending ?? []).some((d) => d.runId === r.id)
  }
}

// ── The Run sheet ────────────────────────────────────────────────────────────────────────────

export interface WorktreeChoice {
  id: string
  /** Its branch; "<repository> · <branch>" when the project has several */
  label: string
}

/** The worktrees a run can go on: those with a branch checked out (the server refuses the rest), by repository, main first, then branch */
export function runWorktreeChoices(project: Repos): WorktreeChoice[] {
  const several = project.repositories.length > 1
  const out: WorktreeChoice[] = []
  for (const repo of project.repositories) {
    const ready = repo.worktrees
      .filter((w) => !!w.branch && !w.missing)
      .sort((a, b) => (a.isMain === b.isMain ? (a.branch ?? '').localeCompare(b.branch ?? '') : a.isMain ? -1 : 1))
    for (const w of ready) out.push({ id: w.id, label: several ? `${repo.name} · ${w.branch}` : (w.branch as string) })
  }
  return out
}

/** "No worktree" is a choice only when Run by hand allows runs without one (the engine's rule) */
export function allowsNoWorktree(w: Pick<Workflow, 'nodes'>): boolean {
  const t = triggerOf(w)
  return t !== undefined && !triggerNeedsWorktree(t)
}

/** The sheet's first pick: the worktree it was opened from, else '' (No worktree) where allowed, else null (nothing picked) */
export function initialWorktree(choices: readonly WorktreeChoice[], allowNone: boolean, asked: string | undefined): string | null {
  if (asked && choices.some((c) => c.id === asked)) return asked
  return allowNone ? '' : null
}

/** The pick kept while the choices change: a worktree that is no longer a choice (or No worktree where it is no longer allowed) goes back to the first pick's rule */
export function keptWorktree(picked: string | null, choices: readonly WorktreeChoice[], allowNone: boolean, asked: string | undefined): string | null {
  if (picked === null) return initialWorktree(choices, allowNone, asked)
  if (picked === '' ? allowNone : choices.some((c) => c.id === picked)) return picked
  return initialWorktree(choices, allowNone, asked)
}

export type RunFieldKind = 'text' | 'number' | 'switch' | 'choice'

export interface RunField {
  key: string
  /** Its label, " (required)" after a required one */
  title: string
  kind: RunFieldKind
  options: string[]
}

/** One field per declared input, by type */
export function runFields(defs: readonly WorkflowInput[]): RunField[] {
  return defs.map((d) => ({
    key: d.key,
    title: d.required && d.type !== 'boolean' ? `${d.label} (required)` : d.label,
    kind: d.type === 'string' ? 'text' : d.type === 'number' ? 'number' : d.type === 'boolean' ? 'switch' : 'choice',
    options: d.type === 'enum' ? [...(d.options ?? [])] : []
  }))
}

/** What `workflow.run` is sent, or the errors to show (by input key, WORKTREE_FIELD) before anything is sent */
export function runRequest(
  form: RunForm,
  defs: readonly WorkflowInput[],
  worktree: string | null,
  allowNone: boolean
): { ok: true; worktreeId: string | null; inputs: Record<string, unknown> } | { ok: false; errors: Record<string, string> } {
  const { inputs, errors } = runInputsFrom(form, defs)
  if (worktree === null || (worktree === '' && !allowNone)) errors[WORKTREE_FIELD] = 'Choose a worktree'
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return { ok: true, worktreeId: worktree === '' ? null : worktree, inputs }
}

/** The run is refused because the workflow skips a run while another is going there (concurrency `skip`). */
export const RUN_BUSY = 'It is already running there, and it skips a new run while one is going'

/** Where the sheet shows `workflow.run`'s refusal: under the input it names, under the worktree, else at the top */
export function runRefusal(err: unknown, defs: readonly WorkflowInput[]): { field: string; text: string } {
  const code = !!err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  const text = err instanceof Error ? err.message : String(err)
  if (code === 'CONFLICT') return { field: TOP_FIELD, text: RUN_BUSY }
  const input = /^input "?([A-Za-z][A-Za-z0-9_]*)"? /.exec(text)
  if (input && defs.some((d) => d.key === input[1])) return { field: input[1], text }
  if (text === 'choose a worktree' || text === 'the worktree has no branch checked out' || text.startsWith('No worktree with id')) return { field: WORKTREE_FIELD, text }
  return { field: TOP_FIELD, text }
}

// ── The run view ─────────────────────────────────────────────────────────────────────────────

export interface RunHeader {
  title: string
  where: string
  mark: string
  tone: Tone
  status: string
  /** "Started by you · 4 min ago" */
  line: string
  /** Cancel run is offered: queued, running or waiting */
  cancellable: boolean
  /** A run another workflow's Run workflow step started: that run, to open */
  parent: { runId: string; label: string } | null
  /** Run handling: "Paused by you at 10:12" once held, "Pausing after this step (…)" while its step finishes; null when not paused */
  paused: string | null
}

/** `where` is '' until the project's snapshot is there (its worktree can't be told yet) */
export function runHeader(run: WorkflowRun, project: Repos | null, now: number): RunHeader {
  const state = shownRunState(run)
  return {
    title: run.workflowName,
    where: project ? worktreeLabel(project, run.subject?.worktreeId) : '',
    mark: stateMark(state),
    tone: toneOf(state),
    status: stateWords(state),
    line: `${startedByText(run)} · ${ago(run.startedAt, now)}`,
    cancellable: isActiveStatus(run.status),
    parent: run.startedByRun ? { runId: run.startedByRun.runId, label: `Open the ${run.startedByRun.workflowName} run` } : null,
    paused: pausedText(run, historyTime)
  }
}

/** workflowRun.get's refusal for a run the server no longer has */
export function isRunGone(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'NOT_FOUND'
}

/** The question before Cancel run */
export const CANCEL_QUESTION = { title: 'Cancel this run?', message: 'Its current step is stopped and the run ends as cancelled.', confirm: 'Cancel run' }

/** A waiting Request decision: the step it waits at (node and index in the run's steps), its question and answers */
export interface RequestWait {
  nodeId: string
  step: number
  question: string
  options: RequestOption[]
}

/** The decision a run waits on; null for any other wait or state */
export function requestWait(run: Pick<WorkflowRun, 'status' | 'wait' | 'steps'>): RequestWait | null {
  if (run.status !== 'waiting' || run.wait?.kind !== 'decision') return null
  let step = run.steps.length - 1
  while (step >= 0 && run.steps[step].status !== 'waiting') step--
  if (step < 0) return null
  return { nodeId: run.steps[step].nodeId, step, question: run.wait.question, options: run.wait.options }
}

/** When a Wait step's time is up: the run's wait while it waits there, else its start and the node's minutes; null when unknown */
function waitUntil(run: Pick<WorkflowRun, 'wait' | 'steps' | 'snapshot'>, index: number): number | null {
  const s = run.steps[index]
  if (s.status === 'waiting' && run.wait?.kind === 'time') return run.wait.at
  const minutes = run.snapshot.nodes.find((n) => n.id === s.nodeId)?.config.minutes
  return typeof minutes === 'number' ? s.startedAt + minutes * 60_000 : null
}

/**
 * A step's short result: "exit 0", "→ yes", the tag, the status, "commented", "session", "2 of 3 done" (Start agents),
 * "1 critical, 1 important" after a Start agent(s)'s (W7b), "fixed 5 of 7" (Work through findings), the button, the custom
 * tags, the ticket and its status (Read ticket), "spoken", "promoted <branch>", "back in a worktree", "until 09:30"; '' for none
 */
export function stepResult(run: Pick<WorkflowRun, 'wait' | 'steps' | 'snapshot'> & Partial<Pick<WorkflowRun, 'findings'>>, index: number): string {
  const s = run.steps[index]
  switch (s.kind) {
    case 'action.shell':
      return typeof s.outputs?.exitCode === 'number' ? `exit ${s.outputs.exitCode}` : ''
    case 'logic.if':
    case 'decide.ask':
      return s.port ? `→ ${s.port}` : ''
    case 'decide.request':
      return s.port ? `→ ${optionLabel(run, s.nodeId, s.port) ?? s.port}` : ''
    case 'action.setTag':
      return typeof s.inputs?.tag === 'string' ? s.inputs.tag : s.inputs && s.inputs.tag === null ? 'no tag' : ''
    case 'action.readTicket':
      return typeof s.outputs?.id === 'string' ? (typeof s.outputs.status === 'string' && s.outputs.status ? `${s.outputs.id} · ${s.outputs.status}` : s.outputs.id) : ''
    case 'action.setTicketStatus': {
      const status = s.outputs?.status ?? s.inputs?.status
      return typeof status === 'string' ? status : ''
    }
    case 'action.setTicketAssignee': {
      const who = s.outputs?.assignee
      return typeof who === 'string' ? (who === '' ? 'unassigned' : who) : ''
    }
    case 'action.commentOnPr':
      return s.status === 'succeeded' ? 'commented' : ''
    case 'action.startAgent':
      // W7b: its findings' counts after "session"
      return [s.sessionId ? 'session' : '', findingsCountText(findingsAt(run, index))].filter(Boolean).join(' · ')
    case 'action.sendPrompt':
      return s.sessionId ? 'session' : ''
    case 'action.runWorkflow': {
      const name = typeof s.inputs?.workflowName === 'string' ? s.inputs.workflowName : ''
      const status = typeof s.outputs?.status === 'string' ? s.outputs.status : ''
      return [name, status].filter(Boolean).join(' · ')
    }
    case 'action.startAgents':
      // W7a: the run's wait is its last step's only; W7b: its findings' counts after it
      return [agentsLabel(s, index === run.steps.length - 1 ? run.wait : undefined), findingsCountText(findingsAt(run, index))].filter(Boolean).join(' · ')
    case 'action.workFindings':
      return fixedLabel(s)
    case 'action.closeSessions':
      return typeof s.outputs?.closed === 'number' ? `closed ${s.outputs.closed}` : ''
    case 'action.quickButton': {
      const button = typeof s.inputs?.button === 'string' ? s.inputs.button : ''
      // W7c: an open Global tab's title, as the desktop's summary names it
      const tab = s.inputs?.where === 'globalTab' && typeof s.inputs.tab === 'string' && s.inputs.tab ? ` in Global tab “${s.inputs.tab}”` : ''
      const named = button ? `${button}${tab}` : ''
      return named && s.sessionId ? `${named} · session` : named
    }
    case 'action.customTags': {
      const tags = s.outputs?.tags
      if (!Array.isArray(tags)) return ''
      const names = tags.filter((t): t is string => typeof t === 'string')
      return names.length ? names.join(', ') : 'no tags'
    }
    case 'action.speak':
      return s.outputs?.played === true ? 'spoken' : s.outputs?.played === false ? 'nobody listening' : ''
    case 'action.promote':
      return s.status === 'succeeded' && typeof s.outputs?.branch === 'string' ? `promoted ${s.outputs.branch}` : ''
    case 'action.returnFromPrimary':
      return s.status === 'succeeded' ? 'back in a worktree' : ''
    case 'action.startStack':
      return s.status === 'succeeded' ? (s.outputs?.started === false ? 'already up' : `started ${String(s.outputs?.slug ?? '')}`.trim()) : ''
    case 'action.stopStack':
      return s.status === 'succeeded' ? (s.outputs?.wasRunning === false ? 'already stopped' : 'stopped') : ''
    case 'logic.wait': {
      const until = waitUntil(run, index)
      return until === null ? '' : `until ${historyTime(until)}`
    }
    default:
      return ''
  }
}

/** A Request decision node's label for an option key, trimmed; undefined when the snapshot has none */
function optionLabel(run: Pick<WorkflowRun, 'snapshot'>, nodeId: string, key: string): string | undefined {
  const options = run.snapshot.nodes.find((n) => n.id === nodeId)?.config.options
  const label = Array.isArray(options) ? (options as { key?: unknown; label?: unknown }[]).find((o) => o?.key === key)?.label : undefined
  return typeof label === 'string' && label.trim() ? label.trim() : undefined
}

export interface StepRow {
  index: number
  label: string
  mark: string
  tone: Tone
  result: string
  /** Run handling: kept in the run's history but no longer counts: greyed and tagged */
  setAside: boolean
  /** Run handling: "Marked complete by you", "Retried by an agent"…; null when nobody acted on it by hand */
  manual: string | null
  /** Run handling: it offers an action (stepMenu): its ⋯ (where the server has workflowRunHandling) */
  menu: boolean
}

export function stepRows(run: Pick<WorkflowRun, 'status' | 'wait' | 'steps' | 'snapshot'> & Partial<Pick<WorkflowRun, 'findings'>>): StepRow[] {
  // W8 + run handling: a loop's passes count live records only, as the server's do (shared stepLabels)
  const labels = stepLabels(run.steps)
  return run.steps.map((s, index) => {
    const status = shownStepStatus(s, index === run.steps.length - 1 ? run.wait : undefined)
    const offers = stepActions(run, index)
    return {
      index,
      label: labels[index],
      mark: stepMark(status),
      tone: toneOf(status),
      result: stepResult(run, index),
      setAside: s.setAside === true,
      manual: s.manual ? manualText(s.manual) : null,
      menu: offers.current || offers.runFrom
    }
  })
}

/** A long run's last STEPS_SHOWN rows, and how many earlier ones "Show earlier steps" adds */
export function shownSteps(rows: readonly StepRow[], all: boolean): { rows: StepRow[]; earlier: number } {
  if (all || rows.length <= STEPS_SHOWN) return { rows: [...rows], earlier: 0 }
  return { rows: rows.slice(-STEPS_SHOWN), earlier: rows.length - STEPS_SHOWN }
}

export interface StepField {
  name: string
  text: string
  /** Shown in a scrollable monospace block: command output, or anything long or on several lines */
  long: boolean
}

function valueText(v: unknown): string {
  if (v === null || v === undefined) return 'empty'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v, null, 2)
}

/** The first MAX_FIELD_TEXT characters, with "(cut)" after them when there were more */
export function cutText(text: string): string {
  if (text.length <= MAX_FIELD_TEXT) return text
  const points = Array.from(text)
  return points.length <= MAX_FIELD_TEXT ? text : `${points.slice(0, MAX_FIELD_TEXT).join('')}\n(cut)`
}

const OUTPUT_STREAMS = new Set(['stdout', 'stderr'])
const NONE_HIDDEN: ReadonlySet<string> = new Set()
/** A Request decision's outputs its "Answered …" line and answer already say */
const REQUEST_ANSWER_OUTPUTS: ReadonlySet<string> = new Set(['answer', 'answeredBy'])

function fields(values: Record<string, unknown> | undefined, hidden: ReadonlySet<string> = NONE_HIDDEN): StepField[] {
  return Object.entries(values ?? {}).filter(([name]) => !hidden.has(name)).map(([name, v]) => {
    const text = valueText(v)
    if (text === '') return { name, text: 'empty', long: false }
    return { name, text: cutText(text), long: OUTPUT_STREAMS.has(name) || text.includes('\n') || text.length > 160 }
  })
}

/** "1 min 4 s" */
export function duration(from: number, to: number): string {
  const s = Math.max(0, Math.floor((to - from) / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}

export interface StepSheet {
  label: string
  kind: string
  /** The node's id: tells two steps of one kind apart */
  nodeId: string
  mark: string
  tone: Tone
  status: string
  /** "09:12 – 09:13 · 1 min 4 s", or "Since 09:12" while it goes on */
  times: string
  /** W5: "Read ticket at 09:12 · Read PR at 09:12"; null when the step read nothing */
  reads: string | null
  /** 2c-1: "on mac-mini", "mac-mini offline", or '' on home */
  server: string
  error: string | null
  inputs: StepField[]
  outputs: StepField[]
  /** A Request decision's answer: who ("Answered on phone", "Timed out") and the option's label */
  answeredBy: string | null
  answer: string | null
  /** The session it started or prompted: Open session */
  sessionId: string | null
  /** A Run workflow step's child run: Open run */
  childRunId: string | null
  /** W7b: a Start agent(s) step's findings by severity (each with `where`, its file:line); empty when none */
  findings: Array<{ severity: string; label: string; items: Array<FindingItem & { where: string }> }>
  /** W7b: "1 critical, 1 important"; null when none */
  findingsText: string | null
  /** Run handling: kept in the run's history but no longer counts (SET_ASIDE_TEXT) */
  setAside: boolean
  /** Run handling: "Marked complete by you", "Retried by an agent"…; null when nobody acted on it by hand */
  manual: string | null
}

/** The agent that answered: its record's session title, or "an agent" when only outputs.answeredBy says 'mcp' */
function agentOf(by: string, record: WorkflowRun['steps'][number]['answeredBy']): { sessionTitle?: string } | undefined {
  if (record?.kind === 'mcp') return record.sessionTitle !== undefined ? { sessionTitle: record.sessionTitle } : {}
  return by === 'mcp' ? {} : undefined
}

export function stepSheet(run: Pick<WorkflowRun, 'steps' | 'snapshot'> & Partial<Pick<WorkflowRun, 'findings' | 'wait'>>, index: number): StepSheet | null {
  const s = run.steps[index]
  if (!s) return null
  const status = shownStepStatus(s, index === run.steps.length - 1 ? run.wait : undefined)
  const found = FINDING_STEPS.includes(s.kind) ? findingsAt(run, index) : null
  const by = s.kind === 'decide.request' && typeof s.outputs?.answeredBy === 'string' ? s.outputs.answeredBy : null
  const key = by !== null && typeof s.outputs?.answer === 'string' ? s.outputs.answer : null
  return {
    label: stepLabels(run.steps)[index],
    kind: s.kind,
    nodeId: s.nodeId,
    mark: stepMark(status),
    tone: toneOf(status),
    status: stepWords(status),
    times: s.endedAt !== undefined ? `${historyTime(s.startedAt)} – ${historyTime(s.endedAt)} · ${duration(s.startedAt, s.endedAt)}` : `Since ${historyTime(s.startedAt)}`,
    reads: readsText(s.reads, historyTime),
    server: stepServerText(s),
    error: s.error ? s.error : null,
    inputs: fields(s.inputs),
    outputs: fields(s.outputs, s.kind === 'decide.request' ? REQUEST_ANSWER_OUTPUTS : NONE_HIDDEN),
    answeredBy: by === null ? null : answeredByText(by, agentOf(by, s.answeredBy)),
    answer: key !== null ? (optionLabel(run, s.nodeId, key) ?? null) : null,
    sessionId: s.sessionId ?? null,
    childRunId: s.kind === 'action.runWorkflow' && typeof s.outputs?.runId === 'string' ? s.outputs.runId : null,
    findings: found ? findingGroups(found).map((g) => ({ ...g, items: g.items.map((i) => ({ ...i, where: findingLocation(i) })) })) : [],
    findingsText: found && found.total > 0 ? findingsCountText(found) : null,
    setAside: s.setAside === true,
    manual: s.manual ? manualText(s.manual) : null
  }
}

/** An answer's refusal on a card: another client answering first, or the run having ended ("the run already <status>"), reads as such */
export function answerRefusal(err: unknown): string {
  const code = !!err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  const text = err instanceof Error ? err.message : String(err)
  if (code !== 'CONFLICT') return text
  if (text === 'already answered') return 'Someone already answered this'
  if (text.startsWith('the run already ')) return 'This run has already ended'
  return text
}

// ── Run handling (H3) ────────────────────────────────────────────────────────────────────────

/** One item of a step's action sheet */
export interface StepMenuItem {
  what: StepAsk
  /** "Mark complete" (one way out: sent at once), "Mark complete…", "Retry step…", "Fail step…", "Run from here…" */
  label: string
  danger: boolean
}

/** What record `index`'s action sheet offers (the desktop's ⋯ menu): empty when nothing */
export function stepMenu(run: Pick<WorkflowRun, 'status' | 'steps' | 'snapshot'> & Partial<Pick<WorkflowRun, 'wait'>>, index: number): StepMenuItem[] {
  const offers = stepActions(run, index)
  const items: StepMenuItem[] = []
  if (offers.current) {
    const ports = completePorts(run, index)
    if (ports.length > 0) items.push({ what: 'complete', label: ports.length > 1 ? `${STEP_ASK_WORDS.complete}…` : STEP_ASK_WORDS.complete, danger: false })
    items.push({ what: 'retry', label: `${STEP_ASK_WORDS.retry}…`, danger: false }, { what: 'fail', label: `${STEP_ASK_WORDS.fail}…`, danger: true })
  }
  if (offers.runFrom) items.push({ what: 'runFrom', label: `${STEP_ASK_WORDS.runFrom}…`, danger: false })
  return items
}

/** The six run-handling methods (capability workflowRunHandling); each answers {run} */
export type HandMethod = 'workflowRun.pause' | 'workflowRun.resume' | 'workflowRun.completeStep' | 'workflowRun.failStep' | 'workflowRun.retryStep' | 'workflowRun.runFrom'

/** Each method's action, by name */
interface HandWhat {
  'workflowRun.pause': 'pause'
  'workflowRun.resume': 'resume'
  'workflowRun.completeStep': 'complete'
  'workflowRun.failStep': 'fail'
  'workflowRun.retryStep': 'retry'
  'workflowRun.runFrom': 'runFrom'
}

/** A hand action to send: which, its method and that method's params (one per method: they can't be mixed up) */
export type HandRequest = { [M in HandMethod]: { what: HandWhat[M]; method: M; params: MethodParamsV2[M] } }[HandMethod]

export function pauseRequest(action: 'pause' | 'resume', projectId: string, runId: string): HandRequest {
  return action === 'pause'
    ? { what: 'pause', method: 'workflowRun.pause', params: { projectId, runId } }
    : { what: 'resume', method: 'workflowRun.resume', params: { projectId, runId } }
}

/** A step's action: `step` is the record's index in the run's steps; `port` only for Mark complete */
export function stepRequest(what: StepAsk, projectId: string, runId: string, step: number, port?: string): HandRequest {
  const params = { projectId, runId, step }
  switch (what) {
    case 'complete':
      return { what, method: 'workflowRun.completeStep', params: port !== undefined ? { ...params, port } : params }
    case 'fail':
      return { what, method: 'workflowRun.failStep', params }
    case 'retry':
      return { what, method: 'workflowRun.retryStep', params }
    case 'runFrom':
      return { what, method: 'workflowRun.runFrom', params }
  }
}

/**
 * The run screen's Pause / Resume: on a running or waiting run (a queued one is cancelled instead), where the server
 * handles runs; "Pausing…" / "Resuming…" while it is sent and the run shown hasn't caught up. Null: no button
 */
export function pauseControl(run: Pick<WorkflowRun, 'status'> & Partial<Pick<WorkflowRun, 'paused'>>, canHandle: boolean, sending: boolean): { action: 'pause' | 'resume'; label: string } | null {
  if (!canHandle || (run.status !== 'running' && run.status !== 'waiting')) return null
  if (run.paused) return { action: 'resume', label: sending ? 'Resuming…' : 'Resume' }
  return { action: 'pause', label: sending ? 'Pausing…' : 'Pause' }
}

/**
 * The run to show: `incoming`, unless it is an older copy of the run shown. That happens when a workflowRun.get sent
 * before a hand action lands after the action's answer; showing it would bring back the old menu for a moment
 */
export function newerRun(shown: WorkflowRun | null, incoming: WorkflowRun): WorkflowRun {
  return shown && shown.id === incoming.id && incoming.updatedAt < shown.updatedAt ? shown : incoming
}

/** The workflow's saved version, which Run from here takes (the run's own when the snapshot has no such workflow) */
export function savedVersion(workflows: readonly Pick<Workflow, 'id' | 'version'>[] | undefined, run: Pick<WorkflowRun, 'workflowId' | 'workflowVersion'>): number {
  return workflows?.find((w) => w.id === run.workflowId)?.version ?? run.workflowVersion
}
