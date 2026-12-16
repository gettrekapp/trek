// The Workflows page's pure helpers (PROTOCOL.md, "Workflows"): its rows, the drafts it saves, the
// Settings tab's inputs editor, the Run dialog's form and the canvas's step summaries. A workflow's
// problems come from the shared validateWorkflow, the server's own check, so the two always agree.
import type {
  DecideMode,
  DecideProviderSetting,
  NodeKind,
  PrTriggerEvent,
  QuickButtonWhere,
  RunStatus,
  RunTrigger,
  TicketScope,
  TicketSearchProvider,
  TicketStatuses,
  Workflow,
  WorkflowInput,
  WorkflowInputDraft,
  WorkflowNode,
  WorkflowProblem,
  WorkflowRefs,
  WorkflowRunSummary,
  WorkflowSettings
} from '../../shared/model/workflows.ts'
import { AGENT_KEY_RE, FINDING_SEVERITIES, MAX_WORKFLOW_INPUTS, MAX_WORKFLOW_NAME, PR_TRIGGER_EVENTS, START_AGENTS_LIMITS, TICKET_SEARCH_FAILED, type FindingSeverity } from '../../shared/model/workflows.ts'
import type { TicketStatusChoice } from '../../shared/plugins/tickets.ts'
import { describeCron, formatWall, validTimeZone } from '../../shared/cron.ts'
import { templateInputs } from '../../shared/quickButtonTemplate.ts'
import type { Task } from '../../shared/model/types.ts'
import type { GitWorktreeInfo } from '../../shared/types'
import { NODE_DEFS, anyTicketLabel, createWorktreeSource, idList, isNodeKind, startAgentsEntries, startAgentsKeys, ticketScopeOf, ticketSearchFilter, ticketTriggerStatuses, triggerNeedsWorktree, workFindingsSeverities } from '../../shared/workflows/registry.ts'
import { hasErrors, validateWorkflow } from '../../shared/workflows/validate.ts'
import { summaryRunState, ticketSearchProblem, type RunState } from '../../shared/workflows/runs.ts'
import { quickButtonListOf, type QuickButtonList } from '../../shared/workflows/quickButton.ts'
import { errorCode } from './v2/errors.ts'
import { localTimeZone } from './workflowGraph.ts'

// ---- Problems and rows ---------------------------------------------------------------------------

const problemCache = new WeakMap<Workflow, WorkflowProblem[]>()
/** Per refs object (useWorkflowRefs keeps one while the project's lists are unchanged), then per workflow */
const refsProblemCache = new WeakMap<WorkflowRefs, WeakMap<Workflow, WorkflowProblem[]>>()

/**
 * The stored workflow's problems; cached per workflow object, which the projection keeps while it is unchanged.
 * `refs` (W6a, workflowRefsOf over the project): the steps' quick buttons, session types and tags are checked too, as a save does.
 */
export function problemsOf(w: Workflow, refs?: WorkflowRefs): WorkflowProblem[] {
  let cache = problemCache
  if (refs) {
    let mine = refsProblemCache.get(refs)
    if (!mine) {
      mine = new WeakMap()
      refsProblemCache.set(refs, mine)
    }
    cache = mine
  }
  let found = cache.get(w)
  if (!found) {
    found = validateWorkflow(w, refs)
    cache.set(w, found)
  }
  return found
}

/**
 * It has an error: it cannot be enabled (the server stores it off). With `refs`, a missing quick button, session type or
 * tag counts, as a save checks them; without, only the graph's own errors, as starting a run checks (runBlocked)
 */
export const isInvalid = (w: Workflow, refs?: WorkflowRefs): boolean => hasErrors(problemsOf(w, refs))

/** By name (any case), then id */
export function sortWorkflows(list: readonly Workflow[] | undefined): Workflow[] {
  return [...(list ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id))
}

export function triggerOf(w: Pick<Workflow, 'nodes'>): WorkflowNode | undefined {
  return w.nodes.find((n) => isNodeKind(n.kind) && NODE_DEFS[n.kind].group === 'trigger')
}

/**
 * What starts it, for its row and head: "Manual" for Run by hand, else the trigger card's line ("Weekdays at 09:00", "PR: merged");
 * W7c: a ticket trigger for any ticket reads "Any ticket in <statuses>" (" · mine" when only the user's)
 */
export function triggerSummary(w: Pick<Workflow, 'nodes'>): string {
  const trigger = triggerOf(w)
  if (!trigger) return 'No trigger'
  if (trigger.kind === 'trigger.ticket' && ticketScopeOf(trigger.config) === 'any') return anyTicketLabel(trigger.config)
  return trigger.kind === 'trigger.manual' ? 'Manual' : nodeSummary(trigger) || NODE_DEFS[trigger.kind].label
}

/** The trigger lets a run go without a worktree */
export const allowsNoWorktree = (w: Pick<Workflow, 'nodes'>): boolean => triggerOf(w)?.config.allowNoWorktree === true

export const ACTIVE_STATUSES: readonly RunStatus[] = ['queued', 'running', 'waiting']
export const isActiveStatus = (s: RunStatus): boolean => ACTIVE_STATUSES.includes(s)

export function activeRunsOf(workflowId: string, active: readonly WorkflowRunSummary[] | undefined): WorkflowRunSummary[] {
  return (active ?? []).filter((r) => r.workflowId === workflowId)
}

/** A row's mark: how its runs stand */
export type RunMark = RunState | 'never'

export const RUN_MARK_WORDS: Record<RunMark, string> = {
  never: 'Not run yet',
  queued: 'Queued',
  running: 'Running now',
  waiting: 'Waiting',
  paused: 'Paused',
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

/**
 * A list row: an active run's state first (running, then waiting, then paused, then queued), else the last run's; `refs` as isInvalid's.
 * W7c: a ticket search failure takes the state's place while the workflow is on
 */
export function listRowState(w: Workflow, active: readonly WorkflowRunSummary[] | undefined, refs?: WorkflowRefs): WorkflowRowState {
  const mine = activeRunsOf(w.id, active)
  const going = (['running', 'waiting', 'paused', 'queued'] as const).find((s) => mine.some((r) => summaryRunState(r) === s))
  const mark: RunMark = going ?? w.lastRun?.status ?? 'never'
  // W7c: a failing ticket search shows while the workflow is on, runs going or not (it is why no new ones come)
  const state = ticketSearchProblem(w) ?? (!w.enabled && mine.length === 0 ? 'Off' : RUN_MARK_WORDS[mark])
  return { mark, line: `${triggerSummary(w)} · ${state}`, invalid: isInvalid(w, refs) }
}

/** The page's notice when the workflow it was on is not in the list: deleted elsewhere, or a stale id */
export const WORKFLOW_GONE = "That workflow isn't here any more"

export interface Selection {
  /** The workflow the detail shows: the chosen one, else the first row */
  selected: Workflow | undefined
  /** A workflow was chosen and is not in the list */
  missing: boolean
  /** What to tell the user about it; null when nothing is missing or this window deleted it */
  notice: string | null
}

/** The page's selection from its sorted rows and the store's choice; `deletedHere` holds the ids this window deleted (no notice for those) */
export function pickSelection(rows: readonly Workflow[], chosen: string | null, deletedHere: ReadonlySet<string> = new Set()): Selection {
  const found = chosen === null ? undefined : rows.find((w) => w.id === chosen)
  const missing = chosen !== null && !found
  return { selected: found ?? rows[0], missing, notice: missing && !deletedHere.has(chosen) ? WORKFLOW_GONE : null }
}

/** Why it can't be run now (the Run button's title); null when it can. References aren't checked: starting a run doesn't (W6a) */
export function runBlocked(w: Workflow): string | null {
  if (isInvalid(w)) return 'Fix the problems to run it'
  if (!w.enabled) return 'Turn it on to run it'
  return null
}

/**
 * What a worktree's "Run workflow ▸" offers (its "…" menu and the sidebar row's right-click): the Run by hand workflows that
 * can run, by name (an event trigger could only run a test there); none on a worktree with no branch (the server refuses it)
 */
export function workflowsForWorktree(list: readonly Workflow[] | undefined, worktree: { branch?: string }): Workflow[] {
  return worktree.branch ? sortWorkflows(list).filter((w) => triggerOf(w)?.kind === 'trigger.manual' && runBlocked(w) === null) : []
}

/**
 * 2c-1: whether a worktree row offers Run workflow: it has a branch and git still lists it; a worker server's row only
 * when home runs workflows on workers (workerWorkflows) and the worker is online
 */
export function canRunWorkflowsOn(
  info: { branch?: string | null; worker?: unknown; workerOffline?: boolean },
  missing: boolean,
  features: { workflows: boolean; workerWorkflows: boolean }
): boolean {
  if (!features.workflows || !info.branch || missing) return false
  return !info.worker || (features.workerWorkflows && info.workerOffline !== true)
}

/** Picking one there: with no inputs it starts at once, otherwise the Run dialog asks for them */
export function worktreeRunAction(w: Pick<Workflow, 'inputs'>): 'start' | 'dialog' {
  return w.inputs.length === 0 ? 'start' : 'dialog'
}

/** What a task's "Start with workflow…" offers (W3a): the workflows that start on a task and can run now, by name */
export function workflowsForTask(list: readonly Workflow[] | undefined): Workflow[] {
  return sortWorkflows(list).filter((w) => triggerOf(w)?.kind === 'trigger.task' && runBlocked(w) === null)
}

// ---- Drafts --------------------------------------------------------------------------------------

export const NEW_WORKFLOW_NAME = 'New workflow'

/** "+ New workflow": a Manual trigger wired into End (a trigger alone has an unconnected port, an error),
 * off: it runs only once its author turns it on, however the autosave grouped the edits before that */
export function newWorkflowDraft(): WorkflowInputDraft {
  return {
    name: NEW_WORKFLOW_NAME,
    enabled: false,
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
    settings: w.settings,
    ...(w.notes?.length ? { notes: w.notes } : {}),
    ...(w.frames?.length ? { frames: w.frames } : {})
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
  /** The workflow's default Decide provider */
  decideProvider?: DecideProviderSetting
  /** Approve each step (settings.stepApproval) */
  stepApproval?: boolean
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
  if (patch.decideProvider !== undefined) d.settings = { ...d.settings, decideProvider: patch.decideProvider }
  if (patch.stepApproval !== undefined) d.settings = { ...d.settings, stepApproval: patch.stepApproval }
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
  // The first error by name: the server's own checks (a quick button or session type the project no longer has) may
  // be ones this window's editor didn't show
  const errors = problems.filter((p) => p.severity === 'error')
  const first = `${errors[0].nodeId ? `${errors[0].nodeId}: ` : ''}${errors[0].message}`
  const which = ` (${first}${errors.length > 1 ? `, and ${errors.length - 1} more` : ''})`
  if (patch.enabled === true) return `Saved, but it stays off: fix the problems to enable it${which}`
  if (before.enabled && patch.enabled !== false) return `Saved. It has problems now, so it was turned off${which}`
  return null
}

export function nameError(text: string): string | null {
  const t = text.trim()
  if (t === '') return 'A workflow needs a name'
  if (t.length > MAX_WORKFLOW_NAME) return `At most ${MAX_WORKFLOW_NAME} characters`
  return null
}

/** Save's refusal shown inline: CONFLICT is another window (or an agent) saving it first, before this window had seen that save; the edit is kept, and saving it again goes over the newer version. Else undefined (the usual text). */
export function saveErrorText(err: unknown): string | undefined {
  return errorCode(err) === 'CONFLICT' ? 'It was changed elsewhere meanwhile: edit it again to save yours' : undefined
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

export const DECIDE_PROVIDER_OPTIONS: readonly { value: DecideProviderSetting; label: string; line: string }[] = [
  { value: 'auto', label: 'Auto', line: 'Jev when a TypeSafe key is set, otherwise an agent.' },
  { value: 'jev', label: 'Jev', line: 'TypeSafe’s decision model (Settings → Plugins → TypeSafe).' },
  { value: 'agent', label: 'Agent', line: 'A quick, one-off call to an agent that can answer decisions.' }
]

export const DECIDE_MODE_WORDS: Record<DecideMode, string> = { choice: 'choice', yesno: 'yes/no', score: 'score' }

// ---- The Settings tab's inputs editor ---------------------------------------------------------------

export const INPUT_TYPES: readonly { value: WorkflowInput['type']; label: string }[] = [
  { value: 'string', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'boolean', label: 'Yes/no' },
  { value: 'enum', label: 'Choice' }
]

/** An input as the editor holds it: a choice's options as typed (comma-separated), so typing a comma is not undone */
export interface InputRow {
  key: string
  label: string
  type: WorkflowInput['type']
  required: boolean
  optionsText: string
  /** A stored choice has a comma in it, which the comma-separated text would split; dropped once the choices are retyped */
  commaOption?: boolean
}

export function inputRowsFrom(inputs: readonly WorkflowInput[]): InputRow[] {
  return inputs.map((i) => ({
    key: i.key,
    label: i.label,
    type: i.type,
    required: i.required,
    optionsText: (i.options ?? []).join(', '),
    ...((i.options ?? []).some((o) => o.includes(',')) ? { commaOption: true } : {})
  }))
}

export const parseOptions = (text: string): string[] =>
  text
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o !== '')

/** The rows as the server stores inputs (same key order, so two lists compare as JSON) */
export function inputsFromRows(rows: readonly InputRow[]): WorkflowInput[] {
  return rows.map((r) => ({
    key: r.key.trim(),
    label: r.label.trim(),
    type: r.type,
    ...(r.type === 'enum' ? { options: parseOptions(r.optionsText) } : {}),
    required: r.required
  }))
}

const INPUT_KEY = /^[a-z][A-Za-z0-9_]{0,39}$/

/** Each row's problem, as the server would refuse the save (BAD_REQUEST); null where it is fine */
export function checkInputRows(rows: readonly InputRow[]): (string | null)[] {
  const keys = rows.map((r) => r.key.trim())
  return rows.map((r, i) => {
    const key = keys[i]
    if (!INPUT_KEY.test(key)) return 'Key: a lowercase letter, then letters, digits or _ (at most 40)'
    if (keys.indexOf(key) !== i) return `Key ${key} is used twice`
    const label = r.label.trim()
    if (label === '' || label.length > 80) return 'Label: 1–80 characters'
    if (r.type === 'enum') {
      if (r.commaOption) return "Choices: options can't contain commas"
      const options = parseOptions(r.optionsText)
      if (options.length < 1 || options.length > 50 || options.some((o) => o.length > 80) || new Set(options).size !== options.length) {
        return 'Choices: 1–50 different ones, separated by commas'
      }
    }
    return null
  })
}

/** "+ Add input" is offered: fewer than the server's 20 */
export const canAddInput = (rows: readonly InputRow[]): boolean => rows.length < MAX_WORKFLOW_INPUTS

/** The editor's problem as a whole (the server refuses more than 20 inputs); null when fine. Checked with checkInputRows before a save. */
export function inputsFormError(rows: readonly InputRow[]): string | null {
  return rows.length > MAX_WORKFLOW_INPUTS ? `At most ${MAX_WORKFLOW_INPUTS} inputs` : null
}

/** "+ Add input": the next free inputN */
export function newInputRow(rows: readonly InputRow[]): InputRow {
  const keys = new Set(rows.map((r) => r.key.trim()))
  let n = rows.length + 1
  while (keys.has(`input${n}`)) n++
  return { key: `input${n}`, label: `Input ${n}`, type: 'string', required: false, optionsText: '' }
}

/**
 * The inputs editor's row keys (React keys only, never saved): kept while the rows' count holds, a
 * new id for each row added at the end, the last ids dropped when rows go. A row removed from the
 * middle splices its id out first, so the rows after it keep theirs.
 */
export function syncRowIds(ids: readonly string[], count: number, fresh: () => string): string[] {
  if (ids.length === count) return ids as string[]
  if (ids.length > count) return ids.slice(0, count)
  const next = [...ids]
  while (next.length < count) next.push(fresh())
  return next
}

// ---- The Run dialog -------------------------------------------------------------------------------

/** The dialog's fields by input key, its start and its check: the shared rules (src/shared/workflows/runs.ts), which the phone's Run sheet uses too */
export { initialRunForm, runFormFrom, runInputsFrom, type RunForm } from '../../shared/workflows/runs.ts'

export interface WorktreeChoice {
  /** The row's worktree id (backend.workflows.run takes it) */
  worktreeId: string
  path: string
  label: string
}

/**
 * The worktrees a run can go on: those with a branch checked out (the server refuses the rest), by repository, main first, then branch;
 * the repository named when there are several; a worker row's label names its server (a worker's main checkout is on the default branch too)
 */
export function runWorktreeChoices(worktrees: readonly GitWorktreeInfo[], repositories: readonly { id: string; name: string }[]): WorktreeChoice[] {
  const several = repositories.length > 1
  const repoIndex = (id: string | undefined): number => {
    const i = repositories.findIndex((r) => r.id === id)
    return i < 0 ? repositories.length : i
  }
  return worktrees
    .filter((w) => w.branch && !w.prunable)
    .sort((a, b) => repoIndex(a.repoId) - repoIndex(b.repoId) || (a.isMain === b.isMain ? (a.branch ?? '').localeCompare(b.branch ?? '') : a.isMain ? -1 : 1))
    .map((w) => {
      const repo = repositories.find((r) => r.id === w.repoId)?.name
      const base = several && repo ? `${repo} · ${w.branch}` : (w.branch as string)
      return { worktreeId: w.worktreeId, path: w.path, label: w.worker ? `${base} · ${w.worker.name}` : base }
    })
}

/** The row the dialog starts on, by worktree id: the asked one, else the window's selected one, else the first; '' (none) without choices */
export function initialWorktree(choices: readonly WorktreeChoice[], asked: string | undefined, selected: string | undefined): string {
  for (const id of [asked, selected]) if (id && choices.some((c) => c.worktreeId === id)) return id
  return choices[0]?.worktreeId ?? ''
}

// ---- Event triggers (W3a) --------------------------------------------------------------------------

/** A PR trigger's events in words: the inspector's checkboxes, the card's summary, the run view's detail */
export const PR_EVENT_LABEL: Record<PrTriggerEvent, string> = {
  opened: 'opened',
  checksFailed: 'checks failed',
  checksPassed: 'checks passed',
  comments: 'new comments',
  conflict: 'merge conflict',
  merged: 'merged',
  closed: 'closed',
  approved: 'approved',
  changesRequested: 'changes requested'
}

/** A PR trigger's known events, in PR_TRIGGER_EVENTS' order */
export function prEventsOf(config: Record<string, unknown>): PrTriggerEvent[] {
  const events: unknown[] = Array.isArray(config.events) ? config.events : []
  return PR_TRIGGER_EVENTS.filter((e) => events.includes(e))
}

/** The review events (W3b): a server without workflowWrites refuses them */
const REVIEW_PR_EVENTS: readonly PrTriggerEvent[] = ['approved', 'changesRequested']

/** The opened event (W5): a server without workflowData refuses it */
const DATA_PR_EVENTS: readonly PrTriggerEvent[] = ['opened']

/**
 * The events a PR trigger's inspector offers, in PR_TRIGGER_EVENTS' order. The review events need `writes` (feature
 * workflowWrites), opened needs `data` (feature workflowData). An event its server lacks is offered only when already
 * stored, marked `needsNewer`, so it shows and can be unticked.
 */
export function prEventChoices(config: Record<string, unknown>, writes: boolean, data = false): { event: PrTriggerEvent; needsNewer: boolean }[] {
  const stored = prEventsOf(config)
  const gated = (e: PrTriggerEvent): boolean => (REVIEW_PR_EVENTS.includes(e) && !writes) || (DATA_PR_EVENTS.includes(e) && !data)
  return PR_TRIGGER_EVENTS.filter((e) => !gated(e) || stored.includes(e)).map((event) => ({ event, needsNewer: gated(event) }))
}

// ---- Set ticket status (W3b) --------------------------------------------------------------------------

/** What a Set ticket status inspector has: null while asking, the server's answer, or why the ask failed */
export type TicketStatusesView = TicketStatuses | { failed: string } | null

/** One option of the status select: `teams` (space-separated) are the teams that have it, for the smoke and a title */
export interface StatusOption {
  value: string
  label: string
  teams: string
}

/**
 * Whether the status select may ask the server now. `writes`: the window's workflowWrites feature; `welcomed`: a welcome has
 * arrived, so the server's capabilities are known. Only before the first welcome does the feature read false merely because
 * nothing is known yet (asking then would answer "update it"): wait, the select showing it is asking, until the welcome decides.
 * On a reconnect the previous capabilities stand until the new welcome replaces them.
 */
export function statusesAsk(writes: boolean, welcomed: boolean): 'ask' | 'wait' {
  return writes || welcomed ? 'ask' : 'wait'
}

/** The hint under a listed status select */
export const TICKET_STATUS_HINT = "Set in the ticket's own team; a team without a status of that name fails the step."

/**
 * The status select of a Set ticket status step. With a list: the statuses in the provider's order, each naming its teams when
 * only some teams have it, and a stored name the list lacks first, marked "(not found in <provider>)" (the answer's
 * `provider` is the plugin's name). Without one (asking, unsupported, failed): the stored name as it is, and why. An empty
 * stored name shows "Choose a status".
 */
export function statusSelect(view: TicketStatusesView, stored: string): { options: StatusOption[]; hint: string } {
  const listed = view && 'statuses' in view ? view : null
  const options: StatusOption[] = []
  if (stored === '') options.push({ value: '', label: 'Choose a status', teams: '' })
  else if (!listed) options.push({ value: stored, label: stored, teams: '' })
  else if (!listed.statuses.some((s) => s.name === stored)) options.push({ value: stored, label: `${stored} (not found in ${listed.provider})`, teams: '' })
  if (listed) {
    const every = teamCount(listed.statuses)
    for (const s of listed.statuses) options.push({ value: s.name, label: statusLabel(s, every), teams: s.teams.join(' ') })
  }
  return { options, hint: statusListHint(view) ?? TICKET_STATUS_HINT }
}

/** How many teams the provider's statuses come from */
const teamCount = (statuses: readonly TicketStatusChoice[]): number => new Set(statuses.flatMap((s) => s.teams)).size

/** A status as a select option or a checkbox reads: its name, with its teams when only some of the `every` teams have it */
function statusLabel(s: TicketStatusChoice, every: number): string {
  return s.teams.length > 0 && s.teams.length < every ? `${s.name} (${s.teams.join(', ')})` : s.name
}

/** Why a status list shows no statuses: asking, failed, unsupported, or a provider with none; null when it has some */
function statusListHint(view: TicketStatusesView): string | null {
  if (view === null) return 'Asking the server for the statuses…'
  if ('failed' in view) return `Couldn't list the statuses: ${view.failed}`
  if ('unsupported' in view) return view.unsupported
  return view.statuses.length === 0 ? `${view.provider} has no statuses` : null
}

// ---- Ticket status changed trigger (W3c) ------------------------------------------------------------------

/** The note under a ticket trigger's fields */
export const TICKET_TRIGGER_NOTE = 'Runs for worktrees with a linked ticket. Checked about once a minute.'

/**
 * A ticket trigger's status names in `to` or `from`, read as the server reads them (Task 3's ticketTriggerStatuses: trimmed,
 * each once, in order; anything that can't be a name left out), so the card, the inspector and the test event agree with
 * the router and checkTestTrigger
 */
export function ticketTriggerNames(config: Record<string, unknown>, key: 'to' | 'from'): string[] {
  return ticketTriggerStatuses(config)[key]
}

/**
 * A ticket trigger's `to` or `from` with one name ticked (added at the end) or unticked, built on its cleaned names
 * (ticketTriggerNames): a stored " Done " unticks as "Done", and a name the server can't take is dropped
 */
export function ticketTriggerNamesWith(config: Record<string, unknown>, key: 'to' | 'from', name: string, on: boolean): string[] {
  const names = ticketTriggerNames(config, key)
  if (!on) return names.filter((n) => n !== name)
  return names.includes(name) ? names : [...names, name]
}

/** One status checkbox of a ticket trigger's inspector: `teams` (space-separated) as the status select's options carry them */
export interface StatusCheck {
  name: string
  label: string
  teams: string
  checked: boolean
}

/**
 * A ticket trigger's status checkboxes (To, or From when it isn't any status). With a list: each ticked name the list lacks
 * first, marked "(not found in <provider>)", then the provider's statuses in its order with their team hints, ticked when
 * stored. Without one (asking, unsupported, failed): the ticked names as they are. `hint` says why there is no list; null
 * when there is one with statuses.
 */
export function statusChecks(view: TicketStatusesView, stored: readonly string[]): { checks: StatusCheck[]; hint: string | null } {
  const listed = view && 'statuses' in view ? view : null
  const checks: StatusCheck[] = []
  for (const name of stored) {
    if (!listed) checks.push({ name, label: name, teams: '', checked: true })
    else if (!listed.statuses.some((s) => s.name === name)) checks.push({ name, label: `${name} (not found in ${listed.provider})`, teams: '', checked: true })
  }
  if (listed) {
    const every = teamCount(listed.statuses)
    for (const s of listed.statuses) checks.push({ name: s.name, label: statusLabel(s, every), teams: s.teams.join(' '), checked: stored.includes(s.name) })
  }
  return { checks, hint: statusListHint(view) }
}

/**
 * The Run dialog's choices for a ticket trigger's test event: To from the trigger's `to`; From from its `from`, or, when it
 * starts from any status, the provider's statuses. The current pick stays first when the list lacks it (the sample's
 * "In Progress" with no list, a name since removed), so the select never shows another one as picked.
 */
export function ticketTestChoices(config: Record<string, unknown>, view: TicketStatusesView, form: Pick<TestEventForm, 'from' | 'to'>): { from: string[]; to: string[] } {
  const keep = (names: string[], picked: string): string[] => (picked === '' || names.includes(picked) ? names : [picked, ...names])
  const from = ticketTriggerNames(config, 'from')
  const listed = view && 'statuses' in view ? view.statuses.map((s) => s.name) : []
  return { to: keep(ticketTriggerNames(config, 'to'), form.to), from: keep(from.length > 0 ? from : listed, form.from) }
}

// ---- Ticket trigger for any ticket (W7c) ----------------------------------------------------------------

/** W7c: the Run dialog's Status choices for an any-ticket test event: the trigger's statuses, the current pick kept first when they lack it */
export function ticketAnyTestChoices(config: Record<string, unknown>, form: Pick<TestEventForm, 'ticket'>): string[] {
  const names = ticketSearchFilter(config).statuses
  const picked = form.ticket?.status ?? ''
  return picked === '' || names.includes(picked) ? names : [picked, ...names]
}

/** W7c: the note under an any-ticket trigger's fields */
export const TICKET_ANY_NOTE = 'Checked every minute. A ticket that enters one of these statuses starts a run with no worktree: add Create worktree to give it one.'

/**
 * W7c: a ticket trigger's scope switched (a setConfig patch). Any: the statuses come from To (cleaned), From goes, and
 * `provider` is the first that can search ('' when none can yet). Linked: To comes from the statuses, the search's
 * settings go
 */
export function ticketScopeChanged(c: Record<string, unknown>, scope: TicketScope, provider?: string): Record<string, unknown> {
  if (scope === 'any') return { scope: 'any', provider: provider ?? '', statuses: ticketTriggerStatuses(c).to, to: undefined, from: undefined }
  return { scope: undefined, provider: undefined, statuses: undefined, assignedToMe: undefined, to: ticketSearchFilter(c).statuses }
}

/**
 * W7c: the providers an any-ticket trigger may pick: those that can search, by their plugins' names. A stored one that
 * isn't among them stays at the end, marked: "(can't search tickets)" when it is on but can't, "(not on in this project)"
 * when the answer lacks it
 */
export function searchProviderChoices(providers: readonly TicketSearchProvider[], current: string): { id: string; label: string }[] {
  const out = providers.filter((p) => p.canSearch).map((p) => ({ id: p.id, label: p.name }))
  if (current === '' || out.some((p) => p.id === current)) return out
  const known = providers.find((p) => p.id === current)
  return [...out, { id: current, label: known ? `${known.name} (can't search tickets)` : `${current} (not on in this project)` }]
}

/** What an any-ticket trigger's inspector has from workflow.ticketSearchProviders: null while asking, the answer, or why the ask failed */
export type TicketSearchProvidersView = { providers: TicketSearchProvider[] } | { unsupported: string } | { failed: string } | null

/**
 * W7c: an any-ticket trigger's provider select: with an answer, searchProviderChoices and, when none can search, why; without
 * one (asking, unsupported, failed), the stored id as it is and why
 */
export function searchProviderSelect(view: TicketSearchProvidersView, stored: string): { options: { id: string; label: string }[]; hint: string | null } {
  if (view && 'providers' in view) {
    const options = searchProviderChoices(view.providers, stored)
    return { options, hint: view.providers.some((p) => p.canSearch) ? null : 'No ticket provider on in this project can search tickets' }
  }
  const options = stored === '' ? [] : [{ id: stored, label: stored }]
  if (view === null) return { options, hint: 'Asking the server for the ticket providers…' }
  return { options, hint: 'failed' in view ? `Couldn't list the ticket providers: ${view.failed}` : view.unsupported }
}

/** W7c: an any-ticket trigger's `statuses` with one name ticked (added at the end) or unticked, built on its cleaned names */
export function ticketAnyStatusesWith(config: Record<string, unknown>, name: string, on: boolean): string[] {
  const names = ticketSearchFilter(config).statuses
  if (!on) return names.filter((n) => n !== name)
  return names.includes(name) ? names : [...names, name]
}

/** A Schedule trigger's pinned worktree (a repository of the project and a branch, maybe still being typed); null: none */
export function schedulePin(config: Record<string, unknown>): { repoId: string; branch: string } | null {
  const w = config.worktree
  if (!w || typeof w !== 'object') return null
  const { repoId, branch } = w as Record<string, unknown>
  return typeof repoId === 'string' && repoId !== '' && typeof branch === 'string' ? { repoId, branch } : null
}

/** The time zones this browser knows (none where Intl can't list them) */
export function supportedTimeZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: 'timeZone') => string[] }
  try {
    return intl.supportedValuesOf?.('timeZone') ?? []
  } catch {
    return []
  }
}

/** A Schedule trigger's time zone list: the known ones, this computer's and the stored one (kept even when unknown, so the select shows it), sorted, once each */
export function timeZoneChoices(stored: string, local: string, supported: readonly string[]): string[] {
  return [...new Set([...supported, local, ...(stored ? [stored] : [])])].sort()
}

/** The branches checked out in the repository's worktrees (a schedule's pin suggestions), once each, sorted */
export function branchChoices(worktrees: readonly GitWorktreeInfo[], repoId: string): string[] {
  return [...new Set(worktrees.filter((w) => w.repoId === repoId && w.branch && !w.prunable).map((w) => w.branch as string))].sort()
}

/** Who or what started a run: the shared words (src/shared/workflows/runs.ts), which the phone's run view uses too */
export { startedByText, ticketSearchProblem } from '../../shared/workflows/runs.ts'

/** A time in the given zone ("2026-01-05 09:00"); in UTC, marked so, when this computer doesn't know the zone */
function wallOrUtc(ms: number, tz: string): string {
  try {
    return formatWall(ms, tz, true)
  } catch {
    return `${formatWall(ms, 'UTC', true)} UTC`
  }
}

/** What the event was (the run view, after "Started by …"): the slot, the PR event (with its failed checks or new comments), the task, the ticket's change (W7c: or the ticket that entered a status); null for a hand run */
export function triggerDetailText(trigger: RunTrigger, tz: string): string | null {
  switch (trigger.kind) {
    case 'schedule':
      return `the ${wallOrUtc(trigger.slot, tz)} slot`
    case 'pr': {
      const words = PR_EVENT_LABEL[trigger.event] ?? String(trigger.event)
      if (trigger.event === 'checksFailed' && trigger.checks.length > 0) return `${words}: ${trigger.checks.join(', ')}`
      if (trigger.event === 'comments') return `${trigger.comments} new comment${trigger.comments === 1 ? '' : 's'}`
      return words
    }
    case 'task':
      return `task “${trigger.task.title}”`
    case 'ticket':
      // W7c: the ticket that entered one of the trigger's statuses
      if (trigger.scope === 'any') return `Ticket ${trigger.ticket.id}${trigger.ticket.title ? ` “${trigger.ticket.title}”` : ''} entered ${trigger.ticket.status}`
      return `Ticket: ${trigger.from} → ${trigger.to}${trigger.byWorkflow ? ' (by a workflow)' : ''}`
    default:
      return null
  }
}

/** The time zone a scheduled workflow's times are read in: its trigger's, else this computer's */
export function scheduleTimeZone(w: Pick<Workflow, 'nodes'>): string {
  const tz = triggerOf(w)?.config.timeZone
  return typeof tz === 'string' && validTimeZone(tz) ? tz : localTimeZone()
}

/** The workflow page's "Next: …" (its schedule's next slot, in the schedule's time zone); null while off or with none computed */
export function nextRunText(w: Pick<Workflow, 'nodes' | 'enabled' | 'nextRunAt'>, tz: string = scheduleTimeZone(w)): string | null {
  return w.enabled && typeof w.nextRunAt === 'number' ? `Next: ${wallOrUtc(w.nextRunAt, tz)}` : null
}

/** The workflow page's line for the latest event that could not start a run; W7c: a ticket search failure reads as itself */
export function triggerProblemText(problem: { at: number; text: string }, tz: string): string {
  if (problem.text.startsWith(TICKET_SEARCH_FAILED)) return `Ticket search failed (${wallOrUtc(problem.at, tz)}): ${problem.text.slice(TICKET_SEARCH_FAILED.length)}`
  return `Last event didn't start a run (${wallOrUtc(problem.at, tz)}): ${problem.text}`
}

/** What the Run dialog asks for as the run's worktree: one picked (or none, where the trigger allows it), a schedule's pinned one, or none */
export type RunSubjectMode = { kind: 'pick'; allowNone: boolean } | { kind: 'pinned'; repoId: string; branch: string } | { kind: 'none' }

export function runSubjectMode(trigger: WorkflowNode | undefined): RunSubjectMode {
  if (trigger?.kind === 'trigger.schedule') {
    const pin = schedulePin(trigger.config)
    return pin ? { kind: 'pinned', repoId: pin.repoId, branch: pin.branch } : { kind: 'none' }
  }
  // The shared rule (the engine's): Run by hand per its setting, a PR event and a task always need one
  return { kind: 'pick', allowNone: trigger !== undefined && !triggerNeedsWorktree(trigger) }
}

/** The window's row of a schedule's pinned worktree; undefined while it isn't checked out (or is gone) */
export function pinnedWorktree(worktrees: readonly GitWorktreeInfo[], pin: { repoId: string; branch: string }): GitWorktreeInfo | undefined {
  const rows = worktrees.filter((w) => w.repoId === pin.repoId && w.branch === pin.branch && !w.prunable)
  return rows.find((w) => !w.worker) ?? rows[0]
}

/** The sample task's id in a test event (sampleTrigger's) */
export const SAMPLE_TASK_ID = 'sample'

/** The Run dialog's Test event fields, as typed; one shape for every kind (each kind reads its own) */
export interface TestEventForm {
  /** Schedule: the slot, a datetime-local value in this computer's time */
  slot: string
  /** PR event */
  event: PrTriggerEvent
  /** PR event, checks failed: the failed checks' names, comma-separated */
  checks: string
  /** PR event, new comments: how many, as typed */
  comments: string
  /** Task: SAMPLE_TASK_ID or one of the project's tasks */
  taskId: string
  title: string
  description: string
  /** Ticket: the status it changed from and to, and whether a workflow's Set ticket status made the change */
  from: string
  to: string
  byWorkflow: boolean
  /** W7c, an any-ticket trigger: the ticket that entered one of its statuses (title and url may be blank); absent for the others */
  ticket?: TestTicketForm
}

/** W7c: an any-ticket test event's ticket, as typed */
export interface TestTicketForm {
  id: string
  status: string
  title: string
  url: string
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** A time as a datetime-local value (this computer's time, to the minute) */
export function slotText(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** A datetime-local value as ms; NaN when it isn't one */
export function slotFromText(text: string): number {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text) ? new Date(text).getTime() : Number.NaN
}

/** The Test event's fields from the shared sample (sampleTrigger), each kind's own read where it has one */
export function testFormFrom(sample: Record<string, unknown>, now: number): TestEventForm {
  const task = sample.task && typeof sample.task === 'object' ? (sample.task as Record<string, unknown>) : {}
  // W7c: an any-ticket trigger's sample is a ticket
  const ticket = sample.ticket && typeof sample.ticket === 'object' ? (sample.ticket as Record<string, unknown>) : null
  const text = (v: unknown): string => (typeof v === 'string' ? v : '')
  return {
    ...(ticket ? { ticket: { id: text(ticket.id), status: text(ticket.status), title: text(ticket.title), url: text(ticket.url) } } : {}),
    slot: slotText(typeof sample.slot === 'number' ? sample.slot : now),
    event: PR_TRIGGER_EVENTS.find((e) => e === sample.event) ?? 'checksFailed',
    checks: Array.isArray(sample.checks) ? sample.checks.filter((c): c is string => typeof c === 'string').join(', ') : '',
    comments: typeof sample.comments === 'number' ? String(sample.comments) : '0',
    taskId: typeof task.id === 'string' ? task.id : SAMPLE_TASK_ID,
    title: typeof task.title === 'string' ? task.title : 'Sample task',
    description: typeof task.description === 'string' ? task.description : '',
    from: typeof sample.from === 'string' ? sample.from : 'In Progress',
    to: typeof sample.to === 'string' ? sample.to : '',
    byWorkflow: sample.byWorkflow === true
  }
}

/** Another PR event picked: checks failed brings a sample check, new comments one comment, unless already typed */
export function withTestEvent(form: TestEventForm, event: PrTriggerEvent): TestEventForm {
  return {
    ...form,
    event,
    ...(event === 'checksFailed' && form.checks.trim() === '' ? { checks: 'build' } : {}),
    ...(event === 'comments' && (form.comments.trim() === '' || form.comments.trim() === '0') ? { comments: '1' } : {})
  }
}

/** One of the project's tasks picked for the test event (undefined: back to the sample) */
export function testTaskPicked(form: TestEventForm, task: Pick<Task, 'id' | 'title' | 'details'> | undefined): TestEventForm {
  return task ? { ...form, taskId: task.id, title: task.title, description: task.details ?? '' } : { ...form, taskId: SAMPLE_TASK_ID, title: 'Sample task', description: '' }
}

/**
 * The test event's fields as `workflow.run` sends them (`trigger`), for the trigger (its kind, or the node: W7c, an
 * any-ticket trigger's event is the ticket that entered, read from its config); `branch` is the run's worktree's (a
 * task's branch). The shared checkTestTrigger checks the result before it is sent.
 */
export function testEventFrom(trigger: NodeKind | Pick<WorkflowNode, 'kind' | 'config'>, form: TestEventForm, branch: string): { fields: Record<string, unknown> } | { error: string } {
  const kind = typeof trigger === 'string' ? trigger : trigger.kind
  if (typeof trigger !== 'string' && kind === 'trigger.ticket' && ticketScopeOf(trigger.config) === 'any') return testTicketEventFrom(form.ticket)
  switch (kind) {
    case 'trigger.schedule': {
      const slot = slotFromText(form.slot)
      return Number.isFinite(slot) ? { fields: { slot } } : { error: 'Give the slot a date and time' }
    }
    case 'trigger.pr': {
      let comments = 0
      if (form.event === 'comments') {
        const t = form.comments.trim()
        if (!/^\d+$/.test(t)) return { error: 'New comments must be a whole number' }
        comments = Number(t)
      }
      return { fields: { event: form.event, checks: form.event === 'checksFailed' ? parseOptions(form.checks) : [], comments } }
    }
    case 'trigger.task': {
      const title = form.title.trim()
      if (title === '') return { error: 'The task needs a title' }
      return { fields: { task: { id: form.taskId, title, description: form.description, branch } } }
    }
    case 'trigger.ticket':
      if (form.to === '') return { error: 'Pick the status it changed to' }
      if (form.from === '') return { error: 'Pick the status it changed from' }
      return { fields: { from: form.from, to: form.to, byWorkflow: form.byWorkflow } }
    default:
      return { fields: {} }
  }
}

/** W7c: an any-ticket test event, `{ticket: {id, status, title?, url?}}`: the id trimmed, a blank title or link left out */
function testTicketEventFrom(t: TestTicketForm | undefined): { fields: Record<string, unknown> } | { error: string } {
  const id = t?.id.trim() ?? ''
  if (!t || id === '') return { error: 'Give the ticket an id' }
  if (t.status === '') return { error: 'Pick the status it entered' }
  const title = t.title.trim()
  const url = t.url.trim()
  return { fields: { ticket: { id, status: t.status, ...(title ? { title } : {}), ...(url ? { url } : {}) } } }
}

// ---- Step summaries (the canvas's cards) ----

const firstLine = (v: unknown, max = 80): string => {
  const line = typeof v === 'string' ? (v.split('\n')[0] ?? '') : ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** A comment's first non-blank line, trimmed, cut by code points to 40 (39 and an ellipsis); '' when it has none */
const commentSummary = (v: unknown, max = 40): string => {
  const line = typeof v === 'string' ? (v.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? '') : ''
  const points = Array.from(line)
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : line
}

// ---- Trek steps (W6a) ----

/** A Run quick button's where: 'new' (the default), 'global', 'step' or (W7c) 'globalTab' */
export const quickButtonWhereOf = (c: Record<string, unknown>): QuickButtonWhere =>
  c.where === 'global' || c.where === 'step' || c.where === 'globalTab' ? c.where : 'new'

/** The buttons in a list (the Global panel's or the worktree terminals'; quickButtonListOf picks a step's) */
export function quickButtonChoices(refs: WorkflowRefs | undefined, list: QuickButtonList): { id: string; label: string }[] {
  return ((list === 'global' ? refs?.globalQuickButtons : refs?.quickButtons) ?? []).map((b) => ({ id: b.id, label: b.label }))
}

/** The {INPUT} names of the button `buttonId` in the list, in order; [] when it isn't there */
export function quickButtonInputs(refs: WorkflowRefs | undefined, list: QuickButtonList, buttonId: unknown): string[] {
  const button = ((list === 'global' ? refs?.globalQuickButtons : refs?.quickButtons) ?? []).find((b) => b.id === buttonId)
  return button ? templateInputs(button.text) : []
}

/**
 * The inputs kept for the names `asked`, with `name` set to `value` when given; undefined when none is left (the key
 * goes). Own keys only, built with Object.fromEntries: an input named `__proto__` is a plain key that saves
 */
export function quickButtonInputsWith(inputs: unknown, asked: readonly string[], name?: string, value?: string): Record<string, string> | undefined {
  const old = inputs && typeof inputs === 'object' && !Array.isArray(inputs) ? (inputs as Record<string, unknown>) : {}
  const entries: [string, string][] = []
  for (const k of asked) {
    const v = k === name ? value : Object.prototype.hasOwnProperty.call(old, k) ? old[k] : undefined
    if (typeof v === 'string') entries.push([k, v])
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/** A button picked from `list`: its id, and the inputs it asks for that are already filled (the others go) */
export function quickButtonPicked(c: Record<string, unknown>, refs: WorkflowRefs | undefined, buttonId: string, list: QuickButtonList): Record<string, unknown> {
  return { buttonId, inputs: quickButtonInputsWith(c.inputs, quickButtonInputs(refs, list, buttonId)) }
}

/** The patch with its button cleared (with its inputs) when the step's list after it lacks the button */
function keepButtonIn(node: WorkflowNode, nodes: readonly WorkflowNode[], refs: WorkflowRefs | undefined, patch: Record<string, unknown>): Record<string, unknown> {
  const c = node.config ?? {}
  if (typeof c.buttonId !== 'string' || c.buttonId === '') return patch
  const list = quickButtonListOf(nodes, { ...node, config: { ...c, ...patch } })
  return quickButtonChoices(refs, list).some((b) => b.id === c.buttonId) ? patch : { ...patch, buttonId: '', inputs: undefined }
}

/**
 * Another where picked: a button that isn't in the list under the new place's tab is cleared (with its inputs); the
 * earlier step (and an agent of it, W7a) goes when leaving 'step', the tab title and agent choice (new tabs' only) when
 * going to it or to an open Global tab (W7c), whose own tab title goes when leaving it (only when the step has one)
 */
export function quickButtonWhereChanged(node: WorkflowNode, nodes: readonly WorkflowNode[], refs: WorkflowRefs | undefined, where: QuickButtonWhere): Record<string, unknown> {
  const c = node.config ?? {}
  // W7a: an agent of the step it ran in goes with that step
  const agent = Object.hasOwn(c, 'agent') ? { agent: undefined } : {}
  const tabTitle = Object.hasOwn(c, 'tabTitle') ? { tabTitle: undefined } : {}
  const patch: Record<string, unknown> =
    where === 'step'
      ? { where, title: undefined, llm: undefined, ...tabTitle }
      : where === 'globalTab'
        ? { where, from: undefined, ...agent, title: undefined, llm: undefined }
        : { where, from: undefined, ...agent, ...tabTitle }
  return keepButtonIn(node, nodes, refs, patch)
}

/**
 * Another earlier step picked (where 'step'): the button goes when it isn't under that step's tab (Global or worktree);
 * an agent it had goes too (W7a: it named an agent of the old step)
 */
export function quickButtonFromChanged(node: WorkflowNode, nodes: readonly WorkflowNode[], refs: WorkflowRefs | undefined, from: string): Record<string, unknown> {
  return keepButtonIn(node, nodes, refs, { from, ...(Object.hasOwn(node.config ?? {}, 'agent') ? { agent: undefined } : {}) })
}

/**
 * Start agent's Session type picked (a setConfig patch): '' ("None") takes the key away (undefined deletes it), never
 * '' or null, which the checker reports as "Choose a session type, or none"
 */
export function sessionTypePicked(value: string): { sessionTypeId: string | undefined } {
  return { sessionTypeId: value === '' ? undefined : value }
}

// ---- Start agents (W7a) ----

const agentsList = (c: Record<string, unknown>): unknown[] => (Array.isArray(c.agents) ? c.agents : [])
const agentRow = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** W7a: a new agent's key: agent<n>, the smallest n none of the step's agents has */
export function newAgentKey(c: Record<string, unknown>): string {
  const used = new Set(agentsList(c).map((a) => agentRow(a).key))
  for (let n = 1; ; n++) if (!used.has(`agent${n}`)) return `agent${n}`
}

/** W7a: the step's agents with one more (a new key, an empty prompt); the same at the most (START_AGENTS_LIMITS) */
export function agentAdded(c: Record<string, unknown>): { agents: unknown[] } {
  const list = agentsList(c)
  return list.length >= START_AGENTS_LIMITS[1] ? { agents: [...list] } : { agents: [...list, { key: newAgentKey(c), prompt: '' }] }
}

/** W7a: the step's agents without the one at `index`; the same at the least */
export function agentRemoved(c: Record<string, unknown>, index: number): { agents: unknown[] } {
  const list = agentsList(c)
  return list.length <= START_AGENTS_LIMITS[0] ? { agents: [...list] } : { agents: list.filter((_, i) => i !== index) }
}

/** W7a: the step's agents with `patch` merged into the one at `index` (an undefined value takes its key away; other keys kept) */
export function agentChanged(c: Record<string, unknown>, index: number, patch: Record<string, unknown>): { agents: unknown[] } {
  return {
    agents: agentsList(c).map((a, i) => {
      if (i !== index) return a
      const row: Record<string, unknown> = { ...agentRow(a), ...patch }
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete row[k]
      return row
    })
  }
}

/** W7a: why `key` can't be the key of the agent at `index` (the editor's Key field, before it commits); null when it can */
export function agentKeyProblem(c: Record<string, unknown>, index: number, key: string): string | null {
  if (key === '') return `Agent ${index + 1} has no key`
  if (!AGENT_KEY_RE.test(key)) return `"${key}" isn't a usable key: a lowercase letter, then lowercase letters, digits or _ (at most 24)`
  if (agentsList(c).some((a, i) => i !== index && agentRow(a).key === key)) return 'Another agent has this key'
  return null
}

/** W7a: the agents a step naming `from` can pick (its usable keys); null when `from` isn't a Start agents step */
export function agentChoices(nodes: readonly WorkflowNode[], from: string): string[] | null {
  const n = nodes.find((x) => x.id === from)
  return n?.kind === 'action.startAgents' ? startAgentsKeys(n.config ?? {}) : null
}

/** W7a: a Send prompt's earlier step picked: an `agent` it had goes (it named an agent of the old step) */
export function fromPicked(c: Record<string, unknown>, from: string): Record<string, unknown> {
  return { from, ...(Object.hasOwn(c, 'agent') ? { agent: undefined } : {}) }
}

/** A step ticked or unticked in a "from" list (Work through findings, Close sessions): listed once, in the order ticked */
export function idToggled(from: readonly string[], id: string, on: boolean): string[] {
  const rest = from.filter((x) => x !== id)
  return on ? [...rest, id] : rest
}

/** W7b: a severity ticked or unticked, kept in severity order */
export function severitiesToggled(list: readonly string[], severity: FindingSeverity, on: boolean): FindingSeverity[] {
  return FINDING_SEVERITIES.filter((s) => (s === severity ? on : list.includes(s)))
}

/** W7b: where the fixer runs picked: the other place's settings go (a new tab's type, title and agent; a step's tab and agent) */
export function workFindingsWherePicked(c: Record<string, unknown>, where: 'new' | 'step'): Record<string, unknown> {
  const drop = where === 'step' ? ['sessionTypeId', 'title', 'llm'] : ['stepFrom', 'agent']
  return { where, ...Object.fromEntries(drop.filter((k) => Object.hasOwn(c, k)).map((k) => [k, undefined])) }
}

/** W7b: "Critical, important from team in a new tab", "Minor from team, one in team's tab (franky)" */
function workFindingsSummary(c: Record<string, unknown>): string {
  const from = idList(c.from)
  if (from.length === 0) return 'No steps yet'
  const sev = workFindingsSeverities(c).join(', ')
  const what = sev ? `${sev.charAt(0).toUpperCase()}${sev.slice(1)}` : 'No severity'
  const stepFrom = typeof c.stepFrom === 'string' && c.stepFrom !== '' ? c.stepFrom : 'a step'
  const agent = typeof c.agent === 'string' && c.agent !== '' ? ` (${c.agent})` : ''
  const place = c.where === 'step' ? `in ${stepFrom}'s tab${agent}` : 'in a new tab'
  return firstLine(`${what} from ${from.join(', ')} ${place}`)
}

const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** A Custom tags chip clicked in `list`: on there, it goes; off, it is added there (at the end) and taken out of the other list */
export function customTagsToggled(c: Record<string, unknown>, list: 'add' | 'remove', id: string): { add: string[]; remove: string[] } {
  const other = list === 'add' ? 'remove' : 'add'
  const mine = idsOf(c[list])
  const next = mine.includes(id) ? mine.filter((x) => x !== id) : [...mine, id]
  const rest = idsOf(c[other]).filter((x) => !(x === id && !mine.includes(id)))
  return list === 'add' ? { add: next, remove: rest } : { add: rest, remove: next }
}

const nameOf = (list: ReadonlyArray<{ id: string; name: string }> | undefined, id: string): string => list?.find((t) => t.id === id)?.name ?? id

/** A Run quick button's line: "<button> in a new tab", W7c "<button> in Global tab “Claude”" (the button's label from the project; its id when unknown) */
function quickButtonSummary(n: WorkflowNode, refs: WorkflowRefs | undefined, missing: MissingRef, nodes: readonly WorkflowNode[]): string {
  const c: Record<string, unknown> = n.config ?? {}
  const id = typeof c.buttonId === 'string' ? c.buttonId : ''
  if (id === '') return 'No button yet'
  const where = quickButtonWhereOf(c)
  const choice = refs ? quickButtonChoices(refs, quickButtonListOf(nodes, n)).find((b) => b.id === id) : undefined
  const button = choice ? choice.label : refs && missing === 'notFound' ? `${id} (not found)` : id
  const from = typeof c.from === 'string' && c.from !== '' ? c.from : 'a step'
  const tab = typeof c.tabTitle === 'string' ? c.tabTitle.trim() : ''
  const place =
    where === 'global' ? 'in Global' : where === 'step' ? `in ${from}'s tab` : where === 'globalTab' ? (tab ? `in Global tab “${tab}”` : 'in an open Global tab') : 'in a new tab'
  return firstLine(`${button} ${place}`)
}

/** A Custom tags step's line: "+My Pr −Review" (names from the project; ids when unknown) */
function customTagsSummary(c: Record<string, unknown>, refs: WorkflowRefs | undefined): string {
  const parts = [...idsOf(c.add).map((id) => `+${nameOf(refs?.customTags, id)}`), ...idsOf(c.remove).map((id) => `−${nameOf(refs?.customTags, id)}`)]
  return parts.length > 0 ? firstLine(parts.join(' ')) : 'No tags yet'
}

/** A Start agent's line: its title or prompt, after its session type's name when it has one; " in Global" for a Global tab */
function startAgentSummary(c: Record<string, unknown>, refs: WorkflowRefs | undefined, missing: MissingRef): string {
  const what = firstLine(c.title) || firstLine(c.prompt)
  const place = c.where === 'global' ? ' in Global' : ''
  if (typeof c.sessionTypeId !== 'string' || c.sessionTypeId === '') return what ? firstLine(`${what}${place}`) : `No prompt yet${place}`
  const known = refs?.sessionTypes.find((t) => t.id === c.sessionTypeId)
  const type = known ? known.name : refs && missing === 'notFound' ? `${c.sessionTypeId} (not found)` : c.sessionTypeId
  return firstLine(`${what ? `${type}: ${what}` : type}${place}`)
}

/**
 * W7a: a Start agents' line: its agents' session type names (else their keys, "Agent <n>" without one, n its place in
 * `agents`); " in Global". A session type the project's lists lack reads as Start agent's does (`missing`); without the
 * lists, the agent's key
 */
function startAgentsSummary(c: Record<string, unknown>, refs: WorkflowRefs | undefined, missing: MissingRef): string {
  const entries = startAgentsEntries(c)
  if (entries.length === 0) return 'No agents yet'
  const names = entries.map(({ index, row: a }) => {
    const typeId = typeof a.sessionTypeId === 'string' && a.sessionTypeId !== '' ? a.sessionTypeId : undefined
    const type = typeId !== undefined ? refs?.sessionTypes.find((t) => t.id === typeId) : undefined
    if (type) return type.name
    if (typeId !== undefined && refs) return missing === 'notFound' ? `${typeId} (not found)` : typeId
    return a.key || `Agent ${index + 1}`
  })
  return firstLine(`${names.join(', ')}${c.where === 'global' ? ' in Global' : ''}`)
}

/** W6b: the inspector's lines under Promote and Return from primary (the renderer can't tell a repository's default branch) */
export const PROMOTE_HINT =
  "Waits until the main checkout is on the default branch (main or master) with no changes, then moves this run's branch there. The worktree folder is removed (its ignored files with it). What removing a worktree tears down by default (a dev stack, a VM) is torn down without asking; the step fails if something running wouldn't be torn down."
export const RETURN_HINT = "Moves the branch back into a new worktree; the main checkout goes back to the default branch. Only this run's sessions move with the branch; the others stay in the main checkout."

/** Stack slots: the inspector's lines under Start stack and Stop stack */
export const START_STACK_HINT =
  "Runs docker/stack/stack.sh up in the run's worktree once the project has a free slot: Settings → Worktrees → Max running dev stacks (none set: no limit). Runs wait in line, first come first served. A stack already up goes on at once. The run stops the stack when it ends, unless Keep running is on."
export const STOP_STACK_HINT = "Runs stack.sh down in the run's worktree: its containers go, its database stays. Frees its slot for the next run in line."

/** How a summary names a quick button or session type the project's lists lack: `(not found)` after its id (the editor), or its id alone (a run's snapshot) */
export type MissingRef = 'notFound' | 'id'

/**
 * A step's config in one line. `refs` (W6a, the project's lists): a quick button, session type or tag is named by its
 * label; without them, by its id. `missing`: how one the lists lack reads (tags always read as their id). `nodes`: the
 * graph's steps, for the list a Run quick button in an earlier step's tab names its button from (absent: the worktree list)
 */
export function nodeSummary(n: WorkflowNode, refs?: WorkflowRefs, missing: MissingRef = 'notFound', nodes: readonly WorkflowNode[] = []): string {
  const c: Record<string, unknown> = n.config ?? {}
  switch (n.kind) {
    case 'trigger.manual':
      return c.allowNoWorktree === true ? 'On a worktree, or none' : 'On a worktree'
    case 'trigger.schedule': {
      const pin = schedulePin(c)
      return `${describeCron(typeof c.cron === 'string' ? c.cron : '')}${pin && pin.branch ? ` on ${pin.branch}` : ''}`
    }
    case 'trigger.pr': {
      const events = prEventsOf(c)
      return events.length > 0 ? `PR: ${events.map((e) => PR_EVENT_LABEL[e]).join(', ')}` : 'PR: no events yet'
    }
    case 'trigger.task':
      return 'When a task starts'
    case 'trigger.ticket': {
      if (ticketScopeOf(c) === 'any') {
        // W7c: any ticket that enters one of the statuses
        const { statuses, assignedToMe } = ticketSearchFilter(c)
        return statuses.length === 0 ? 'Any ticket: no status yet' : firstLine(`Any ticket → ${statuses.join(', ')}${assignedToMe ? ' · mine' : ''}`)
      }
      const to = ticketTriggerNames(c, 'to')
      const from = ticketTriggerNames(c, 'from')
      if (to.length === 0) return 'Ticket: no status yet'
      return firstLine(`Ticket${from.length > 0 ? ` ${from.join(', ')}` : ''} → ${to.join(', ')}`)
    }
    case 'logic.if':
      return firstLine(c.condition) || 'No condition yet'
    case 'logic.end':
      return c.outcome === 'failed' ? 'Ends the run as failed' : 'Ends the run'
    case 'logic.wait':
      return typeof c.minutes === 'number' ? `${c.minutes} min` : 'No time set'
    case 'action.createWorktree':
      // W8: a pull request's branch, or a branch by name
      if (createWorktreeSource(c) === 'pr') return firstLine(c.pr) ? `PR ${firstLine(c.pr)}` : 'No pull request yet'
      return firstLine(c.branch) || 'No branch yet'
    case 'action.startAgent':
      return startAgentSummary(c, refs, missing)
    case 'action.startAgents':
      return startAgentsSummary(c, refs, missing)
    case 'action.workFindings':
      return workFindingsSummary(c)
    case 'action.closeSessions': {
      const from = idList(c.from)
      return from.length > 0 ? `Closes ${from.join(', ')}` : 'No steps yet'
    }
    case 'action.sendPrompt':
      return typeof c.from === 'string' && c.from ? `To ${c.from}: ${firstLine(c.prompt, 60)}` : 'No session yet'
    case 'action.shell':
      return firstLine(c.command) || 'No command yet'
    case 'action.setTag':
      return c.tag === null ? 'Clears the tag' : typeof c.tag === 'string' && c.tag ? c.tag : 'No tag yet'
    case 'action.setNote':
      return firstLine(c.note, 60) ? `${c.mode === 'append' ? 'Append' : 'Replace'}: ${firstLine(c.note, 60)}` : 'No note yet'
    case 'action.readTicket':
      return firstLine(c.ticket) ? `Read ${firstLine(c.ticket)}` : 'No ticket yet'
    case 'action.setTicket':
      return firstLine(c.ticket) || 'No ticket yet'
    case 'action.linkPr':
      return firstLine(c.url) || 'No link yet'
    case 'action.setTicketStatus':
      return typeof c.status === 'string' && c.status.trim() !== '' ? `Set ticket to ${firstLine(c.status, 60)}` : 'Set ticket status'
    case 'action.setTicketAssignee':
      return c.assignee === 'nobody' ? 'Unassign the ticket' : c.assignee === 'person' ? (firstLine(c.person, 60) ? `Assign to ${firstLine(c.person, 60)}` : 'No person yet') : 'Assign to me'
    case 'action.commentOnPr':
      return commentSummary(c.body) || 'Comment on PR'
    case 'action.quickButton':
      return quickButtonSummary(n, refs, missing, nodes)
    case 'action.customTags':
      return customTagsSummary(c, refs)
    case 'action.speak':
      return firstLine(c.text) || 'Nothing to say yet'
    case 'action.runWorkflow': {
      const id = typeof c.workflowId === 'string' ? c.workflowId : ''
      if (id === '') return 'No workflow yet'
      const name = refs?.workflows?.find((w) => w.id === id)?.name
      return `${name ? `Runs ${name}` : "Runs a workflow that's gone"}${c.wait === true ? ' · waits' : ''}`
    }
    case 'action.promote': {
      const t = c.timeoutMinutes
      const minutes = typeof t === 'number' && Number.isInteger(t) && t >= 1 && t <= 1440 ? t : 60
      return `Waits up to ${minutes} minute${minutes === 1 ? '' : 's'} for the main checkout`
    }
    case 'action.returnFromPrimary':
      return 'Back into a worktree'
    case 'action.startStack': {
      const t = c.timeoutMinutes
      const minutes = typeof t === 'number' && Number.isInteger(t) && t >= 1 && t <= 1440 ? t : 60
      return `Waits up to ${minutes} minute${minutes === 1 ? '' : 's'} for a slot${c.keepRunning === true ? ' · keeps running' : ''}`
    }
    case 'action.stopStack':
      return 'Stops the dev stack'
    case 'decide.ask': {
      const mode = c.mode === 'yesno' || c.mode === 'score' ? c.mode : 'choice'
      return `${DECIDE_MODE_WORDS[mode]} · ${firstLine(c.question, 60) || 'No question yet'}`
    }
    case 'decide.request':
      return `Asks you · ${firstLine(c.question, 60) || 'No question yet'}`
    default:
      return ''
  }
}
