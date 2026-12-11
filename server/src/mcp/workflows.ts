// Workflows as MCP tools see them (W4a): finding one by id or name, describing it and its runs, and the
// caps get_workflow_run applies. Pure; the rules (disabled, invalid, inputs, concurrency, first answer
// wins) stay behind the workflow.* and workflowRun.* methods and the engine.
import type { Project } from '../../../src/shared/model/types'
import type { PendingWorkflowDecision, TriggerKind, Workflow, WorkflowRun } from '../../../src/shared/model/workflows.ts'
import { NODE_DEFS, isNodeKind, isTriggerKind } from '../../../src/shared/workflows/registry.ts'
import { referenceProblems, validateWorkflow, workflowRefsOf } from '../../../src/shared/workflows/validate.ts'
import { codedError } from '../errors.ts'
import { pendingDecisionsOf } from '../workflows/engine.ts'
import { subjectWorktree } from '../workflows/values.ts'
import { FINDING_STEPS, findingsAt } from '../../../src/shared/workflows/findings.ts'

const bad = (message: string): Error => codedError('BAD_REQUEST', message)
const iso = (ms: number): string => new Date(ms).toISOString()

/** Problems list_workflows names per workflow, at most */
export const MAX_LISTED_PROBLEMS = 5
/** Characters get_workflow_run keeps of each string in a run's and its steps' inputs and outputs */
export const MAX_RUN_TEXT = 4000
/** Steps get_workflow_run returns: the last ones */
export const MAX_SHOWN_STEPS = 100
/** Characters of JSON get_workflow_run's steps take together, about: older steps past it are left out */
export const MAX_STEPS_JSON = 100_000
/** Levels of nesting get_workflow_run keeps in an input or output; deeper lists and objects are cut */
export const MAX_RUN_DEPTH = 8
/** Items get_workflow_run keeps of each list (and entries of each object) in an input or output */
export const MAX_RUN_ITEMS = 100
/** Runs list_workflow_runs returns by default, and at most */
export const DEFAULT_LISTED_RUNS = 20
export const MAX_LISTED_RUNS = 100
/** Runs run_workflow's loop guard walks up from the caller (its run, the run that started that run's session, …) */
export { MAX_RUN_CHAIN } from '../../../src/shared/model/workflows.ts'

/** How run_workflow's refusal names an event trigger (W4a: an MCP run is a Run by hand one) */
export const TRIGGER_WORDS: Record<Exclude<TriggerKind, 'trigger.manual'>, string> = {
  'trigger.schedule': 'a schedule',
  'trigger.pr': 'a PR event',
  'trigger.task': 'a task starting',
  'trigger.ticket': "a ticket's status change"
}

/** The workflow's trigger kind; undefined when it has none (an invalid graph) */
export function triggerOf(w: Pick<Workflow, 'nodes'>): TriggerKind | undefined {
  for (const n of w.nodes) if (isTriggerKind(n.kind)) return n.kind
  return undefined
}

/** A workflow by id, then by name (trimmed, case-insensitive); names are not unique, so a name can be ambiguous */
export function resolveWorkflow(project: Project, ref: unknown): Workflow {
  if (typeof ref !== 'string' || ref.trim() === '') throw bad('workflow is required: an id or name from list_workflows')
  const list = project.workflows ?? []
  const byId = list.find((w) => w.id === ref.trim())
  if (byId) return byId
  const wanted = ref.trim().toLowerCase()
  const named = list.filter((w) => w.name.trim().toLowerCase() === wanted)
  if (named.length === 1) return named[0]
  if (named.length > 1) throw bad(`"${ref}" names several workflows; pass an id: ${named.map((w) => w.id).join(', ')}`)
  const has = list.length > 0 ? `it has: ${list.map((w) => w.name).join(', ')}` : 'it has none'
  throw codedError('NOT_FOUND', `No workflow "${ref}" in this project; ${has}`)
}

/**
 * What list_workflows returns for one workflow. `runnable`: run_workflow can start it (Run by hand, on, no errors).
 * `problems` names the project's references too (W6a: a deleted quick button or session type), as a save and the
 * editor do; `runnable` doesn't, as starting a run doesn't (the step naming one fails when it runs).
 */
export function describeWorkflow(w: Workflow, settings: Project['settings'], workflows?: readonly Workflow[]) {
  const trigger = triggerOf(w)
  const graphErrors = validateWorkflow(w).filter((p) => p.severity === 'error')
  const refErrors = referenceProblems(w.nodes, workflowRefsOf({ ...settings, ...(workflows ? { workflows } : {}) }), w.id).filter((p) => p.severity === 'error')
  const problems = [...graphErrors, ...refErrors].map((p) => (p.nodeId ? `${p.nodeId}: ${p.message}` : p.message))
  return {
    id: w.id,
    name: w.name,
    description: w.description ?? '',
    enabled: w.enabled,
    trigger: trigger ? trigger.slice('trigger.'.length) : null,
    runnable: trigger === 'trigger.manual' && w.enabled && graphErrors.length === 0,
    ...(problems.length > 0 ? { problems: problems.slice(0, MAX_LISTED_PROBLEMS) } : {}),
    inputs: w.inputs.map((i) => ({ name: i.key, label: i.label, type: i.type, required: i.required, ...(i.type === 'enum' ? { values: i.options ?? [] } : {}) })),
    lastRun: w.lastRun ? { id: w.lastRun.id, status: w.lastRun.status, startedAt: iso(w.lastRun.startedAt) } : null
  }
}

/** The Request decision the run waits on; undefined when it waits on none */
export function waitingDecision(run: WorkflowRun): PendingWorkflowDecision | undefined {
  return pendingDecisionsOf([run])[0]
}

/**
 * What list_workflow_runs returns for one run (`branch`: the subject worktree's, while it is there); W7c: an any-ticket
 * run's trigger also has its event and the ticket that entered ({ id, status, title, url })
 */
export function runSummary(project: Project, run: WorkflowRun) {
  const branch = subjectWorktree(project, run.subject)?.worktree.branch
  const waiting = waitingDecision(run)
  const t = run.trigger
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    status: run.status,
    trigger: { kind: t.kind, by: t.by, test: t.test === true, ...(t.kind === 'ticket' && t.scope === 'any' ? { event: t.event, ticket: t.ticket } : {}) },
    subject: run.subject ? { worktreeId: run.subject.worktreeId, ...(branch ? { branch } : {}) } : null,
    startedAt: iso(run.startedAt),
    ...(run.endedAt !== undefined ? { endedAt: iso(run.endedAt) } : {}),
    ...(waiting ? { waiting: waiting.question } : {}),
    ...(run.error ? { error: cutText(run.error) } : {}),
    // Run handling: paused (get_workflow_run has who paused it)
    ...(run.paused ? { paused: true } : {})
  }
}

/** A text past MAX_RUN_TEXT characters (code points) cut, saying how many were left out */
export function cutText(text: string): string {
  const chars = Array.from(text)
  if (chars.length <= MAX_RUN_TEXT) return text
  const n = chars.length - MAX_RUN_TEXT
  return `${chars.slice(0, MAX_RUN_TEXT).join('')}… (cut: ${n} ${n === 1 ? 'character' : 'characters'})`
}

/**
 * A value with each string cut (cutText), each list past MAX_RUN_ITEMS items cut to them and a `… (<n> more)`
 * item, each object past MAX_RUN_ITEMS entries cut to them and a `…` entry saying `(<n> more)`, and each list
 * or object nested deeper than MAX_RUN_DEPTH replaced by `… (cut: nested)`.
 */
export function cutStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return cutText(value)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_RUN_DEPTH) return '… (cut: nested)'
  if (Array.isArray(value)) {
    const kept = value.slice(0, MAX_RUN_ITEMS).map((v) => cutStrings(v, depth + 1))
    return value.length > MAX_RUN_ITEMS ? [...kept, `… (${value.length - MAX_RUN_ITEMS} more)`] : kept
  }
  const entries = Object.entries(value)
  const kept = entries.slice(0, MAX_RUN_ITEMS).map(([k, v]) => [k, cutStrings(v, depth + 1)])
  if (entries.length > MAX_RUN_ITEMS) kept.push(['…', `(${entries.length - MAX_RUN_ITEMS} more)`])
  return Object.fromEntries(kept)
}

/** A RunCaller as stored, its fields only */
function callerOf(by: { terminalId?: string; sessionTitle?: string; reason?: string }) {
  return {
    ...(by.terminalId ? { terminalId: by.terminalId } : {}),
    ...(by.sessionTitle ? { sessionTitle: by.sessionTitle } : {}),
    ...(by.reason ? { reason: by.reason } : {})
  }
}

/** W7b: a Start agent(s) record's findings (its pass), cut as the run's other data; none when it has none or isn't one */
function findingsOfStep(run: WorkflowRun, index: number): { findings?: unknown } {
  if (!FINDING_STEPS.includes(run.steps[index].kind)) return {}
  const found = findingsAt(run, index)
  return found.total > 0 ? { findings: cutStrings(found) } : {}
}

/**
 * What get_workflow_run returns: the summary, the run's inputs, who started or cancelled it over MCP, its
 * last steps (at most MAX_SHOWN_STEPS, and as many of the newest as fit in MAX_STEPS_JSON characters of
 * JSON), and the decision it waits on
 */
export function describeRun(project: Project, run: WorkflowRun) {
  const first = Math.max(0, run.steps.length - MAX_SHOWN_STEPS)
  const decision = waitingDecision(run)
  const described = run.steps.slice(first).map((s, i) => {
    const step = {
      index: first + i,
      nodeId: s.nodeId,
      kind: s.kind,
      label: isNodeKind(s.kind) ? NODE_DEFS[s.kind].label : String(s.kind),
      status: s.status,
      ...(s.port ? { port: s.port } : {}),
      ...(s.inputs ? { inputs: cutStrings(s.inputs) } : {}),
      ...(s.outputs ? { outputs: cutStrings(s.outputs) } : {}),
      // W7b: the findings its agents reported; Work through findings' place (its worked ids as stored)
      ...findingsOfStep(run, first + i),
      ...(s.progress ? { progress: cutStrings(s.progress) } : {}),
      ...(s.error ? { error: cutText(s.error) } : {}),
      ...(s.sessionId ? { sessionId: s.sessionId } : {}),
      ...(s.server ? { server: s.server.name } : {}),
      ...(s.offline ? { offline: true } : {}),
      ...(s.answeredBy ? { answeredBy: { kind: s.answeredBy.kind, ...callerOf(s.answeredBy) } } : {}),
      // Run handling: a record retried or before a Run from here point no longer counts; who acted on it by hand
      ...(s.setAside ? { setAside: true } : {}),
      ...(s.manual ? { manual: { action: s.manual.action, by: s.manual.by, at: iso(s.manual.at), ...(s.manual.agent ? callerOf(s.manual.agent) : {}) } } : {}),
      ...(s.reads ? { reads: { ...(s.reads.ticket !== undefined ? { ticket: iso(s.reads.ticket) } : {}), ...(s.reads.pr !== undefined ? { pr: iso(s.reads.pr) } : {}) } } : {}),
      startedAt: iso(s.startedAt),
      ...(s.endedAt !== undefined ? { endedAt: iso(s.endedAt) } : {})
    }
    // A step too big for the whole budget on its own keeps its record but not its inputs and outputs
    return JSON.stringify(step).length > MAX_STEPS_JSON
      ? {
          ...step, ...(s.inputs ? { inputs: '… (cut: too large)' } : {}), ...(s.outputs ? { outputs: '… (cut: too large)' } : {}),
          ...('findings' in step ? { findings: '… (cut: too large)' } : {})
        }
      : step
  })
  // The newest steps that fit the budget; the older ones are left out with the rest
  let size = 0
  let kept = described.length
  while (kept > 0) {
    const next = JSON.stringify(described[kept - 1]).length + 1
    if (size + next > MAX_STEPS_JSON) break
    size += next
    kept--
  }
  const steps = described.slice(kept)
  const left = first + kept
  return {
    ...runSummary(project, run),
    inputs: cutStrings(run.inputs),
    ...(run.startedBy ? { startedBy: callerOf(run.startedBy) } : {}),
    ...(run.startedByRun ? { startedByRun: { ...run.startedByRun } } : {}),
    ...(run.cancelledBy ? { cancelledBy: callerOf(run.cancelledBy) } : {}),
    ...(run.paused ? { paused: { by: run.paused.by, at: iso(run.paused.at), ...(run.paused.agent ? callerOf(run.paused.agent) : {}) } } : {}),
    // W6b: the main checkout the run holds (promoting while its Promote is still moving the branch there), and what the
    // server did for it outside its steps
    ...(run.primary
      ? {
          primary: {
            repositoryId: run.primary.repositoryId,
            branch: run.primary.branch,
            mainWorktreeId: run.primary.mainWorktreeId,
            at: iso(run.primary.at),
            ...(run.primary.promoting ? { promoting: true } : {})
          }
        }
      : {}),
    ...(run.notes && run.notes.length > 0 ? { notes: run.notes.map((n) => cutText(n)) } : {}),
    steps,
    ...(left > 0 ? { truncatedSteps: left } : {}),
    ...(decision
      ? { decision: { question: decision.question, options: decision.options.map((o) => ({ key: o.key, label: o.label })), nodeId: decision.nodeId, step: decision.step } }
      : {})
  }
}
