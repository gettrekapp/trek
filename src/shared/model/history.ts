// Worktree history (PROTOCOL.md, "Worktree history"): what changed on a branch, when, who changed
// it and why. Kept per (repository, branch) on the server, apart from the project, so it survives
// the worktree being removed and re-created and never grows the project's patches.

/** Kinds of a worktree (branch) event: no subject, repoId and branch required */
export const WORKTREE_KINDS = [
  'created', 'removed', 'status', 'label.added', 'label.removed', 'note', 'ticket', 'pr',
  'prWatch.on', 'prWatch.off', 'promoted', 'demoted', 'moved.out', 'moved.in',
  // Workflows W3b: a step set the linked ticket's status, or commented on the linked pull request
  'ticket.status', 'pr.comment',
  // Set ticket assignee: a step set the linked ticket's assignee
  'ticket.assignee'
] as const

export const SUBJECT_KINDS = {
  automation: ['automation.created', 'automation.edited', 'automation.enabled', 'automation.disabled', 'automation.deleted', 'automation.run'],
  // 2c-2a: workflow.held: a PR or ticket event held while a worker is offline (waiting, started, dropped)
  workflow: ['workflow.created', 'workflow.edited', 'workflow.enabled', 'workflow.disabled', 'workflow.deleted', 'workflow.run', 'workflow.held'],
  task: ['task.created', 'task.edited', 'task.completed', 'task.reopened', 'task.archived', 'task.unarchived', 'task.deleted', 'task.started'],
  session: ['session.started', 'session.closed', 'session.decision']
} as const

export type SubjectType = keyof typeof SUBJECT_KINDS
export const SUBJECT_TYPES = Object.keys(SUBJECT_KINDS) as SubjectType[]

export const HISTORY_KINDS = [...WORKTREE_KINDS, ...SUBJECT_TYPES.flatMap((t) => SUBJECT_KINDS[t])] as const
export type HistoryKind = (typeof WORKTREE_KINDS)[number] | (typeof SUBJECT_KINDS)[SubjectType][number]

/** What a non-worktree event is about, named as it was then */
export interface HistorySubject {
  type: SubjectType
  id: string
  name: string
}

/** Who made a change: a Trek client's user, an MCP call (and its session, when it said), or Trek itself */
export type HistoryActor =
  | { kind: 'user' }
  | { kind: 'mcp'; terminalId?: string; sessionTitle?: string }
  | { kind: 'trek' }

/** A value as it was when the change happened: a tag keeps its name and colour then. */
export interface HistoryValue {
  id?: string
  text: string
  color?: string
}

export interface HistoryEvent {
  /** Unique; the file's order is time order */
  id: string
  /** Epoch ms */
  at: number
  /** A worktree event's repository and branch; never on a subject event (see `context`) */
  repoId?: string
  branch?: string
  /** A subject event's worktree (a session's worktree, a task's started branch); kept apart from repoId/branch so panels that filter by those never show subject events */
  context?: { repoId: string; branch: string }
  /** Absent: a worktree event */
  subject?: HistorySubject
  /** A one-line extra: an automation run's trigger and error */
  detail?: string
  kind: HistoryKind
  actor: HistoryActor
  /** Why, as the MCP caller said it (trimmed, at most MAX_HISTORY_REASON characters) */
  reason?: string
  from?: HistoryValue
  to?: HistoryValue
}

export type WorktreeHistoryEvent = HistoryEvent & { repoId: string; branch: string; subject?: undefined }
export const isWorktreeEvent = (e: HistoryEvent): e is WorktreeHistoryEvent => e.subject === undefined

/** `history.list`: newest first; `more` while older entries remain */
export interface HistoryPage {
  events: HistoryEvent[]
  more: boolean
}

/** The `history.added` event on the project topic: a new entry, or a newer version of one (same id) */
export interface HistoryAddedEvent {
  projectId: string
  event: HistoryEvent
}

/** A branch keeps its newest this many entries */
export const MAX_HISTORY_PER_BRANCH = 500
export const MAX_HISTORY_REASON = 500
/** `history.list`'s page, and its largest `limit` */
export const HISTORY_PAGE_SIZE = 100
/** The branch's newest entry, when it is a note edit by the same actor (an MCP call without a terminalId counts as one actor) and under this old, is updated instead of a new entry; each fold moves the window */
export const NOTE_COALESCE_MS = 5 * 60_000
export const MAX_VALUE_TEXT = 2000
/** Longest id, colour, terminal id or session title an entry holds */
export const MAX_HISTORY_FIELD = 200

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const optionalString = (v: unknown): boolean => v === undefined || (typeof v === 'string' && v.length <= MAX_HISTORY_FIELD)

function isValue(v: unknown): boolean {
  if (v === undefined) return true
  return isObject(v) && typeof v.text === 'string' && v.text.length <= MAX_VALUE_TEXT && optionalString(v.id) && optionalString(v.color)
}

function isActor(v: unknown): boolean {
  if (!isObject(v)) return false
  if (v.kind === 'user' || v.kind === 'trek') return true
  return v.kind === 'mcp' && optionalString(v.terminalId) && optionalString(v.sessionTitle)
}

function isSubject(v: unknown): v is HistorySubject {
  return isObject(v) && typeof v.type === 'string' && (SUBJECT_TYPES as string[]).includes(v.type) &&
    typeof v.id === 'string' && v.id !== '' && v.id.length <= MAX_HISTORY_FIELD && !v.id.includes('\0') &&
    typeof v.name === 'string' && v.name.length <= MAX_HISTORY_FIELD
}

/** The shape check for an event read from disk or carried by a move. */
export function isHistoryEvent(v: unknown): v is HistoryEvent {
  if (!isObject(v)) return false
  const common =
    typeof v.id === 'string' && v.id !== '' && v.id.length <= MAX_HISTORY_FIELD &&
    typeof v.at === 'number' && Number.isFinite(v.at) &&
    isActor(v.actor) &&
    (v.reason === undefined || (typeof v.reason === 'string' && v.reason.length <= MAX_HISTORY_REASON)) &&
    (v.detail === undefined || (typeof v.detail === 'string' && v.detail.length <= MAX_VALUE_TEXT)) &&
    isValue(v.from) && isValue(v.to)
  if (!common) return false
  if (v.subject === undefined) {
    return typeof v.repoId === 'string' && typeof v.branch === 'string' && v.branch !== '' &&
      (WORKTREE_KINDS as readonly unknown[]).includes(v.kind)
  }
  if (!isSubject(v.subject)) return false
  if (!(SUBJECT_KINDS[v.subject.type] as readonly unknown[]).includes(v.kind)) return false
  if (v.repoId !== undefined || v.branch !== undefined) return false
  if (v.context === undefined) return true
  return isObject(v.context) && typeof v.context.repoId === 'string' && typeof v.context.branch === 'string' && v.context.branch !== ''
}

const valueOf = (v: HistoryValue | undefined): { value?: HistoryValue } => {
  if (!v) return {}
  return { value: { ...(v.id !== undefined ? { id: v.id } : {}), text: v.text, ...(v.color !== undefined ? { color: v.color } : {}) } }
}

/**
 * An entry that came from another server, rebuilt from the fields this version knows (nothing else
 * is kept). An mcp actor loses its `terminalId`: it names a session on the other server. Null when
 * it is not a well-formed entry.
 */
export function sanitizeHistoryEvent(v: unknown): HistoryEvent | null {
  if (!isHistoryEvent(v)) return null
  const actor: HistoryActor = v.actor.kind === 'mcp' ? { kind: 'mcp', ...(v.actor.sessionTitle !== undefined ? { sessionTitle: v.actor.sessionTitle } : {}) } : { kind: v.actor.kind }
  const from = valueOf(v.from).value
  const to = valueOf(v.to).value
  return {
    id: v.id, at: v.at, kind: v.kind, actor,
    ...(v.repoId !== undefined ? { repoId: v.repoId } : {}),
    ...(v.branch !== undefined ? { branch: v.branch } : {}),
    ...(v.context ? { context: { repoId: v.context.repoId, branch: v.context.branch } } : {}),
    ...(v.subject ? { subject: { type: v.subject.type, id: v.subject.id, name: v.subject.name } } : {}),
    ...(v.reason !== undefined ? { reason: v.reason } : {}),
    ...(v.detail !== undefined ? { detail: v.detail } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {})
  }
}
