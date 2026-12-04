// Workflows as MCP tools see them (W4a): finding one by id or name, describing it and its runs, and the
// caps get_workflow_run applies. Pure; the rules (disabled, invalid, inputs, concurrency, first answer
// wins) stay behind the workflow.* and workflowRun.* methods and the engine.
import type { Project } from '../../../src/shared/model/types'
import type { PendingWorkflowDecision, TriggerKind, Workflow, WorkflowRun } from '../../../src/shared/model/workflows.ts'
import { NODE_DEFS, isNodeKind, isTriggerKind } from '../../../src/shared/workflows/registry.ts'
import { validateWorkflow } from '../../../src/shared/workflows/validate.ts'
import { codedError } from '../errors.ts'
import { pendingDecisionsOf } from '../workflows/engine.ts'
import { subjectWorktree } from '../workflows/values.ts'

const bad = (message: string): Error => codedError('BAD_REQUEST', message)
const iso = (ms: number): string => new Date(ms).toISOString()

/** Problems list_workflows names per workflow, at most */
export const MAX_LISTED_PROBLEMS = 5
/** Characters get_workflow_run keeps of each string in a run's and its steps' inputs and outputs */
export const MAX_RUN_TEXT = 4000
/** Steps get_workflow_run returns: the last ones */
export const MAX_SHOWN_STEPS = 100
/** Runs list_workflow_runs returns by default, and at most */
export const DEFAULT_LISTED_RUNS = 20
export const MAX_LISTED_RUNS = 100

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

/** What list_workflows returns for one workflow. `runnable`: run_workflow can start it (Run by hand, on, no errors). */
export function describeWorkflow(w: Workflow) {
  const trigger = triggerOf(w)
  const problems = validateWorkflow(w)
    .filter((p) => p.severity === 'error')
    .map((p) => (p.nodeId ? `${p.nodeId}: ${p.message}` : p.message))
  return {
    id: w.id,
    name: w.name,
    description: w.description ?? '',
    enabled: w.enabled,
    trigger: trigger ? trigger.slice('trigger.'.length) : null,
    runnable: trigger === 'trigger.manual' && w.enabled && problems.length === 0,
    ...(problems.length > 0 ? { problems: problems.slice(0, MAX_LISTED_PROBLEMS) } : {}),
    inputs: w.inputs.map((i) => ({ name: i.key, label: i.label, type: i.type, required: i.required, ...(i.type === 'enum' ? { values: i.options ?? [] } : {}) })),
    lastRun: w.lastRun ? { id: w.lastRun.id, status: w.lastRun.status, startedAt: iso(w.lastRun.startedAt) } : null
  }
}

/** The Request decision the run waits on; undefined when it waits on none */
export function waitingDecision(run: WorkflowRun): PendingWorkflowDecision | undefined {
  return pendingDecisionsOf([run])[0]
}

/** What list_workflow_runs returns for one run (`branch`: the subject worktree's, while it is there) */
export function runSummary(project: Project, run: WorkflowRun) {
  const branch = subjectWorktree(project, run.subject)?.worktree.branch
  const waiting = waitingDecision(run)
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    status: run.status,
    trigger: { kind: run.trigger.kind, by: run.trigger.by, test: run.trigger.test === true },
    subject: run.subject ? { worktreeId: run.subject.worktreeId, ...(branch ? { branch } : {}) } : null,
    startedAt: iso(run.startedAt),
    ...(run.endedAt !== undefined ? { endedAt: iso(run.endedAt) } : {}),
    ...(waiting ? { waiting: waiting.question } : {}),
    ...(run.error ? { error: run.error } : {})
  }
}

/** A value with each string past MAX_RUN_TEXT characters cut, saying how many were left out */
export function cutStrings(value: unknown): unknown {
  if (typeof value === 'string') {
    const chars = Array.from(value)
    return chars.length > MAX_RUN_TEXT ? `${chars.slice(0, MAX_RUN_TEXT).join('')}… (cut: ${chars.length - MAX_RUN_TEXT} characters)` : value
  }
  if (Array.isArray(value)) return value.map(cutStrings)
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutStrings(v)]))
  return value
}

/** What get_workflow_run returns: the summary, the run's inputs, its last MAX_SHOWN_STEPS steps, and the decision it waits on */
export function describeRun(project: Project, run: WorkflowRun) {
  const left = Math.max(0, run.steps.length - MAX_SHOWN_STEPS)
  const decision = waitingDecision(run)
  return {
    ...runSummary(project, run),
    inputs: cutStrings(run.inputs),
    steps: run.steps.slice(left).map((s, i) => ({
      index: left + i,
      nodeId: s.nodeId,
      kind: s.kind,
      label: isNodeKind(s.kind) ? NODE_DEFS[s.kind].label : String(s.kind),
      status: s.status,
      ...(s.port ? { port: s.port } : {}),
      ...(s.inputs ? { inputs: cutStrings(s.inputs) } : {}),
      ...(s.outputs ? { outputs: cutStrings(s.outputs) } : {}),
      ...(s.error ? { error: s.error } : {}),
      ...(s.sessionId ? { sessionId: s.sessionId } : {}),
      startedAt: iso(s.startedAt),
      ...(s.endedAt !== undefined ? { endedAt: iso(s.endedAt) } : {})
    })),
    ...(left > 0 ? { truncatedSteps: left } : {}),
    ...(decision
      ? { decision: { question: decision.question, options: decision.options.map((o) => ({ key: o.key, label: o.label })), nodeId: decision.nodeId, step: decision.step } }
      : {})
  }
}
