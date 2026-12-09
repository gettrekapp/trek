// The node kinds a workflow is built from (PROTOCOL.md, "Workflows"): one definition each, read by
// the server's engine and validation and by the canvas, so the two always agree.
import type { DecideOption, NodeKind, PrTriggerEvent, PropertyType, RequestOption, TriggerKind, WorkflowNode, WorkflowProblem } from '../model/workflows.ts'
import {
  AGENT_KEY_RE, AGENT_WHERE, DECIDE_KEY_RE, DECIDE_LIMITS, DECIDE_RESERVED_KEYS, FINDING_SEVERITIES, MAX_DECIDE_STATE, MAX_PR_COMMENT, MAX_REQUEST_LABEL, MAX_TICKET_ASSIGNEE, MAX_TICKET_STATUS, MAX_TICKET_TRIGGER_STATUSES,
  PR_TRIGGER_EVENTS, QUICK_BUTTON_WHERE, REQUEST_LIMITS, REQUEST_RESERVED_KEYS, REQUEST_TIMEOUT_LIMITS, RUN_WORKFLOW_STATUSES, START_AGENTS_LIMITS, TICKET_ASSIGNEE_TO, TRIGGER_KINDS,
  WORK_FINDINGS_DEFAULT_SEVERITIES, WORK_FINDINGS_WHERE
} from '../model/workflows.ts'
import { minGapOk, nextSlot, parseCron, validTimeZone, type CronSpec } from '../cron.ts'
import { T, TICKET_READ_OUTPUTS, ticketScopeOf } from './properties.ts'
import { FINDINGS_TYPE } from './findings.ts'
import { parseRequires } from '../serverLabels.ts'

export { ticketScopeOf } from './properties.ts'

export type NodeGroup = 'trigger' | 'action' | 'logic' | 'decide'

export interface ExpressionField {
  field: string
  kind: 'expr' | 'template' | 'shell'
  text: string
}

export interface NodeDef {
  kind: NodeKind
  group: NodeGroup
  label: string
  /** Its output ports, before onError's `error` */
  ports(config: Record<string, unknown>): string[]
  /** Ports that may be left unconnected (Decide's low_confidence); the rest must be wired */
  optionalPorts?(config: Record<string, unknown>): string[]
  /** Its outputs' types, read as steps.<id>.<name> by later nodes */
  outputs(config: Record<string, unknown>): Record<string, PropertyType>
  /** Problems in the config's own values (not its expressions' types) */
  check(config: Record<string, unknown>): WorkflowProblem[]
  /** The config's expression and template fields */
  expressions(config: Record<string, unknown>): ExpressionField[]
  /** Whether a step needs the run's worktree; a function when it depends on the config (W6a: Run quick button's where). Read it with needsWorktreeOf */
  needsWorktree: boolean | ((config: Record<string, unknown>) => boolean)
  /** Acts on something outside the run: never run twice after a restart */
  sideEffects: boolean
  waits(config: Record<string, unknown>): boolean
  /** Makes a worktree the run's subject */
  setsSubject?: boolean
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const problem = (field: string, message: string): WorkflowProblem => ({ severity: 'error', field, message })
const required = (config: Record<string, unknown>, field: string, label: string): WorkflowProblem[] =>
  str(config[field]).trim() === '' ? [problem(field, `${label} is empty`)] : []
const wholeIn = (config: Record<string, unknown>, field: string, label: string, min: number, max: number, optional: boolean): WorkflowProblem[] => {
  const v = config[field]
  if (optional && v === undefined) return []
  return Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? [] : [problem(field, `${label} must be a whole number from ${min} to ${max}`)]
}
const oneOf = (config: Record<string, unknown>, field: string, label: string, values: readonly string[], optional: boolean): WorkflowProblem[] =>
  (optional && config[field] === undefined) || values.includes(config[field] as string) ? [] : [problem(field, `${label} must be one of ${values.join(', ')}`)]
/** Reuse: Start agent / Start agents' `reuse` is yes or no when given */
const reuseField = (config: Record<string, unknown>): WorkflowProblem[] =>
  config.reuse === undefined || typeof config.reuse === 'boolean' ? [] : [problem('reuse', 'Reuse sessions must be yes or no')]
/** The strings in a list (a non-list: none) */
export const idList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const template = (config: Record<string, unknown>, ...fields: string[]): ExpressionField[] =>
  fields.filter((f) => typeof config[f] === 'string').map((f) => ({ field: f, kind: 'template' as const, text: config[f] as string }))
const SESSION_STATUS = T.enumOf(['started', 'done', 'complete', 'exited', 'timeout'])
/** W7a: one Start agents agent's outputs */
const AGENT_OUTPUT = T.object({ sessionId: T.string, status: SESSION_STATUS })

/** W8: what Create worktree checks out: a branch by name (created when it doesn't exist) or a pull request's branch */
export const CREATE_WORKTREE_SOURCES = ['branch', 'pr'] as const
export const CREATE_WORKTREE_PR_HOME_ONLY = "Create worktree from a pull request isn't available on worker servers yet (set Server to Home)"
export const createWorktreeSource = (c: Record<string, unknown>): 'branch' | 'pr' => (c.source === 'pr' ? 'pr' : 'branch')
/** 2c-1: Create worktree's Server: home, auto or a worker's id (an unknown worker is the step's error when it runs) */
const serverField = (c: Record<string, unknown>): WorkflowProblem[] => {
  const v = c.server
  if (v === undefined || v === '') return []
  return typeof v === 'string' && v.length <= 64 ? [] : [problem('server', 'Server must be home, auto or a worker')]
}
/** 2c-1: Create worktree's Needs labels, as worktree.create's requires */
const requiresField = (c: Record<string, unknown>): WorkflowProblem[] => {
  if (c.requires === undefined) return []
  const r = parseRequires(c.requires)
  return r.error ? [problem('requires', `Needs labels: ${r.error}`)] : []
}

const prHomeOnly = (c: Record<string, unknown>): WorkflowProblem[] => {
  const requires = Array.isArray(c.requires) && c.requires.length > 0
  if (typeof c.server === 'string' && c.server !== '' && c.server !== 'home') return [problem('server', CREATE_WORKTREE_PR_HOME_ONLY)]
  return requires ? [problem('requires', CREATE_WORKTREE_PR_HOME_ONLY)] : []
}

const none = (): Record<string, PropertyType> => ({})
const next = (): string[] => ['next']
const never = (): boolean => false
const noExpr = (): ExpressionField[] => []
export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** W7a: one agent of a Start agents step, read leniently (startAgentsRows) */
export interface StartAgentsRow {
  key: string
  /** As stored (the check reports a blank or non-text one) */
  sessionTypeId?: unknown
  prompt: string
  title?: string
  llm?: unknown
}

/**
 * W7a: a Start agents step's agents with their index in `config.agents` (what a problem's or template's field
 * `agents.<index>.*` names), read leniently: objects only, a missing key or prompt as '', a non-text title dropped
 */
export function startAgentsEntries(config: Record<string, unknown>): Array<{ index: number; row: StartAgentsRow }> {
  if (!Array.isArray(config.agents)) return []
  const out: Array<{ index: number; row: StartAgentsRow }> = []
  config.agents.forEach((a: unknown, index: number) => {
    if (!isObject(a)) return
    out.push({
      index,
      row: {
        key: str(a.key),
        ...(a.sessionTypeId !== undefined ? { sessionTypeId: a.sessionTypeId } : {}),
        prompt: str(a.prompt),
        ...(typeof a.title === 'string' ? { title: a.title } : {}),
        ...(a.llm !== undefined ? { llm: a.llm } : {})
      }
    })
  })
  return out
}

/** W7a: a Start agents step's agents, read leniently (startAgentsEntries without their indexes) */
export function startAgentsRows(config: Record<string, unknown>): StartAgentsRow[] {
  return startAgentsEntries(config).map((e) => e.row)
}

/** W7a: the keys a later step can name (and `steps.<id>.agents.*`): usable ones, each once, in order */
export function startAgentsKeys(config: Record<string, unknown>): string[] {
  const keys = startAgentsRows(config).map((a) => a.key)
  return keys.filter((k, i) => AGENT_KEY_RE.test(k) && keys.indexOf(k) === i)
}

/** W7a: Start agents' own values: 2–6 agents, each with a usable key used once and a prompt or a session type; where; timeout */
function checkStartAgents(c: Record<string, unknown>): WorkflowProblem[] {
  const problems: WorkflowProblem[] = []
  const [min, max] = START_AGENTS_LIMITS
  const raw = c.agents
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) problems.push(problem('agents', `Start agents needs ${min} to ${max} agents`))
  // Each problem names the agent's own index in `agents` (a non-object one too), as the editor's rows do
  if (Array.isArray(raw)) raw.forEach((a: unknown, i: number) => { if (!isObject(a)) problems.push(problem(`agents.${i}`, 'Each agent needs a key and a prompt or session type')) })
  const entries = startAgentsEntries(c)
  const keys = entries.map((e) => e.row.key)
  entries.forEach(({ index: i, row: a }, n) => {
    const field = (name: string): string => `agents.${i}.${name}`
    const who = a.key !== '' ? a.key : `Agent ${i + 1}`
    if (a.key === '') problems.push(problem(field('key'), `Agent ${i + 1} has no key`))
    else if (!AGENT_KEY_RE.test(a.key)) problems.push(problem(field('key'), `"${a.key}" isn't a usable key: a lowercase letter, then lowercase letters, digits or _ (at most 24)`))
    else if (keys.indexOf(a.key) !== n) problems.push(problem(field('key'), `"${a.key}" is used twice`))
    // As Start agent (W6a): with a session type the prompt may be empty (the type's first message is sent)
    if (a.sessionTypeId === undefined) {
      if (a.prompt.trim() === '') problems.push(problem(field('prompt'), `${who}: Prompt is empty`))
    } else if (typeof a.sessionTypeId !== 'string' || a.sessionTypeId.trim() === '') {
      problems.push(problem(field('sessionTypeId'), `${who}: choose a session type, or none`))
    }
  })
  problems.push(...oneOf(c, 'where', 'Where', AGENT_WHERE, true), ...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 1440, true))
  return problems
}

/** W7a: a Send prompt's or Run quick button's `agent`, when given, is text (validate.ts checks it names an agent) */
const agentField = (c: Record<string, unknown>): WorkflowProblem[] =>
  c.agent === undefined || typeof c.agent === 'string' ? [] : [problem('agent', "Agent must be an agent's key")]

/** A PR trigger's events, read leniently: known ones only, each once, in order */
export function prTriggerEvents(config: Record<string, unknown>): PrTriggerEvent[] {
  if (!Array.isArray(config.events)) return []
  const known = config.events.filter((e): e is PrTriggerEvent => (PR_TRIGGER_EVENTS as readonly unknown[]).includes(e))
  return [...new Set(known)]
}

// The schedule's scans (a year of days, a week of slots) take up to ~10 ms, and the canvas checks the
// whole workflow on every keystroke: their verdict is remembered per cron line and time zone for an hour
const CADENCE_TTL_MS = 60 * 60 * 1000
const CADENCE_MAX = 64
const cadences = new Map<string, { at: number; verdict: 'ok' | 'never' | 'tooOften' }>()
/** How many times the schedule check has scanned (a cache miss); read by tests only */
export const scheduleScans = { count: 0 }

function scheduleCadence(cron: string, spec: CronSpec, tz: string): 'ok' | 'never' | 'tooOften' {
  const now = Date.now()
  const key = `${tz}\n${cron}`
  const known = cadences.get(key)
  if (known && now - known.at >= 0 && now - known.at < CADENCE_TTL_MS) return known.verdict
  scheduleScans.count++
  const verdict = nextSlot(spec, tz, now) === undefined ? 'never' : minGapOk(spec, tz, now) ? 'ok' : 'tooOften'
  cadences.delete(key)
  if (cadences.size >= CADENCE_MAX) cadences.delete(cadences.keys().next().value as string)
  cadences.set(key, { at: now, verdict })
  return verdict
}

function checkSchedule(c: Record<string, unknown>): WorkflowProblem[] {
  const problems: WorkflowProblem[] = []
  let spec: CronSpec | undefined
  try {
    spec = parseCron(str(c.cron))
  } catch (err) {
    problems.push(problem('cron', `Not a schedule: ${err instanceof Error ? err.message : String(err)}`))
  }
  const tz = str(c.timeZone)
  const tzOk = validTimeZone(tz)
  if (!tzOk) problems.push(problem('timeZone', tz === '' ? 'Pick a time zone' : `${tz} isn't a time zone`))
  if (spec && tzOk) {
    const cadence = scheduleCadence(str(c.cron), spec, tz)
    if (cadence === 'never') problems.push(problem('cron', 'Never runs: no date matches it'))
    else if (cadence === 'tooOften') problems.push(problem('cron', 'Runs at most every 5 minutes'))
  }
  // The pin's repository is checked when the schedule fires (the router refuses a pin whose worktree is gone)
  const pin = c.worktree
  if (pin !== undefined && !(isObject(pin) && str(pin.repoId) !== '' && str(pin.branch).trim() !== '')) {
    problems.push(problem('worktree', 'Pick a repository and a branch, or no worktree'))
  }
  return problems
}

function checkPrTrigger(c: Record<string, unknown>): WorkflowProblem[] {
  const events = c.events
  if (!Array.isArray(events) || events.length === 0) return [problem('events', 'Pick at least one event')]
  const problems: WorkflowProblem[] = []
  for (const e of new Set(events)) {
    if (!(PR_TRIGGER_EVENTS as readonly unknown[]).includes(e)) problems.push(problem('events', `${String(e)} isn't a PR event`))
    else if (events.filter((x) => x === e).length > 1) problems.push(problem('events', `${String(e)} is picked twice`))
  }
  return problems
}

/** Characters, not UTF-16 units: what a person counts */
const chars = (text: string): number => Array.from(text).length

/** A Set ticket status step's status (W3b): a name from the provider's list, never a template */
function checkTicketStatus(c: Record<string, unknown>): WorkflowProblem[] {
  const status = str(c.status).trim()
  if (status === '') return [problem('status', 'Status is empty')]
  if (chars(status) > MAX_TICKET_STATUS) return [problem('status', `Status is longer than ${MAX_TICKET_STATUS} characters`)]
  if (status.includes('{{')) return [problem('status', 'Status is a name from the list, not a template')]
  return []
}

/** Set ticket assignee: who (me, nobody or person), and with person a name or email (a template) */
function checkTicketAssignee(c: Record<string, unknown>): WorkflowProblem[] {
  const who = oneOf(c, 'assignee', 'Assign to', TICKET_ASSIGNEE_TO, false)
  if (who.length || c.assignee !== 'person') return who
  const person = str(c.person).trim()
  if (person === '') return [problem('person', 'Person is empty')]
  if (chars(person) > MAX_TICKET_ASSIGNEE) return [problem('person', `Person is longer than ${MAX_TICKET_ASSIGNEE} characters`)]
  return []
}

/** Control and formatting characters (validate.ts's test-event rule): a status name with one can't be test-run */
const STATUS_CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/

/**
 * A ticket trigger's status names in one list (W3c), read leniently: trimmed text only, none empty, too long,
 * a template or with control characters, each once, in order
 */
function ticketStatusNames(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  const names = v.filter((x): x is string => typeof x === 'string').map((x) => x.trim())
  return [...new Set(names.filter((x) => x !== '' && chars(x) <= MAX_TICKET_STATUS && !x.includes('{{') && !STATUS_CONTROL_CHARS.test(x)))]
}

/** A ticket trigger's To and From names (W3c), read leniently (the router's matching and the test event's): an empty From is any status */
export function ticketTriggerStatuses(config: Record<string, unknown>): { to: string[]; from: string[] } {
  return { to: ticketStatusNames(config.to), from: ticketStatusNames(config.from) }
}

/** W7c: an any-ticket trigger's search, read leniently (the watch's and the editor's): the provider id trimmed, the statuses as ticketStatusNames reads them */
export function ticketSearchFilter(config: Record<string, unknown>): { provider: string; statuses: string[]; assignedToMe: boolean } {
  return { provider: str(config.provider).trim(), statuses: ticketStatusNames(config.statuses), assignedToMe: config.assignedToMe === true }
}

/** The most characters anyTicketLabel gives (UTF-16 units, as the desktop's card lines): past it, 79 and an ellipsis */
export const ANY_TICKET_LABEL_MAX = 80

/**
 * W7c: an any-ticket trigger in words, for the desktop's row and head and the phone's card: "Any ticket in In Review, Ready"
 * (" · mine" when only the user's), "Any ticket: no status yet" with none; cut to ANY_TICKET_LABEL_MAX
 */
export function anyTicketLabel(config: Record<string, unknown> | undefined): string {
  const { statuses, assignedToMe } = ticketSearchFilter(config ?? {})
  if (statuses.length === 0) return 'Any ticket: no status yet'
  const line = `Any ticket in ${statuses.join(', ')}${assignedToMe ? ' · mine' : ''}`
  return line.length > ANY_TICKET_LABEL_MAX ? `${line.slice(0, ANY_TICKET_LABEL_MAX - 1)}…` : line
}

/** One of a ticket trigger's lists (W3c): `min` to MAX_TICKET_TRIGGER_STATUSES fixed names, each once; each problem said once */
function checkStatusList(c: Record<string, unknown>, field: 'to' | 'from' | 'statuses', label: string, min: number): WorkflowProblem[] {
  const raw = c[field]
  if (raw === undefined && min === 0) return []
  const pickOne = field === 'statuses' ? 'Pick at least one status' : 'Pick at least one status to change to'
  if (!Array.isArray(raw)) return [problem(field, min > 0 ? pickOne : `${label} must be a list of statuses`)]
  if (raw.length < min) return [problem(field, pickOne)]
  if (raw.length > MAX_TICKET_TRIGGER_STATUSES) return [problem(field, `${label}: pick at most ${MAX_TICKET_TRIGGER_STATUSES} statuses`)]
  const messages = new Set<string>()
  const seen = new Set<string>()
  for (const v of raw) {
    if (typeof v !== 'string') {
      messages.add(`${label}: a status must be a name`)
      continue
    }
    const name = v.trim()
    if (name === '') messages.add(`${label}: a status is empty`)
    else if (chars(name) > MAX_TICKET_STATUS) messages.add(`${label}: a status is longer than ${MAX_TICKET_STATUS} characters`)
    else if (name.includes('{{')) messages.add(`${label}: a status is a name from the list, not a template`)
    else if (STATUS_CONTROL_CHARS.test(name)) messages.add(`${label}: a status can't have control characters`)
    else if (seen.has(name)) messages.add(`${label}: ${name} is picked twice`)
    seen.add(name)
  }
  return [...messages].map((m) => problem(field, m))
}

/**
 * A ticket trigger (W3c): To, 1–20 names; From, 0–20 (none: any status). From and To the same single name
 * never fires (a status doesn't change to itself). W7c: `scope: 'any'` has a provider, 1–20 Statuses and assignedToMe instead
 */
function checkTicketTrigger(c: Record<string, unknown>): WorkflowProblem[] {
  if (c.scope !== undefined && c.scope !== 'linked' && c.scope !== 'any') return [problem('scope', 'Scope must be linked or any')]
  if (c.scope === 'any') {
    const anyProblems: WorkflowProblem[] = []
    if (str(c.provider).trim() === '') anyProblems.push(problem('provider', 'Choose a ticket provider that can search'))
    anyProblems.push(...checkStatusList(c, 'statuses', 'Statuses', 1))
    if (c.assignedToMe !== undefined && typeof c.assignedToMe !== 'boolean') anyProblems.push(problem('assignedToMe', 'Assigned to me must be yes or no'))
    return anyProblems
  }
  const problems = [...checkStatusList(c, 'to', 'To', 1), ...checkStatusList(c, 'from', 'From', 0)]
  const { to, from } = ticketTriggerStatuses(c)
  if (to.length === 1 && from.length === 1 && to[0] === from[0]) problems.push(problem('from', 'From and To are the same status: this trigger never fires'))
  return problems
}

/** A Comment on PR step's body (W3b): a template, as written at most MAX_PR_COMMENT characters */
function checkComment(c: Record<string, unknown>): WorkflowProblem[] {
  const empty = required(c, 'body', 'Comment')
  if (empty.length > 0) return empty
  return chars(str(c.body)) > MAX_PR_COMMENT ? [problem('body', `Comment is longer than ${MAX_PR_COMMENT} characters`)] : []
}

/** A Decide step's options, read leniently: non-objects dropped, a missing key or description as '' */
export function decideOptions(config: Record<string, unknown>): DecideOption[] {
  if (!Array.isArray(config.options)) return []
  return config.options.filter(isObject).map((o) => ({ key: str(o.key), description: str(o.description) }))
}

/** A Decide step's answer keys, in order: its ports before low_confidence */
export function decideKeys(config: Record<string, unknown>): string[] {
  return config.mode === 'yesno' ? ['yes', 'no'] : decideOptions(config).map((o) => o.key)
}

/** A Request decision step's options, read leniently: non-objects dropped, a missing key or label as '' */
export function requestOptions(config: Record<string, unknown>): RequestOption[] {
  if (!Array.isArray(config.options)) return []
  return config.options.filter(isObject).map((o) => ({ key: str(o.key), label: str(o.label) }))
}

/** A Request decision step's option keys, in order: its ports before timeout */
export function requestKeys(config: Record<string, unknown>): string[] {
  return requestOptions(config).map((o) => o.key)
}

const hasTimeout = (config: Record<string, unknown>): boolean => config.timeoutMinutes !== undefined

/** The problems in a list of option keys: empty, unusable, reserved (`owner` names the step), used twice */
function keyProblems(keys: string[], reserved: readonly string[], owner: string): WorkflowProblem[] {
  const problems: WorkflowProblem[] = []
  for (const key of new Set(keys)) {
    if (key === '') problems.push(problem('options', 'An option has no key'))
    else if (!DECIDE_KEY_RE.test(key)) problems.push(problem('options', `"${key}" isn't a usable key: a lowercase letter, then lowercase letters, digits or _ (at most 30)`))
    else if (reserved.includes(key)) problems.push(problem('options', `"${key}" is a port ${owner} already has: pick another key`))
    if (key !== '' && keys.filter((k) => k === key).length > 1) problems.push(problem('options', `"${key}" is used twice`))
  }
  return problems
}

function checkDecide(c: Record<string, unknown>): WorkflowProblem[] {
  const problems: WorkflowProblem[] = []
  const mode = c.mode
  if (mode !== 'choice' && mode !== 'yesno' && mode !== 'score') problems.push(problem('mode', 'Mode must be choice, yes/no or score'))
  problems.push(...required(c, 'question', 'Question'))
  if (mode === 'choice' || mode === 'score') {
    const [min, max] = DECIDE_LIMITS[mode]
    const raw = c.options
    if (!Array.isArray(raw) || raw.length < min || raw.length > max) {
      problems.push(problem('options', mode === 'choice' ? `A choice needs ${min} to ${max} options` : `A score needs ${min} to ${max} levels`))
    }
    if (Array.isArray(raw) && raw.some((o) => !isObject(o) || typeof o.key !== 'string' || (o.description !== undefined && typeof o.description !== 'string'))) {
      problems.push(problem('options', 'Each option needs a key and a description'))
    } else {
      problems.push(...keyProblems(decideOptions(c).map((o) => o.key), DECIDE_RESERVED_KEYS, 'Decide'))
    }
  }
  if (c.yesMeans !== undefined && typeof c.yesMeans !== 'string') problems.push(problem('yesMeans', '"Yes means" must be text'))
  if (c.noMeans !== undefined && typeof c.noMeans !== 'string') problems.push(problem('noMeans', '"No means" must be text'))
  const t = c.threshold
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 1) problems.push(problem('threshold', 'Confidence threshold must be a number from 0 to 1'))
  if (c.provider !== 'auto' && c.provider !== 'jev' && c.provider !== 'agent') problems.push(problem('provider', 'Provider must be auto, Jev or agent'))
  if (c.agent !== undefined && (typeof c.agent !== 'string' || c.agent.trim() === '')) problems.push(problem('agent', 'Agent must be an agent id'))
  if (!Array.isArray(c.state) || c.state.length > MAX_DECIDE_STATE || c.state.some((p) => typeof p !== 'string')) problems.push(problem('state', 'State must be a list of properties'))
  else {
    if (c.state.some((p) => p.trim() === '')) problems.push(problem('state', 'A State entry is empty'))
    if (c.state.some((p) => p.trim() !== '' && p.trim() !== p)) problems.push(problem('state', 'A State entry has spaces around it'))
  }
  if (c.context !== undefined && typeof c.context !== 'string') problems.push(problem('context', 'Context must be text'))
  return problems
}

function checkRequest(c: Record<string, unknown>): WorkflowProblem[] {
  const problems: WorkflowProblem[] = [...required(c, 'question', 'Question')]
  const [min, max] = REQUEST_LIMITS
  const raw = c.options
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) problems.push(problem('options', `A request needs ${min} to ${max} options`))
  if (Array.isArray(raw) && raw.some((o) => !isObject(o) || typeof o.key !== 'string' || typeof o.label !== 'string')) {
    problems.push(problem('options', 'Each option needs a key and a label'))
  } else {
    const options = requestOptions(c)
    problems.push(...keyProblems(options.map((o) => o.key), REQUEST_RESERVED_KEYS, 'Request decision'))
    for (const o of options) {
      if (o.key === '') continue
      if (o.label.trim() === '') problems.push(problem('options', `Option ${o.key} has no label`))
      // The step trims labels, so the limit measures the trimmed label
      else if (o.label.trim().length > MAX_REQUEST_LABEL) problems.push(problem('options', `Option ${o.key}'s label is longer than ${MAX_REQUEST_LABEL} characters`))
    }
  }
  problems.push(...wholeIn(c, 'timeoutMinutes', 'Timeout', REQUEST_TIMEOUT_LIMITS[0], REQUEST_TIMEOUT_LIMITS[1], true))
  return problems
}

/** W7b: Work through findings' severities, in severity order; absent: critical and important */
export function workFindingsSeverities(c: Record<string, unknown>): string[] {
  const picked = c.severities === undefined ? WORK_FINDINGS_DEFAULT_SEVERITIES : idList(c.severities)
  return FINDING_SEVERITIES.filter((s) => picked.includes(s))
}

/** W7b: Work through findings' own values (validate.ts checks that `from` and `stepFrom` name steps before it) */
function checkWorkFindings(c: Record<string, unknown>): WorkflowProblem[] {
  const problems: WorkflowProblem[] = []
  const from = c.from
  if (!Array.isArray(from) || from.length === 0 || from.some((x) => typeof x !== 'string' || x.trim() === '')) {
    problems.push(problem('from', 'Choose the Start agent or Start agents steps whose findings it works through'))
  } else if (new Set(from).size !== from.length) problems.push(problem('from', 'A step is listed twice'))
  const sev = c.severities
  if (sev !== undefined && (!Array.isArray(sev) || sev.length === 0 || sev.some((s) => !(FINDING_SEVERITIES as readonly unknown[]).includes(s)) || new Set(sev).size !== sev.length)) {
    problems.push(problem('severities', 'Choose at least one severity: critical, important or minor'))
  }
  problems.push(...oneOf(c, 'where', 'Where', WORK_FINDINGS_WHERE, false))
  if (c.where === 'step') problems.push(...required(c, 'stepFrom', 'Session'), ...agentField(c))
  if (c.sessionTypeId !== undefined && (typeof c.sessionTypeId !== 'string' || c.sessionTypeId.trim() === '')) problems.push(problem('sessionTypeId', 'Choose a session type, or none'))
  problems.push(...required(c, 'prompt', 'Prompt'), ...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 1440, true))
  return problems
}

/** Run workflow's own values (validate.ts checks the target against the project's workflows) */
function checkRunWorkflow(c: Record<string, unknown>): WorkflowProblem[] {
  const out = required(c, 'workflowId', 'Workflow').map((p) => ({ ...p, message: 'Choose a workflow' }))
  const literal = (v: unknown): boolean => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
  if (c.inputs !== undefined && !(isObject(c.inputs) && Object.values(c.inputs).every(literal))) out.push(problem('inputs', 'Inputs must be text, numbers or yes/no values'))
  out.push(...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 1440, true))
  return out
}

const action = (kind: NodeKind, label: string, d: Partial<NodeDef>): NodeDef => ({
  kind, group: 'action', label, ports: next, outputs: none, check: () => [], expressions: noExpr,
  needsWorktree: false, sideEffects: true, waits: never, ...d
})

const trigger = (kind: TriggerKind, label: string, check: NodeDef['check']): NodeDef => ({
  kind, group: 'trigger', label, ports: next, outputs: none, check, expressions: noExpr, needsWorktree: false, sideEffects: false, waits: never
})

/** Start stack's yes/no settings, by how the inspector labels them */
const STACK_FLAG_LABELS = { starter: 'Starter data', waitUntilRunning: 'Wait until running', keepRunning: 'Keep running after the run' } as const

export const NODE_DEFS: Record<NodeKind, NodeDef> = {
  'trigger.manual': {
    kind: 'trigger.manual', group: 'trigger', label: 'Run by hand', ports: next, outputs: none,
    check: (c) => (c.allowNoWorktree === undefined || typeof c.allowNoWorktree === 'boolean' ? [] : [problem('allowNoWorktree', 'Allow runs without a worktree must be yes or no')]),
    expressions: noExpr, needsWorktree: false, sideEffects: false, waits: never
  },
  'trigger.schedule': trigger('trigger.schedule', 'On a schedule', checkSchedule),
  'trigger.pr': trigger('trigger.pr', 'On a PR event', checkPrTrigger),
  'trigger.task': trigger('trigger.task', 'When a task starts', () => []),
  // W3c: a linked ticket's status changed (the server's ticket watcher); its runs are on the worktrees that link the ticket. W7c: scope any, a
  // ticket that entered a status (the search watch), no worktree
  'trigger.ticket': trigger('trigger.ticket', "When a ticket's status changes", checkTicketTrigger),
  'logic.if': {
    kind: 'logic.if', group: 'logic', label: 'If', ports: () => ['true', 'false'], outputs: none,
    check: (c) => required(c, 'condition', 'Condition'),
    expressions: (c) => (typeof c.condition === 'string' ? [{ field: 'condition', kind: 'expr', text: c.condition }] : []),
    needsWorktree: false, sideEffects: false, waits: never
  },
  'logic.end': {
    kind: 'logic.end', group: 'logic', label: 'End', ports: () => [], outputs: none,
    check: (c) => (c.outcome === undefined || c.outcome === 'succeeded' || c.outcome === 'failed' ? [] : [problem('outcome', 'Outcome must be succeeded or failed')]),
    expressions: noExpr, needsWorktree: false, sideEffects: false, waits: never
  },
  'logic.wait': {
    kind: 'logic.wait', group: 'logic', label: 'Wait', ports: next, outputs: none,
    check: (c) => wholeIn(c, 'minutes', 'Minutes', 1, 10080, false),
    expressions: noExpr, needsWorktree: false, sideEffects: false, waits: () => true
  },
  // W8: source 'branch' (absent too) uses the branch when it exists, else creates it; 'pr' checks out a pull request's branch
  // 2c-1: server (home, auto or a worker's id) and requires (Needs labels) say where a new worktree goes; outputs.server is its server's id
  'action.createWorktree': action('action.createWorktree', 'Create worktree', {
    outputs: () => ({ worktreeId: T.string, branch: T.string, created: T.boolean, pr: T.nullable(T.string), server: T.string }),
    check: (c) => [
      ...required(c, 'repositoryId', 'Repository'),
      ...oneOf(c, 'source', 'Source', CREATE_WORKTREE_SOURCES, true),
      ...(createWorktreeSource(c) === 'pr' ? required(c, 'pr', 'Pull request') : required(c, 'branch', 'Branch')),
      ...serverField(c),
      ...requiresField(c),
      // 2c-1: PR source is home only (the step refuses it on a worker, auto or with Needs labels)
      ...(createWorktreeSource(c) === 'pr' ? prHomeOnly(c) : [])
    ],
    expressions: (c) => (createWorktreeSource(c) === 'pr' ? template(c, 'pr') : template(c, 'branch')),
    setsSubject: true
  }),
  // W6b: the run's branch into its repository's main checkout (waiting until it is free), and back out
  'action.promote': action('action.promote', 'Promote', {
    outputs: () => ({ branch: T.string, notes: T.list(T.string) }),
    check: (c) => wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 1440, true),
    needsWorktree: true,
    waits: () => true
  }),
  'action.returnFromPrimary': action('action.returnFromPrimary', 'Return from primary', {
    outputs: () => ({ worktreeId: T.string, notes: T.list(T.string) }),
    needsWorktree: true
  }),
  // Stack slots: the run's worktree's dev stack, started when the project has a free slot (maxRunningStacks), and stopped
  'action.startStack': action('action.startStack', 'Start stack', {
    outputs: () => ({ slug: T.string, port: T.nullable(T.number), appUrl: T.string, apiUrl: T.string, state: T.enumOf(['starting', 'running', 'stopping', 'stopped']), started: T.boolean }),
    check: (c) => [
      ...wholeIn(c, 'timeoutMinutes', 'Wait for a slot', 1, 1440, true),
      ...wholeIn(c, 'runningTimeoutMinutes', 'Running within', 1, 240, true),
      ...(['starter', 'waitUntilRunning', 'keepRunning'] as const).flatMap((f) =>
        c[f] === undefined || typeof c[f] === 'boolean' ? [] : [problem(f, `${STACK_FLAG_LABELS[f]} must be yes or no`)]
      )
    ],
    needsWorktree: true,
    waits: () => true
  }),
  'action.stopStack': action('action.stopStack', 'Stop stack', {
    outputs: () => ({ wasRunning: T.boolean }),
    needsWorktree: true
  }),
  'action.startAgent': action('action.startAgent', 'Start agent', {
    outputs: () => ({ sessionId: T.string, status: SESSION_STATUS, findings: FINDINGS_TYPE }),
    check: (c) => [
      // W6a: with a session type the Prompt may be empty (the type's first message is sent)
      ...(c.sessionTypeId === undefined ? required(c, 'prompt', 'Prompt') : typeof c.sessionTypeId === 'string' && c.sessionTypeId.trim() !== '' ? [] : [problem('sessionTypeId', 'Choose a session type, or none')]),
      ...oneOf(c, 'where', 'Where', AGENT_WHERE, true),
      ...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 1440, true),
      ...reuseField(c)
    ],
    expressions: (c) => template(c, 'prompt', 'title', 'reusePrompt'),
    waits: (c) => c.wait === true
  }),
  // W7a: several agents at once, one wait for all of them (the engine's `sessions` wait)
  'action.startAgents': action('action.startAgents', 'Start agents', {
    // W7b: `findings` is computed when read (values.ts), never stored in the step's outputs
    outputs: (c) => ({ agents: T.object(Object.fromEntries(startAgentsKeys(c).map((k) => [k, AGENT_OUTPUT]))), findings: FINDINGS_TYPE }),
    check: (c) => [...checkStartAgents(c), ...reuseField(c)],
    expressions: (c) => [
      ...startAgentsEntries(c).flatMap(({ index: i, row: a }) => [
        { field: `agents.${i}.prompt`, kind: 'template' as const, text: a.prompt },
        ...(a.title !== undefined ? [{ field: `agents.${i}.title`, kind: 'template' as const, text: a.title }] : [])
      ]),
      ...template(c, 'reusePrompt')
    ],
    waits: (c) => c.wait === true
  }),
  // W7b: the findings of earlier Start agent / Start agents steps, one at a time, to one fixer (PROTOCOL.md "Findings")
  'action.workFindings': action('action.workFindings', 'Work through findings', {
    outputs: () => ({ done: T.number, total: T.number, sessionId: T.nullable(T.string) }),
    check: checkWorkFindings,
    // finding.* is in scope in `prompt` only (validate.ts)
    expressions: (c) => template(c, 'prompt', 'title'),
    waits: () => true
  }),
  // Close sessions: closes the sessions earlier Start agent, Start agents or Work through findings steps started in the run
  'action.closeSessions': action('action.closeSessions', 'Close sessions', {
    outputs: () => ({ closed: T.number }),
    check: (c) => {
      const from = c.from
      if (!Array.isArray(from) || from.length === 0 || from.some((x) => typeof x !== 'string' || x.trim() === '')) return [problem('from', 'Choose the steps whose sessions it closes')]
      return new Set(from).size !== from.length ? [problem('from', 'A step is listed twice')] : []
    }
  }),
  'action.sendPrompt': action('action.sendPrompt', 'Send prompt', {
    outputs: () => ({ status: SESSION_STATUS }),
    check: (c) => [...required(c, 'from', 'Session'), ...agentField(c), ...required(c, 'prompt', 'Prompt'), ...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 1440, true)],
    expressions: (c) => template(c, 'prompt'),
    waits: (c) => c.wait === true
  }),
  'action.shell': action('action.shell', 'Run command', {
    outputs: () => ({ exitCode: T.number, stdout: T.string, stderr: T.string }),
    check: (c) => [...required(c, 'command', 'Command'), ...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 120, true)],
    expressions: (c) => (typeof c.command === 'string' ? [{ field: 'command', kind: 'shell', text: c.command }] : []),
    needsWorktree: true
  }),
  'action.setTag': action('action.setTag', 'Set tag', {
    check: (c) => (c.tag === null || typeof c.tag === 'string' ? [] : [problem('tag', 'Choose a tag, or none')]),
    needsWorktree: true
  }),
  'action.setNote': action('action.setNote', 'Set note', {
    check: (c) => (c.mode === 'replace' || c.mode === 'append' ? [] : [problem('mode', 'Mode must be replace or append')]),
    expressions: (c) => template(c, 'note'),
    needsWorktree: true
  }),
  'action.setTicket': action('action.setTicket', 'Set ticket', {
    check: (c) => required(c, 'ticket', 'Ticket'),
    expressions: (c) => template(c, 'ticket'),
    needsWorktree: true
  }),
  'action.linkPr': action('action.linkPr', 'Link pull request', {
    check: (c) => required(c, 'url', 'Pull request link'),
    expressions: (c) => template(c, 'url'),
    needsWorktree: true
  }),
  // Read ticket: a ticket by id or link, read now through its provider; no worktree needed; read only
  'action.readTicket': action('action.readTicket', 'Read ticket', {
    outputs: () => TICKET_READ_OUTPUTS,
    check: (c) => required(c, 'ticket', 'Ticket'),
    expressions: (c) => template(c, 'ticket'),
    sideEffects: false
  }),
  // W3b: writes outside Trek, through the project's ticket and PR providers (action(): sideEffects, so never run twice)
  'action.setTicketStatus': action('action.setTicketStatus', 'Set ticket status', {
    outputs: () => ({ status: T.string, previous: T.string, changed: T.boolean }),
    check: checkTicketStatus,
    needsWorktree: true
  }),
  // Set ticket assignee: the linked ticket's assignee, through its provider (me = the provider's signed-in user)
  'action.setTicketAssignee': action('action.setTicketAssignee', 'Set ticket assignee', {
    outputs: () => ({ assignee: T.string, previous: T.string, changed: T.boolean }),
    check: checkTicketAssignee,
    expressions: (c) => (c.assignee === 'person' ? template(c, 'person') : []),
    needsWorktree: true
  }),
  'action.commentOnPr': action('action.commentOnPr', 'Comment on PR', {
    outputs: () => ({ url: T.string }),
    check: checkComment,
    expressions: (c) => template(c, 'body'),
    needsWorktree: true
  }),
  // W6a: Trek's own steps
  'action.quickButton': action('action.quickButton', 'Run quick button', {
    outputs: () => ({ sessionId: T.string, status: SESSION_STATUS }),
    check: (c) => [
      ...required(c, 'buttonId', 'Quick button').map((p) => ({ ...p, message: 'Choose a quick button' })),
      ...oneOf(c, 'where', 'Where', QUICK_BUTTON_WHERE, false),
      ...(c.where === 'step' ? required(c, 'from', 'Session') : []),
      // W7c: an open Global tab, found by its title when the step runs
      ...(c.where === 'globalTab' ? required(c, 'tabTitle', 'Tab title') : []),
      ...agentField(c),
      ...(c.inputs === undefined || (isObject(c.inputs) && Object.values(c.inputs).every((v) => typeof v === 'string')) ? [] : [problem('inputs', 'Inputs must be text')]),
      ...wholeIn(c, 'timeoutMinutes', 'Timeout', 1, 1440, true)
    ],
    expressions: (c) => [
      ...(isObject(c.inputs) ? Object.entries(c.inputs).filter(([, v]) => typeof v === 'string').map(([k, v]) => ({ field: `inputs.${k}`, kind: 'template' as const, text: v as string })) : []),
      ...template(c, 'title'),
      ...(c.where === 'globalTab' ? template(c, 'tabTitle') : [])
    ],
    waits: (c) => c.wait === true,
    // A Global tab needs none (a new one, or W7c an open one); where: 'step' runs in the named step's tab, which is in a worktree only when that
    // step's was: the checker leaves it to that step's own check (validate.ts)
    needsWorktree: (c) => c.where !== 'global' && c.where !== 'globalTab'
  }),
  'action.customTags': action('action.customTags', 'Custom tags', {
    outputs: () => ({ tags: T.list(T.string) }),
    check: (c) => {
      const out: WorkflowProblem[] = []
      const notTags = (v: unknown): boolean => v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
      if (notTags(c.add)) out.push(problem('add', 'Add must be a list of tags'))
      if (notTags(c.remove)) out.push(problem('remove', 'Remove must be a list of tags'))
      if (out.length) return out
      const add = idList(c.add)
      const remove = idList(c.remove)
      if (add.length === 0 && remove.length === 0) out.push(problem('add', 'Choose a tag to add or remove'))
      const both = add.filter((id) => remove.includes(id))
      if (both.length) out.push(problem('remove', `A tag can't be added and removed (${both.join(', ')})`))
      return out
    },
    needsWorktree: true
  }),
  'action.speak': action('action.speak', 'Speak', {
    outputs: () => ({ played: T.boolean, windows: T.number }),
    check: (c) => required(c, 'text', 'Text'),
    expressions: (c) => template(c, 'text')
  }),
  // Another Run by hand workflow, on this run's worktree; with wait, until it ends (the engine's `run` wait)
  'action.runWorkflow': action('action.runWorkflow', 'Run workflow', {
    outputs: () => ({ runId: T.string, status: T.enumOf([...RUN_WORKFLOW_STATUSES]), error: T.nullable(T.string) }),
    check: checkRunWorkflow,
    expressions: (c) =>
      isObject(c.inputs) ? Object.entries(c.inputs).filter(([, v]) => typeof v === 'string').map(([k, v]) => ({ field: `inputs.${k}`, kind: 'template' as const, text: v as string })) : [],
    waits: (c) => c.wait === true
  }),
  'decide.ask': {
    kind: 'decide.ask', group: 'decide', label: 'Decide',
    ports: (c) => [...decideKeys(c), 'low_confidence'],
    optionalPorts: () => ['low_confidence'],
    outputs: (c) => ({ answer: T.nullable(T.enumOf(decideKeys(c))), confidence: T.number, reason: T.string, provider: T.enumOf(['jev', 'agent']) }),
    check: checkDecide,
    expressions: (c) => template(c, 'question', 'context'),
    needsWorktree: false, sideEffects: false, waits: never
  },
  'decide.request': {
    kind: 'decide.request', group: 'decide', label: 'Request decision',
    ports: (c) => [...requestKeys(c), ...(hasTimeout(c) ? ['timeout'] : [])],
    outputs: (c) => ({ answer: T.enumOf([...requestKeys(c), ...(hasTimeout(c) ? ['timeout'] : [])]), answeredBy: T.string }),
    check: checkRequest,
    expressions: (c) => template(c, 'question'),
    needsWorktree: false, sideEffects: false, waits: () => true
  }
}

/**
 * Whether a step of this kind, with this config, needs the run's worktree (W6a: Run quick button by its where).
 * Run quick button's where 'step' reports true but the validator exempts it (the named step's tab decides);
 * don't use this at run time for 'step'.
 */
export function needsWorktreeOf(kind: NodeKind, config: Record<string, unknown>): boolean {
  const n = NODE_DEFS[kind].needsWorktree
  return typeof n === 'function' ? n(config) : n
}

export function isNodeKind(kind: unknown): kind is NodeKind {
  return typeof kind === 'string' && Object.hasOwn(NODE_DEFS, kind)
}

export function isTriggerKind(kind: unknown): kind is TriggerKind {
  return typeof kind === 'string' && (TRIGGER_KINDS as readonly string[]).includes(kind)
}

/**
 * Whether a run must have a subject worktree from the start (W3a): Run by hand unless it allows none;
 * a schedule only with a pinned worktree; a PR event, a task or a ticket's status always (the PR's, the
 * task's new one, a worktree that links the ticket), unless (W7c) it is for any ticket
 */
export function triggerNeedsWorktree(trigger: Pick<WorkflowNode, 'kind' | 'config'>): boolean {
  const c = trigger.config ?? {}
  if (trigger.kind === 'trigger.manual') return c.allowNoWorktree !== true
  if (trigger.kind === 'trigger.schedule') return c.worktree !== undefined
  // W7c: a ticket trigger for any ticket starts with no worktree
  if (trigger.kind === 'trigger.ticket') return ticketScopeOf(c) !== 'any'
  return true
}

/** Whether a step of this kind can route its errors to an error port (triggers and End cannot) */
export function canRouteErrors(kind: NodeKind): boolean {
  return NODE_DEFS[kind].group !== 'trigger' && kind !== 'logic.end'
}

export function portsOf(node: WorkflowNode): string[] {
  const def = NODE_DEFS[node.kind]
  const ports = def.ports(node.config)
  return node.onError === 'route' && canRouteErrors(node.kind) ? [...ports, 'error'] : ports
}
