// The Workflows page's pure helpers (PROTOCOL.md, "Workflows"): its rows, the drafts it saves, the
// Settings tab's inputs editor, the Run dialog's form and the Editor tab's outline. A workflow's
// problems come from the shared validateWorkflow, the server's own check, so the two always agree.
import type { NodeKind, RunStatus, Workflow, WorkflowInput, WorkflowInputDraft, WorkflowNode, WorkflowProblem, WorkflowRunSummary, WorkflowSettings } from '../../shared/model/workflows.ts'
import { MAX_WORKFLOW_NAME } from '../../shared/model/workflows.ts'
import { NODE_DEFS, isNodeKind } from '../../shared/workflows/registry.ts'
import { hasErrors, validateWorkflow } from '../../shared/workflows/validate.ts'
import { errorCode } from './v2/errors.ts'

// ---- Problems and rows ---------------------------------------------------------------------------

const problemCache = new WeakMap<Workflow, WorkflowProblem[]>()

/** The stored workflow's problems; cached per workflow object, which the projection keeps while it is unchanged */
export function problemsOf(w: Workflow): WorkflowProblem[] {
  let found = problemCache.get(w)
  if (!found) {
    found = validateWorkflow(w)
    problemCache.set(w, found)
  }
  return found
}

/** It has an error: it cannot run or be enabled (the server stores it off) */
export const isInvalid = (w: Workflow): boolean => hasErrors(problemsOf(w))

/** By name (any case), then id */
export function sortWorkflows(list: readonly Workflow[] | undefined): Workflow[] {
  return [...(list ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id))
}

export function triggerOf(w: Pick<Workflow, 'nodes'>): WorkflowNode | undefined {
  return w.nodes.find((n) => isNodeKind(n.kind) && NODE_DEFS[n.kind].group === 'trigger')
}

const TRIGGER_SUMMARY: Partial<Record<NodeKind, string>> = { 'trigger.manual': 'Manual' }

/** What starts it, for its row and head: "Manual" in W1 */
export function triggerSummary(w: Pick<Workflow, 'nodes'>): string {
  const trigger = triggerOf(w)
  return trigger ? (TRIGGER_SUMMARY[trigger.kind] ?? NODE_DEFS[trigger.kind].label) : 'No trigger'
}

/** The trigger lets a run go without a worktree */
export const allowsNoWorktree = (w: Pick<Workflow, 'nodes'>): boolean => triggerOf(w)?.config.allowNoWorktree === true

export const ACTIVE_STATUSES: readonly RunStatus[] = ['queued', 'running', 'waiting']
export const isActiveStatus = (s: RunStatus): boolean => ACTIVE_STATUSES.includes(s)

export function activeRunsOf(workflowId: string, active: readonly WorkflowRunSummary[] | undefined): WorkflowRunSummary[] {
  return (active ?? []).filter((r) => r.workflowId === workflowId)
}

/** A row's mark: how its runs stand */
export type RunMark = RunStatus | 'never'

export const RUN_MARK_WORDS: Record<RunMark, string> = {
  never: 'Not run yet',
  queued: 'Queued',
  running: 'Running now',
  waiting: 'Waiting',
  succeeded: 'Last run succeeded',
  failed: 'Last run failed',
  cancelled: 'Last run cancelled'
}

/** Why its switch can't be turned on */
export const ENABLE_BLOCKED = 'Fix the problems to enable it'

export interface WorkflowRowState {
  mark: RunMark
  /** "<trigger> · <how it stands>" */
  line: string
  /** It has an error: the row shows ⚠ and its switch can't be turned on */
  invalid: boolean
}

/** A list row: an active run's state first (running, then waiting, then queued), else the last run's */
export function listRowState(w: Workflow, active: readonly WorkflowRunSummary[] | undefined): WorkflowRowState {
  const mine = activeRunsOf(w.id, active)
  const going = (['running', 'waiting', 'queued'] as const).find((s) => mine.some((r) => r.status === s))
  const mark: RunMark = going ?? w.lastRun?.status ?? 'never'
  const state = !w.enabled && mine.length === 0 ? 'Off' : RUN_MARK_WORDS[mark]
  return { mark, line: `${triggerSummary(w)} · ${state}`, invalid: isInvalid(w) }
}

/** Why it can't be run now (the Run button's title); null when it can */
export function runBlocked(w: Workflow): string | null {
  if (isInvalid(w)) return 'Fix the problems to run it'
  if (!w.enabled) return 'Turn it on to run it'
  return null
}

/** What a worktree's "Run workflow ▸" offers: the workflows that can run, by name; none on a worktree with no branch (the server refuses it) */
export function workflowsForWorktree(list: readonly Workflow[] | undefined, worktree: { branch?: string }): Workflow[] {
  return worktree.branch ? sortWorkflows(list).filter((w) => runBlocked(w) === null) : []
}

// ---- Drafts --------------------------------------------------------------------------------------

export const NEW_WORKFLOW_NAME = 'New workflow'

/** "+ New workflow": a Manual trigger wired into End (a trigger alone has an unconnected port, an error), on */
export function newWorkflowDraft(): WorkflowInputDraft {
  return {
    name: NEW_WORKFLOW_NAME,
    enabled: true,
    inputs: [],
    nodes: [
      { id: 'trigger', kind: 'trigger.manual', position: { x: 0, y: 0 }, config: {} },
      { id: 'end', kind: 'logic.end', position: { x: 280, y: 0 }, config: {} }
    ],
    edges: [{ id: 'trigger-next', from: { node: 'trigger', port: 'next' }, to: { node: 'end' } }],
    settings: { concurrency: 'skip' }
  }
}

/** What `workflow.save` takes, from the stored workflow (a deep copy) */
export function draftFromWorkflow(w: Workflow): WorkflowInputDraft {
  return structuredClone({
    id: w.id,
    name: w.name,
    ...(w.description ? { description: w.description } : {}),
    enabled: w.enabled,
    inputs: w.inputs,
    nodes: w.nodes,
    edges: w.edges,
    settings: w.settings
  })
}

/** Duplicate: no id (the server gives the copy one), "<name> copy" (" copy 2", … when taken), off. Its steps keep their ids: expressions read them as steps.<id>. */
export function duplicateDraft(w: Workflow, names: readonly string[]): WorkflowInputDraft {
  const { id: _id, ...rest } = draftFromWorkflow(w)
  void _id
  const taken = new Set(names)
  let name = ''
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' copy' : ` copy ${n}`
    name = `${w.name.slice(0, MAX_WORKFLOW_NAME - suffix.length)}${suffix}`
    if (!taken.has(name)) break
  }
  return { ...rest, name, enabled: false }
}

/** What the Settings tab (and a row's switch) changes */
export interface SettingsPatch {
  name?: string
  description?: string
  concurrency?: WorkflowSettings['concurrency']
  /** The Manual trigger's `allowNoWorktree` */
  allowNoWorktree?: boolean
  enabled?: boolean
  inputs?: WorkflowInput[]
}

/** The stored workflow with the patch applied, as a save */
export function withSettings(w: Workflow, patch: SettingsPatch): WorkflowInputDraft {
  const d = draftFromWorkflow(w)
  if (patch.name !== undefined) d.name = patch.name.trim()
  if (patch.description !== undefined) {
    const text = patch.description.trim()
    if (text) d.description = text
    else delete d.description
  }
  if (patch.concurrency !== undefined) d.settings = { ...d.settings, concurrency: patch.concurrency }
  if (patch.enabled !== undefined) d.enabled = patch.enabled
  if (patch.inputs !== undefined) d.inputs = structuredClone(patch.inputs)
  if (patch.allowNoWorktree !== undefined) {
    const allow = patch.allowNoWorktree
    d.nodes = d.nodes.map((n) => {
      if (!isNodeKind(n.kind) || NODE_DEFS[n.kind].group !== 'trigger') return n
      const config = { ...n.config }
      if (allow) config.allowNoWorktree = true
      else delete config.allowNoWorktree
      return { ...n, config }
    })
  }
  return d
}

/** A save as the backend takes it: `workflows.save(draft, { expectedVersion })`. The version is the one the draft was made from: CONFLICT when another window saved since. */
export interface WorkflowSave {
  draft: WorkflowInputDraft
  expectedVersion: number
}

/** The stored workflow as a save, with its version */
export function workflowSave(w: Workflow): WorkflowSave {
  return { draft: draftFromWorkflow(w), expectedVersion: w.version }
}

/** The stored workflow with the patch, as a save with the version it was made from */
export function settingsSave(w: Workflow, patch: SettingsPatch): WorkflowSave {
  return { draft: withSettings(w, patch), expectedVersion: w.version }
}

/** The patch leaves the stored workflow as it is: an edit the store already holds, never sent */
export function changesNothing(w: Workflow, patch: SettingsPatch): boolean {
  return JSON.stringify(withSettings(w, patch)) === JSON.stringify(draftFromWorkflow(w))
}

/** After a save: what to tell the user when its problems keep (or turned) it off; null otherwise */
export function saveNotice(before: Workflow, patch: SettingsPatch, problems: readonly WorkflowProblem[]): string | null {
  if (!hasErrors(problems)) return null
  if (patch.enabled === true) return 'Saved, but it stays off: fix the problems to enable it'
  if (before.enabled && patch.enabled !== false) return 'Saved. It has problems now, so it was turned off'
  return null
}

export function nameError(text: string): string | null {
  const t = text.trim()
  if (t === '') return 'A workflow needs a name'
  if (t.length > MAX_WORKFLOW_NAME) return `At most ${MAX_WORKFLOW_NAME} characters`
  return null
}

/** Save's refusal shown inline: CONFLICT is another window (or an agent) saving it first, so the edit was made on an old version. Else undefined (the usual text). */
export function saveErrorText(err: unknown): string | undefined {
  return errorCode(err) === 'CONFLICT' ? 'It was changed elsewhere: reload to see the change' : undefined
}

/** Delete's refusal shown inline: CONFLICT is a run still going. Else undefined (the usual text). */
export function deleteErrorText(err: unknown): string | undefined {
  return errorCode(err) === 'CONFLICT' ? 'A run of it is still going: cancel the run first' : undefined
}

/** Run's refusal shown inline: CONFLICT is concurrency `skip` with another run going. Else undefined. */
export function runErrorText(err: unknown): string | undefined {
  return errorCode(err) === 'CONFLICT' ? 'It is already running there, and it skips a new run while one is going (Settings → When a run is going)' : undefined
}

export const CONCURRENCY_OPTIONS: readonly { value: WorkflowSettings['concurrency']; label: string; line: string }[] = [
  { value: 'skip', label: 'Skip', line: 'A new run is refused while another is going on the same worktree.' },
  { value: 'queue', label: 'Queue', line: 'A new run waits until the others on the same worktree end, oldest first.' },
  { value: 'parallel', label: 'Parallel', line: 'Runs go side by side.' }
]
