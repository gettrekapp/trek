// The property types a workflow reads: constructors, labels, and the scope every node starts from.
import type { PropertyType, TicketScope, WorkflowInput, WorkflowNode } from '../model/workflows.ts'
import { PR_CHECKS, PR_MERGEABLE, PR_REVIEWS, PR_STATES, PR_TRIGGER_EVENTS, RUN_BY, TICKET_PRIORITIES, TICKET_PR_STATES, TICKET_STATUS_KINDS } from '../model/workflows.ts'
export const T = {
  string: { kind: 'string' } as PropertyType,
  number: { kind: 'number' } as PropertyType,
  boolean: { kind: 'boolean' } as PropertyType,
  /** A datetime is milliseconds since the epoch (a number) in a run's values */
  datetime: { kind: 'datetime' } as PropertyType,
  enumOf: (values: string[]): PropertyType => ({ kind: 'enum', values }),
  list: (of: PropertyType): PropertyType => ({ kind: 'list', of }),
  object: (fields: Record<string, PropertyType>): PropertyType => ({ kind: 'object', fields }),
  nullable: (t: PropertyType): PropertyType => ({ ...t, nullable: true })
}

const BASE: Record<PropertyType['kind'], string> = {
  string: 'text', number: 'number', boolean: 'yes/no', datetime: 'date and time', enum: '', list: '', object: 'object'
}

export function typeLabel(t: PropertyType): string {
  const base = t.kind === 'enum' ? `one of ${t.values.join(', ')}` : t.kind === 'list' ? `list of ${typeLabel(t.of)}` : BASE[t.kind]
  return t.nullable ? `${base} or empty` : base
}

/** The field's type; undefined when `t` is not an object or lacks it */
export function fieldOf(t: PropertyType, name: string): PropertyType | undefined {
  if (t.kind !== 'object') return undefined
  return Object.hasOwn(t.fields, name) ? t.fields[name] : undefined
}

export const WORKTREE_TYPE = T.object({
  id: T.string, name: T.string, branch: T.string, path: T.string, server: T.string,
  tag: T.nullable(T.string), customTags: T.list(T.string), note: T.nullable(T.string)
})
/** Read ticket: one attached pull request */
export const TICKET_PR_TYPE = T.object({ url: T.string, state: T.enumOf([...TICKET_PR_STATES]) })
/** Read ticket: what a ticket read gives beyond W5's fields (ticket.* and the Read ticket step's outputs) */
const TICKET_READ_EXTRA = {
  url: T.string,
  branchName: T.string,
  pullRequests: T.list(TICKET_PR_TYPE),
  prCount: T.number,
  pr: T.nullable(T.string)
}
export const TICKET_TYPE = T.object({
  id: T.string,
  title: T.string,
  description: T.string,
  status: T.string,
  statusKind: T.enumOf([...TICKET_STATUS_KINDS]),
  assignee: T.nullable(T.string),
  assignedToMe: T.boolean,
  labels: T.list(T.string),
  priority: T.enumOf([...TICKET_PRIORITIES]),
  ...TICKET_READ_EXTRA
})
/** Read ticket: the step's outputs, read as steps.<id>.<field> */
export const TICKET_READ_OUTPUTS: Record<string, PropertyType> = TICKET_TYPE.kind === 'object' ? TICKET_TYPE.fields : {}
export const PR_TYPE = T.object({
  url: T.string,
  watched: T.boolean,
  number: T.number,
  state: T.enumOf([...PR_STATES]),
  mergeable: T.enumOf([...PR_MERGEABLE]),
  checks: T.enumOf([...PR_CHECKS]),
  failedChecks: T.list(T.string),
  review: T.enumOf([...PR_REVIEWS])
})

/** `task.*`: the task a task-started run is for (W3a) */
export const TASK_TYPE = T.object({ id: T.string, title: T.string, description: T.string, branch: T.string })

/** W5: the fields a run knows without a read (from the project) */
const LOCAL_FIELDS: Record<'ticket' | 'pr', ReadonlySet<string>> = { ticket: new Set(['id']), pr: new Set(['url', 'watched']) }

/** W5: the root a path needs read before its step ('ticket', 'pr'), or null: a local field, or another root */
export function remoteRoot(path: readonly string[]): 'ticket' | 'pr' | null {
  const root = path[0]
  if (root !== 'ticket' && root !== 'pr') return null
  if (path.length === 1) return root
  return LOCAL_FIELDS[root].has(path[1]) ? null : root
}

/** W7c: a ticket trigger's scope: 'any' only when it says so (absent or anything else is W3c's linked tickets) */
export function ticketScopeOf(config: Record<string, unknown> | undefined): TicketScope {
  return config?.scope === 'any' ? 'any' : 'linked'
}

/** W7c: an any-ticket run's `trigger.ticket` */
export const TRIGGER_TICKET_TYPE = T.object({ id: T.string, status: T.string, title: T.string, url: T.string })

/** `trigger.*`: what every trigger has (kind, by, test) and its kind's own fields (W3a); none = Run by hand. W7c: a ticket trigger by its scope */
export function triggerType(trigger: (Pick<WorkflowNode, 'kind'> & { config?: Record<string, unknown> }) | null | undefined): PropertyType {
  const kind = trigger?.kind ?? 'trigger.manual'
  const base: Record<string, PropertyType> = { kind: T.enumOf([kind.replace(/^trigger\./, '')]), by: T.enumOf([...RUN_BY]), test: T.boolean }
  if (kind === 'trigger.schedule') return T.object({ ...base, slot: T.datetime })
  if (kind === 'trigger.pr') return T.object({ ...base, event: T.enumOf([...PR_TRIGGER_EVENTS]), checks: T.list(T.string), comments: T.number })
  // W3c: the status names before and after; byWorkflow, a workflow's Set ticket status step made the change. W7c: any ticket: the
  // ticket that entered one of its statuses
  if (kind === 'trigger.ticket') {
    return ticketScopeOf(trigger?.config) === 'any'
      ? T.object({ ...base, event: T.enumOf(['entered']), ticket: TRIGGER_TICKET_TYPE })
      : T.object({ ...base, from: T.string, to: T.string, byWorkflow: T.boolean })
  }
  return T.object(base)
}

export function inputType(i: WorkflowInput): PropertyType {
  const t = i.type === 'enum' ? T.enumOf(i.options ?? []) : T[i.type]
  return i.required ? t : T.nullable(t)
}

export interface ScopeParts {
  /** The trigger forbids runs without a worktree, or a Create worktree step ran on every path in */
  worktreeRequired: boolean
  /** The workflow's trigger (W3a: it types trigger.*, and a task trigger adds task.*); absent or null: Run by hand */
  trigger?: WorkflowNode | null
  inputs: WorkflowInput[]
  /** nodeId → its outputs' types, for the steps that ran on every path in */
  steps: Record<string, Record<string, PropertyType>>
}

/** What a node can read: the root object of its expressions */
export function baseScope(p: ScopeParts): PropertyType {
  const trigger = p.trigger ?? null
  return T.object({
    worktree: p.worktreeRequired ? WORKTREE_TYPE : T.nullable(WORKTREE_TYPE),
    ticket: T.nullable(TICKET_TYPE),
    pr: T.nullable(PR_TYPE),
    trigger: triggerType(trigger),
    ...(trigger?.kind === 'trigger.task' ? { task: TASK_TYPE } : {}),
    inputs: T.object(Object.fromEntries(p.inputs.map((i) => [i.key, inputType(i)]))),
    steps: T.object(Object.fromEntries(Object.entries(p.steps).map(([id, out]) => [id, T.object(out)])))
  })
}

/** Walks `path` through `scope`. `missingAt` is the index of the first field that does not exist;
 * `viaNullable` is true when a field before the last is nullable (reading through it may give null). */
export function typeAt(scope: PropertyType, path: string[]): { type?: PropertyType; missingAt?: number; viaNullable?: boolean } {
  let t: PropertyType = scope
  let viaNullable = false
  for (let i = 0; i < path.length; i++) {
    const next = fieldOf(t, path[i])
    if (!next) return { missingAt: i }
    if (i < path.length - 1 && next.nullable) viaNullable = true
    t = next
  }
  return { type: t, viaNullable }
}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** Walks `path` through a run's values: null when anything on the way is missing, null or not a plain object (arrays are leaves) */
export function valueAt(values: unknown, path: string[]): unknown {
  let v: unknown = values
  for (const name of path) {
    if (!isPlain(v) || !Object.hasOwn(v, name)) return null
    v = v[name]
  }
  return v ?? null
}
