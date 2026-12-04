// The Workflows page's pure helpers (PROTOCOL.md, "Workflows"): its rows, the drafts it saves, the
// Settings tab's inputs editor, the Run dialog's form and the canvas's step summaries. A workflow's
// problems come from the shared validateWorkflow, the server's own check, so the two always agree.
import type {
  DecideMode,
  DecideProviderSetting,
  PrTriggerEvent,
  RunBy,
  RunStatus,
  RunTrigger,
  Workflow,
  WorkflowInput,
  WorkflowInputDraft,
  WorkflowNode,
  WorkflowProblem,
  WorkflowRun,
  WorkflowRunSummary,
  WorkflowSettings
} from '../../shared/model/workflows.ts'
import { MAX_RUN_INPUT_TEXT, MAX_WORKFLOW_INPUTS, MAX_WORKFLOW_NAME, PR_TRIGGER_EVENTS } from '../../shared/model/workflows.ts'
import { describeCron, formatWall } from '../../shared/cron.ts'
import type { GitWorktreeInfo } from '../../shared/types'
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

/** What starts it, for its row and head: "Manual" for Run by hand, else the trigger card's line ("Weekdays at 09:00", "PR: merged") */
export function triggerSummary(w: Pick<Workflow, 'nodes'>): string {
  const trigger = triggerOf(w)
  if (!trigger) return 'No trigger'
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
  /** The workflow's default Decide provider */
  decideProvider?: DecideProviderSetting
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

/** The dialog's fields by input key: text as typed (a number's too), yes/no as a boolean */
export type RunForm = Record<string, string | boolean>

/** A plain decimal: sign, digits, fraction, exponent (Number() would also take 0x10, 0b11, Infinity) */
const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/

export function initialRunForm(defs: readonly WorkflowInput[]): RunForm {
  return Object.fromEntries(defs.map((d) => [d.key, d.type === 'boolean' ? false : '']))
}

/**
 * The form as the run's inputs, typed the way the server checks them (checkRunInputs is strict): text
 * as typed, a number as a number, yes/no as true/false (always sent: a checkbox has no "not given"),
 * a choice as its option. An empty field is not sent. `errors` by key, in the server's words with
 * the field's label.
 */
export function runInputsFrom(form: RunForm, defs: readonly WorkflowInput[]): { inputs: Record<string, unknown>; errors: Record<string, string> } {
  const inputs: Record<string, unknown> = {}
  const errors: Record<string, string> = {}
  for (const d of defs) {
    const raw = form[d.key]
    if (d.type === 'boolean') {
      inputs[d.key] = raw === true
      continue
    }
    const text = typeof raw === 'string' ? raw : ''
    if ((d.type === 'number' ? text.trim() : text) === '') {
      if (d.required) errors[d.key] = `${d.label} is required`
      continue
    }
    if (d.type === 'string') {
      if (text.length > MAX_RUN_INPUT_TEXT) errors[d.key] = `${d.label} is too long (at most ${MAX_RUN_INPUT_TEXT} characters)`
      else inputs[d.key] = text
    } else if (d.type === 'number') {
      const t = text.trim()
      const n = Number(t)
      if (PLAIN_NUMBER.test(t) && Number.isFinite(n)) inputs[d.key] = n
      else errors[d.key] = `${d.label} must be a number`
    } else if ((d.options ?? []).includes(text)) {
      inputs[d.key] = text
    } else {
      errors[d.key] = `${d.label} must be one of ${(d.options ?? []).join(', ')}`
    }
  }
  return { inputs, errors }
}

export interface WorktreeChoice {
  /** The window's row (backend.workflows.run takes it) */
  path: string
  label: string
}

/** The worktrees a run can go on: those with a branch checked out (the server refuses the rest), by repository, main first, then branch; the repository named when there are several */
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
      return { path: w.path, label: several && repo ? `${repo} · ${w.branch}` : (w.branch as string) }
    })
}

/** The worktree the dialog starts on: the asked one, else the window's selected one, else the first; '' (none) without choices */
export function initialWorktree(choices: readonly WorktreeChoice[], asked: string | undefined, selected: string | undefined): string {
  for (const p of [asked, selected]) if (p && choices.some((c) => c.path === p)) return p
  return choices[0]?.path ?? ''
}

// ---- Event triggers (W3a) --------------------------------------------------------------------------

/** A PR trigger's events in words: the inspector's checkboxes, the card's summary, the run view's detail */
export const PR_EVENT_LABEL: Record<PrTriggerEvent, string> = {
  checksFailed: 'checks failed',
  checksPassed: 'checks passed',
  comments: 'new comments',
  conflict: 'merge conflict',
  merged: 'merged',
  closed: 'closed'
}

/** A PR trigger's known events, in PR_TRIGGER_EVENTS' order */
export function prEventsOf(config: Record<string, unknown>): PrTriggerEvent[] {
  const events: unknown[] = Array.isArray(config.events) ? config.events : []
  return PR_TRIGGER_EVENTS.filter((e) => events.includes(e))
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

const STARTED_BY: Record<RunBy, string> = {
  user: 'Started by you',
  mcp: 'Started by an agent',
  trek: 'Started by Trek',
  schedule: 'Started by its schedule',
  pr: 'Started by a PR event',
  task: 'Started from a task'
}

/** Who or what started a run, " (test)" for a hand run with a test event: a summary's `by`/`test`, or a full run's trigger */
export function startedByText(r: Pick<WorkflowRunSummary, 'by' | 'test'> | Pick<WorkflowRun, 'trigger'>): string {
  const by = 'trigger' in r ? r.trigger.by : r.by
  // Runs stored before W3a have no trigger.test: only `true` is a test
  const test = 'trigger' in r ? r.trigger.test === true : r.test === true
  return `${STARTED_BY[by] ?? `Started by ${String(by)}`}${test ? ' (test)' : ''}`
}

/** A time in the given zone ("2026-01-05 09:00"); in UTC, marked so, when this computer doesn't know the zone */
function wallOrUtc(ms: number, tz: string): string {
  try {
    return formatWall(ms, tz, true)
  } catch {
    return `${formatWall(ms, 'UTC', true)} UTC`
  }
}

/** What the event was (the run view, after "Started by …"): the slot, the PR event (with its failed checks or new comments), the task; null for a hand run */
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
    default:
      return null
  }
}

// ---- Step summaries (the canvas's cards) ----

const firstLine = (v: unknown, max = 80): string => {
  const line = typeof v === 'string' ? (v.split('\n')[0] ?? '') : ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** A step's config in one line */
export function nodeSummary(n: WorkflowNode): string {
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
    case 'logic.if':
      return firstLine(c.condition) || 'No condition yet'
    case 'logic.end':
      return c.outcome === 'failed' ? 'Ends the run as failed' : 'Ends the run'
    case 'logic.wait':
      return typeof c.minutes === 'number' ? `${c.minutes} min` : 'No time set'
    case 'action.createWorktree':
      return firstLine(c.branch) || 'No branch yet'
    case 'action.startAgent':
      return firstLine(c.title) || firstLine(c.prompt) || 'No prompt yet'
    case 'action.sendPrompt':
      return typeof c.from === 'string' && c.from ? `To ${c.from}: ${firstLine(c.prompt, 60)}` : 'No session yet'
    case 'action.shell':
      return firstLine(c.command) || 'No command yet'
    case 'action.setTag':
      return c.tag === null ? 'Clears the tag' : typeof c.tag === 'string' && c.tag ? c.tag : 'No tag yet'
    case 'action.setNote':
      return firstLine(c.note, 60) ? `${c.mode === 'append' ? 'Append' : 'Replace'}: ${firstLine(c.note, 60)}` : 'No note yet'
    case 'action.setTicket':
      return firstLine(c.ticket) || 'No ticket yet'
    case 'action.linkPr':
      return firstLine(c.url) || 'No link yet'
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
