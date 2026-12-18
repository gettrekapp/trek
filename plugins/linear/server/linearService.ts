// Linear's ticket lookups with the server's API key (phase 5b; the Linear plugin's since plugin
// system phase 2), the workflows' writes (Workflows W3b): every team's statuses, and an issue's
// status set by name, the ticket watcher's read of issues' current states (Workflows W3c) and a
// step's read of its ticket's details (Workflows W5), and the any-ticket trigger's search (Workflows W7c). The
// key is in a slot the host owns (the server's secrets file), and the endpoint can be pointed
// elsewhere (a test's stub server).
import { createHash } from 'node:crypto'
import type { LinearIssue, LinearIssueDetail, LinearKeyResult, LinearState, LinearUser } from '../shared/types.ts'
import { LINEAR_ISSUE_ID } from '../shared/ticket.ts'
import { MAX_JSON_BYTES, MAX_TICKET_SEARCH, PRESENT_ERROR, pluginError, readBodyCapped, type KeySlot, TICKET_STATUS_KINDS, type TicketDetails, type TicketStatusKind, type TicketStatusChoice, type TicketStatusOf, type TicketSearchFilter, type TicketPullRequest, type TicketSummary, type TicketAssigneeTarget } from '../../../src/shared/plugins/server.ts'

export const LINEAR_ENDPOINT = 'https://api.linear.app/graphql'
/** Linear caps query complexity, so large lookups are split into batches. */
const BATCH_SIZE = 50
const TIMEOUT_MS = 15_000
/** workflowStates' page size, and the most pages read (1000 states: far past any workspace's) */
const STATES_PAGE = 250
const STATES_MAX_PAGES = 4
/** How long a status list is kept (the canvas may ask for it repeatedly) */
export const STATUS_CACHE_MS = 60_000
/** How long statusesOf remembers a ticket Linear said is missing, asking it alone meanwhile (Workflows W3c) */
export const MISSING_MS = 600_000
/** A Linear failure in a step's message is cut to this many characters */
const MAX_ERROR = 500
/** A status name a Set ticket status step can store, at most */
const MAX_STATUS_NAME = 100
/** Linear's state types, in the order the picker lists them; any other type (triage) comes after them */
const KIND_ORDER = ['backlog', 'unstarted', 'started', 'completed', 'canceled']
export const NO_KEY = 'Linear has no API key: add it in Settings → Plugins → Linear'

const STATES_QUERY =
  'query ($first: Int!, $after: String) { workflowStates(first: $first, after: $after) { nodes { name type color position team { key } } pageInfo { hasNextPage endCursor } } }'
const ISSUE_STATES_QUERY = 'query ($id: String!) { issue(id: $id) { id state { name } team { key states(first: 250) { nodes { id name } } } } }'
const SET_STATE_MUTATION = 'mutation ($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success issue { state { name } } } }'
/** Set ticket assignee: the key's own user, the issue's assignee and, for a person only, its team's first 250 members */
const ISSUE_ASSIGNEE_QUERY =
  'query ($id: String!, $person: Boolean!) { viewer { id name displayName } issue(id: $id) { id assignee { id name displayName } team { key members(first: 250) @include(if: $person) { nodes { id name displayName email active } } } } }'
const SET_ASSIGNEE_MUTATION =
  'mutation ($id: String!, $assigneeId: String) { issueUpdate(id: $id, input: { assigneeId: $assigneeId }) { success issue { assignee { id name displayName } } } }'

/** What the chips' batch look-up reads of each issue */
const CHIP_FIELDS = 'identifier title url state { name type color }'
/** What statusesOf reads of each issue (Workflows W3c): the state's id too, so a renamed state is no change */
const STATUS_FIELDS = 'identifier state { id name }'
/** What detailsOf reads of an issue (Workflows W5) */
const ISSUE_DETAILS_QUERY =
  'query ($id: String!) { issue(id: $id) { title description priority url branchName state { name type } assignee { id name } labels { nodes { name } } attachments(first: 50) { nodes { url metadata createdAt } } } }'
/** The key's own user (W5: assignedToMe) */
const VIEWER_QUERY = 'query { viewer { id } }'
/** Workflows W7c: the issues in some states (and assigned to the key's user, updated since), the most recently updated first */
// Linear's `orderBy: updatedAt` answers the most recently updated issues first: the contract's order rests on it
const SEARCH_QUERY =
  'query ($filter: IssueFilter, $first: Int!) { issues(filter: $filter, first: $first, orderBy: updatedAt) { nodes { identifier title url state { name type } } } }'
/** One issue for the worktree's chips: its state and assignee, its team's states and members, and its attached GitHub PRs */
const ISSUE_PICKER_QUERY =
  'query ($id: String!) { issue(id: $id) { identifier title url state { id name type color position } assignee { id name displayName } team { states(first: 250) { nodes { id name type color position } } members(first: 250) { nodes { id name displayName active } } } attachments(first: 50) { nodes { url metadata createdAt } } } }'
const ISSUE_UPDATE_MUTATION = 'mutation ($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }'
/** A state or user id the chips send, at most */
const MAX_REF = 64
/** Linear's priority number (0 none … 4 low) as TICKET_PRIORITIES names it */
const PRIORITY_NAMES = ['none', 'urgent', 'high', 'medium', 'low'] as const

/** Linear's error for an issue that doesn't exist or the key can't see (statusesOf leaves such tickets out) */
const ENTITY_NOT_FOUND = /^Entity not found/i

/** One aliased `issue(id:)` field per id (`$i0`, `$i1` …): a missing issue only nulls its own alias */
function issueBatchQuery(ids: readonly string[], fields: string): { query: string; variables: Record<string, string> } {
  const params = ids.map((_, i) => `$i${i}: String!`).join(', ')
  const lines = ids.map((_, i) => `i${i}: issue(id: $i${i}) { ${fields} }`).join('\n')
  return { query: `query (${params}) {\n${lines}\n}`, variables: Object.fromEntries(ids.map((id, i) => [`i${i}`, id])) }
}

export interface LinearService {
  hasKey(): boolean
  /**
   * Checks the key with Linear, then stores it. `ifAbsent` (the app's hand-over): stored as it is,
   * without asking Linear (the app checked it when the user entered it, and the hand-over must not
   * depend on Linear being reachable), only while no key is stored; else `{ ok: false, present: true }`
   * and nothing changes. Its `user` is then empty. `{ ok: false, error }` is only Linear's answer
   * (or Linear unreachable); a key slot that cannot be read or written throws, before any request
   * when it cannot be read.
   */
  setKey(apiKey: string, options?: { ifAbsent?: boolean }): Promise<LinearKeyResult>
  clearKey(): void
  /** The issues that exist and the key can see; unknown ids are left out, and none without a key. */
  issues(ids: string[]): Promise<LinearIssue[]>
  /**
   * Every team's workflow states the key can see, folded by exact name (foldStates); kept for
   * STATUS_CACHE_MS per key (Workflows W3b). NOT_CONFIGURED without a key; UPSTREAM when Linear fails.
   */
  workflowStates(signal?: AbortSignal): Promise<TicketStatusChoice[]>
  /**
   * Sets the issue's state to its own team's state named exactly `name` (Workflows W3b); an issue
   * already there is not written (`changed: false`). BAD_REQUEST (not a Linear id, no name),
   * NOT_CONFIGURED (no key), NOT_FOUND (no such issue; "<TEAM> has no status named <name>"), UPSTREAM.
   */
  setStatus(identifier: string, name: string, signal?: AbortSignal): Promise<{ previous: string; status: string; changed: boolean }>
  /**
   * Sets the issue's assignee (Set ticket assignee): the key's own user, nobody, or an active member of the issue's own
   * team found by memberFor; an issue that already has them is not written (`changed: false`). Names as the chips show
   * them (display name, else name; `''` for nobody). BAD_REQUEST (not a Linear id, no person, a name several share),
   * NOT_CONFIGURED, NOT_FOUND (no such issue; "ENG has no member named Sam"), UPSTREAM.
   */
  setAssignee(identifier: string, to: TicketAssigneeTarget, signal?: AbortSignal): Promise<{ previous: string; assignee: string; changed: boolean }>
  /**
   * The issues' current states (Workflows W3c: the ticket watcher), keyed by the identifier as asked (an issue moved to
   * another team answers under its old id too); in batches of 50 like issues(). Ids that aren't Linear's, issues that
   * don't exist or the key can't see are left out. No cache. NOT_CONFIGURED without a key; UPSTREAM when Linear fails
   * (the batch's reply has no data); the caller's abort as it came.
   */
  statusesOf(ids: string[], signal?: AbortSignal): Promise<Record<string, TicketStatusOf>>
  /**
   * The issues' details (Workflows W5: ticket.* for a step), keyed by the ids as asked: one request per valid id, plus
   * the key's own user once per key (assignedToMe). Ids that aren't Linear's, issues that don't exist or the key can't
   * see are left out. NOT_CONFIGURED without a key; UPSTREAM when Linear fails or an issue's status kind is unknown.
   */
  detailsOf(ids: string[], signal?: AbortSignal): Promise<Record<string, TicketDetails>>
  /**
   * The issues in the filter's states (Workflows W7c), the most recently updated first, at most MAX_TICKET_SEARCH, in one
   * request: `state.name in`, `assignee.isMe` for assignedToMe, `updatedAt gte` for updatedSince. No status: none, no
   * request. BAD_REQUEST (no filter, statuses not a list), NOT_CONFIGURED (no key), UPSTREAM (Linear failing, an issue with
   * no status or an unknown kind); the caller's abort as it came.
   */
  search(filter: TicketSearchFilter, signal?: AbortSignal): Promise<TicketSummary[]>
  /** One issue for the worktree's chips (LinearIssueDetail). BAD_REQUEST (not a Linear id), NOT_CONFIGURED, NOT_FOUND, UPSTREAM. */
  issueDetail(identifier: string, signal?: AbortSignal): Promise<LinearIssueDetail>
  /** Moves the issue to the state with this id (one of its team's), then reads it again. Errors as issueDetail's (BAD_REQUEST for a bad state id too). */
  setIssueState(identifier: string, stateId: string, signal?: AbortSignal): Promise<LinearIssueDetail>
  /** Assigns the issue to this user (null: unassigned), then reads it again. Errors as setIssueState's. */
  setIssueAssignee(identifier: string, assigneeId: string | null, signal?: AbortSignal): Promise<LinearIssueDetail>
}

interface GraphQLResponse<T> {
  data?: T | null
  errors?: { message: string }[]
}

interface RawIssue {
  identifier: string
  title: string
  url: string
  state: { name: string; type: string; color: string }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const nodesOf = (connection: unknown): Record<string, unknown>[] => (isRecord(connection) && Array.isArray(connection.nodes) ? connection.nodes.filter(isRecord) : [])
const copyChoices = (list: readonly TicketStatusChoice[]): TicketStatusChoice[] => list.map((c) => ({ ...c, teams: [...c.teams] }))
/** What the status cache remembers of a key: its hash, never the key itself */
const keyHash = (apiKey: string): string => createHash('sha256').update(apiKey).digest('hex')

/** `work`, but the caller's abort rejects at once (with the signal's reason) while `work` goes on for the others */
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (v) => (signal.removeEventListener('abort', onAbort), resolve(v)),
      (e) => (signal.removeEventListener('abort', onAbort), reject(e))
    )
  })
}

/** A failure of Linear's as a step shows it: "Linear: …" (Linear's words; never the key), at most MAX_ERROR characters */
function upstream(message: string): Error {
  const text = message.startsWith('Linear') ? message : `Linear: ${message}`
  return pluginError('UPSTREAM', text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR - 1)}…` : text)
}

/**
 * Linear's workflow states folded by exact name (Workflows W3b): one choice per name, with the keys
 * of the teams that have it (sorted) and the first one's type and color; sorted by type (backlog,
 * unstarted, started, completed, canceled, then any other) and then the first one's position. A name
 * a step can't store (empty, over 100 characters) is left out.
 */
export function foldStates(states: readonly unknown[]): TicketStatusChoice[] {
  const byName = new Map<string, { choice: TicketStatusChoice; rank: number; position: number }>()
  for (const state of states) {
    if (!isRecord(state)) continue
    const name = str(state.name)
    if (!name || name.length > MAX_STATUS_NAME) continue
    const team = isRecord(state.team) ? str(state.team.key) : ''
    const found = byName.get(name)
    if (found) {
      if (team && !found.choice.teams.includes(team)) found.choice.teams.push(team)
      continue
    }
    const kind = str(state.type)
    const color = str(state.color)
    const rank = KIND_ORDER.indexOf(kind)
    byName.set(name, {
      choice: { name, ...(kind ? { kind } : {}), ...(color ? { color } : {}), teams: team ? [team] : [] },
      rank: rank < 0 ? KIND_ORDER.length : rank,
      position: typeof state.position === 'number' && Number.isFinite(state.position) ? state.position : 0
    })
  }
  return [...byName.values()]
    .sort((a, b) => a.rank - b.rank || a.position - b.position || (a.choice.name < b.choice.name ? -1 : a.choice.name > b.choice.name ? 1 : 0))
    .map((e) => ({ ...e.choice, teams: [...e.choice.teams].sort() }))
}

/** A GitHub pull request link, as Linear's GitHub attachments carry it (host case-insensitive, optional www and trailing path/query/hash) */
const GITHUB_PR_URL = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/(\d+)(?:[/?#].*)?$/i

/**
 * Linear's GitHub attachment metadata.status → a TicketPullRequest state. The values Linear sends are unverified (they may include
 * in review, approved, changes requested, ...), so only merged and closed are recognised as finished and any other non-empty
 * status is an open pull request; a missing or empty one is 'unknown'. Case-insensitive.
 */
function prState(metadata: unknown): TicketPullRequest['state'] {
  const status = isRecord(metadata) && typeof metadata.status === 'string' ? metadata.status.trim().toLowerCase() : ''
  return status === 'merged' ? 'merged' : status === 'closed' ? 'closed' : status ? 'open' : 'unknown'
}

/**
 * Read ticket: the issue's GitHub pull request attachments, newest attached first (one without a date last), each canonical URL
 * once (its newest); the state from the attachment's metadata.status (see prState). Never throws.
 */
export function pullRequestsFrom(issue: Record<string, unknown>): TicketPullRequest[] {
  const found: { url: string; state: TicketPullRequest['state']; at: number }[] = []
  for (const a of nodesOf(issue.attachments)) {
    const m = GITHUB_PR_URL.exec(str(a.url))
    if (!m) continue
    const at = Date.parse(str(a.createdAt))
    found.push({ url: `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`, state: prState(a.metadata), at: Number.isFinite(at) ? at : -Infinity })
  }
  // not b.at - a.at: -Infinity - -Infinity is NaN; equal dates (two undated) compare 0 so the stable sort keeps Linear's order
  found.sort((a, b) => (a.at === b.at ? 0 : b.at > a.at ? 1 : -1))
  const seen = new Set<string>()
  const out: TicketPullRequest[] = []
  for (const p of found) {
    if (seen.has(p.url)) continue
    seen.add(p.url)
    out.push({ url: p.url, state: p.state })
  }
  return out
}

/** One issue as a step reads it (Workflows W5); UPSTREAM for an issue with no status or a status kind outside TICKET_STATUS_KINDS */
export function detailsFrom(issue: Record<string, unknown>, viewerId: string): TicketDetails {
  const state = isRecord(issue.state) ? issue.state : null
  const status = state ? str(state.name) : ''
  if (!state || !status) throw upstream('the reply has an issue with no status')
  const kind = str(state.type)
  if (!(TICKET_STATUS_KINDS as readonly string[]).includes(kind)) throw upstream(`unknown status kind ${kind || '(none)'}`)
  // Linear sends integers 0–4; anything else falls back to 'none' on purpose rather than failing the step
  const p = typeof issue.priority === 'number' && Number.isInteger(issue.priority) && issue.priority >= 0 && issue.priority <= 4 ? issue.priority : 0
  const assignee = isRecord(issue.assignee) ? issue.assignee : null
  const assigneeId = assignee ? str(assignee.id) : ''
  return {
    title: str(issue.title),
    description: str(issue.description),
    status,
    statusKind: kind as TicketStatusKind,
    // null only with no assignee: one without a name is '' so assignee and assignedToMe never contradict
    assignee: assignee ? str(assignee.name) : null,
    assignedToMe: assigneeId !== '' && assigneeId === viewerId,
    labels: nodesOf(issue.labels)
      .map((l) => str(l.name))
      .filter((name) => name !== ''),
    priority: PRIORITY_NAMES[p],
    url: str(issue.url),
    branchName: str(issue.branchName),
    pullRequests: pullRequestsFrom(issue)
  }
}

/** One issue of a search's answer (Workflows W7c); null for one with no identifier; UPSTREAM for no status or an unknown kind */
export function summaryFrom(issue: Record<string, unknown>): TicketSummary | null {
  const id = str(issue.identifier)
  if (!id) return null
  const state = isRecord(issue.state) ? issue.state : null
  const status = state ? str(state.name) : ''
  if (!state || !status) throw upstream('the reply has an issue with no status')
  const kind = str(state.type)
  if (!(TICKET_STATUS_KINDS as readonly string[]).includes(kind)) throw upstream(`unknown status kind ${kind || '(none)'}`)
  return { id, status, statusKind: kind as TicketStatusKind, title: str(issue.title), url: str(issue.url) }
}

const stateFrom = (s: Record<string, unknown>): LinearState => ({ id: str(s.id), name: str(s.name), type: str(s.type), color: str(s.color) })
const userFrom = (u: Record<string, unknown>): LinearUser => ({ id: str(u.id), name: str(u.displayName) || str(u.name) })
const rankOf = (type: unknown): number => {
  const i = KIND_ORDER.indexOf(str(type))
  return i < 0 ? KIND_ORDER.length : i
}
const positionOf = (s: Record<string, unknown>): number => (typeof s.position === 'number' && Number.isFinite(s.position) ? s.position : 0)

/**
 * The team member a Set ticket assignee step names (Linear's own users): matched by email, then display name, then name,
 * case ignored and a leading @ dropped; only active members. Undefined for none; BAD_REQUEST when several share the
 * first field that matches.
 */
export function memberFor(members: Record<string, unknown>[], person: string, team: string): Record<string, unknown> | undefined {
  const want = person.trim().replace(/^@/, '').toLowerCase()
  const active = members.filter((m) => m.active !== false && str(m.id))
  for (const field of ['email', 'displayName', 'name']) {
    const hits = active.filter((m) => str(m[field]).toLowerCase() === want)
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) throw pluginError('BAD_REQUEST', `${hits.length} people in ${team} are named ${person.trim()}: use their email`)
  }
  return undefined
}

/** One issue as the worktree's chips read it; UPSTREAM for an issue with no state */
export function issueDetailFrom(issue: Record<string, unknown>): LinearIssueDetail {
  if (!isRecord(issue.state) || !str(issue.state.id)) throw upstream('the reply has an issue with no status')
  const team: Record<string, unknown> = isRecord(issue.team) ? issue.team : {}
  const states = nodesOf(team.states)
    .filter((s) => str(s.id) && str(s.name))
    .sort((a, b) => rankOf(a.type) - rankOf(b.type) || positionOf(a) - positionOf(b))
    .map(stateFrom)
  const members = nodesOf(team.members)
    .filter((m) => m.active !== false && str(m.id))
    .map(userFrom)
    .sort((a, b) => a.name.localeCompare(b.name))
  return {
    identifier: str(issue.identifier),
    title: str(issue.title),
    url: str(issue.url),
    state: stateFrom(issue.state),
    assignee: isRecord(issue.assignee) && str(issue.assignee.id) ? userFrom(issue.assignee) : null,
    states,
    members,
    pullRequests: pullRequestsFrom(issue)
  }
}

/** A GraphQL reply's first error message, when the reply has one as a string (a malformed reply has none) */
function firstError(reply: unknown): string | undefined {
  if (!isRecord(reply) || !Array.isArray(reply.errors)) return undefined
  const first: unknown = reply.errors[0]
  return isRecord(first) && typeof first.message === 'string' ? first.message : undefined
}

export function createLinearService(options: { key: KeySlot; endpoint?: string; fetch?: typeof fetch; now?: () => number; timeoutMs?: number }): LinearService {
  const endpoint = options.endpoint ?? LINEAR_ENDPOINT
  const doFetch = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  /** The last status list, for the key it was read with (by the key's hash) */
  let statusCache: { keyHash: string; at: number; statuses: TicketStatusChoice[] } | undefined
  /** statusesOf's tickets Linear said are missing, for one key hash: id → when last seen missing */
  let missingMemo: { keyHash: string; ids: Map<string, number> } | undefined
  /** The key's own user id (W5: assignedToMe), for one key hash */
  let viewerMemo: { keyHash: string; id: string } | undefined
  /** The status list being read, per key hash: two cold callers share one read */
  const statusReads = new Map<string, Promise<TicketStatusChoice[]>>()

  async function graphql<T>(apiKey: string, query: string, variables: Record<string, unknown> = {}, signal?: AbortSignal): Promise<GraphQLResponse<T>> {
    const timeout = AbortSignal.timeout(timeoutMs)
    let res: Response
    try {
      res = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: apiKey },
        body: JSON.stringify({ query, variables }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      })
    } catch (err) {
      if (timeout.aborted && !signal?.aborted) throw new Error(`Linear didn't answer in ${timeoutMs / 1000} s`)
      throw err
    }
    if (res.status === 401) throw new Error('Linear rejected the API key')
    if (!res.ok && res.status !== 400) throw new Error(`Linear API returned ${res.status}`)
    const body = await readBodyCapped(res, MAX_JSON_BYTES, "Linear's reply")
    try {
      return JSON.parse(body.toString('utf8')) as GraphQLResponse<T>
    } catch {
      // A proxy's HTML error page, say: report the status, not a JSON parse error.
      throw new Error(res.ok ? "Linear's reply is not JSON" : `Linear API returned ${res.status}`)
    }
  }

  /** The stored key, or NOT_CONFIGURED (a secrets file that can't be read throws its own error) */
  function keyOrThrow(): string {
    const apiKey = options.key.get()
    if (!apiKey) throw pluginError('NOT_CONFIGURED', NO_KEY)
    return apiKey
  }

  /** graphql for the workflows' calls: Linear failing (unreachable, a status, not JSON, a timeout) is UPSTREAM; the caller's abort is rethrown as it came */
  async function request<T>(apiKey: string, query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<GraphQLResponse<T>> {
    try {
      return await graphql<T>(apiKey, query, variables, signal)
    } catch (err) {
      if (signal?.aborted) throw err
      throw upstream(err instanceof Error ? err.message : String(err))
    }
  }

  /** The key's own user id, asked once per key (Workflows W5) */
  async function viewerId(apiKey: string, signal?: AbortSignal): Promise<string> {
    const hash = keyHash(apiKey)
    if (viewerMemo?.keyHash === hash) return viewerMemo.id
    const reply: unknown = await request<unknown>(apiKey, VIEWER_QUERY, {}, signal)
    const data = isRecord(reply) && isRecord(reply.data) ? reply.data : null
    const id = data && isRecord(data.viewer) ? str(data.viewer.id) : ''
    if (!id) throw upstream(firstError(reply) ?? 'the reply has no viewer')
    viewerMemo = { keyHash: hash, id }
    return id
  }

  /** Every page of workflow states (at most STATES_MAX_PAGES), folded, and kept in the cache */
  async function readStates(apiKey: string): Promise<TicketStatusChoice[]> {
    const states: unknown[] = []
    let after: string | null = null
    for (let page = 0; page < STATES_MAX_PAGES; page++) {
      const { data, errors }: GraphQLResponse<{ workflowStates?: unknown }> = await request<{ workflowStates?: unknown }>(apiKey, STATES_QUERY, { first: STATES_PAGE, after })
      const connection = data?.workflowStates
      if (!isRecord(connection)) throw upstream(errors?.[0]?.message ?? 'the reply has no workflow states')
      states.push(...nodesOf(connection))
      const info: Record<string, unknown> = isRecord(connection.pageInfo) ? connection.pageInfo : {}
      if (info.hasNextPage !== true || typeof info.endCursor !== 'string' || info.endCursor === '') break
      after = info.endCursor
    }
    const statuses = foldStates(states)
    statusCache = { keyHash: keyHash(apiKey), at: now(), statuses }
    return statuses
  }

  async function fetchBatch(apiKey: string, ids: string[]): Promise<LinearIssue[]> {
    const { query, variables } = issueBatchQuery(ids, CHIP_FIELDS)
    const { data } = await graphql<Record<string, RawIssue | null>>(apiKey, query, variables)
    return Object.values(data ?? {})
      .filter((issue): issue is RawIssue => !!issue && typeof issue === 'object' && !!issue.state)
      .map((issue) => ({
        identifier: String(issue.identifier),
        title: String(issue.title),
        url: String(issue.url),
        status: String(issue.state.name),
        statusType: String(issue.state.type),
        statusColor: String(issue.state.color)
      }))
  }

  /**
   * One batch of statusesOf: the asked ids Linear answered with their states, and the ones it says are missing. Only
   * a ticket Linear says is missing (a present null alias, with "Entity not found" or no error) is left out; any other
   * error on a null alias, an error tied to no alias, an alias absent from the reply or an issue with no status name is
   * UPSTREAM, since the watcher forgets a ticket missing from the answer and would lose its next change.
   * Linear's `issue(id:)` is believed non-null (`Issue!`), so one missing issue nulls the whole batch: a reply with no
   * data and only "not found" errors is split in half and each half asked again (a single still not found is
   * missing), so one missing ticket in 50 costs at most 13 requests, not 51.
   */
  async function statusBatch(apiKey: string, ids: string[], signal?: AbortSignal): Promise<{ found: Array<[string, TicketStatusOf]>; missing: string[] }> {
    signal?.throwIfAborted()
    const { query, variables } = issueBatchQuery(ids, STATUS_FIELDS)
    const reply: unknown = await request<unknown>(apiKey, query, variables, signal)
    if (!isRecord(reply)) throw upstream('the reply is not an object')
    const rawErrors = reply.errors ?? []
    if (!Array.isArray(rawErrors)) throw upstream('the reply has malformed errors')
    const errors: Array<{ message: string; alias: string | null }> = rawErrors.map((e: unknown) => {
      if (!isRecord(e) || typeof e.message !== 'string') throw upstream('the reply has a malformed error')
      const path = Array.isArray(e.path) && typeof e.path[0] === 'string' ? e.path[0] : null
      return { message: e.message, alias: path }
    })
    const notFound = (e: { message: string }) => ENTITY_NOT_FOUND.test(e.message)
    const data = reply.data
    if (!isRecord(data)) {
      const failure = errors.find((e) => !notFound(e))
      if (errors.length === 0 || failure) throw upstream(failure?.message ?? 'the reply has no issues')
      if (ids.length === 1) return { found: [], missing: [...ids] }
      const mid = Math.ceil(ids.length / 2)
      const first = await statusBatch(apiKey, ids.slice(0, mid), signal)
      const second = await statusBatch(apiKey, ids.slice(mid), signal)
      return { found: [...first.found, ...second.found], missing: [...first.missing, ...second.missing] }
    }
    for (const e of errors) {
      if (notFound(e)) continue
      if (e.alias === null || !isRecord(data[e.alias])) throw upstream(e.message)
    }
    const found: Array<[string, TicketStatusOf]> = []
    const missing: string[] = []
    ids.forEach((id, i) => {
      const alias = `i${i}`
      if (!Object.hasOwn(data, alias)) throw upstream('the reply leaves out an issue')
      const issue = data[alias]
      if (issue === null) {
        missing.push(id)
        return
      }
      const state = isRecord(issue) && isRecord(issue.state) ? issue.state : null
      const status = state ? str(state.name) : ''
      if (!state || !status) throw upstream('the reply has an issue with no status')
      const statusId = str(state.id)
      found.push([id, statusId ? { status, statusId } : { status }])
    })
    return { found, missing }
  }

  function requireIssue(identifier: unknown): string {
    if (typeof identifier !== 'string' || !LINEAR_ISSUE_ID.test(identifier)) throw pluginError('BAD_REQUEST', `${String(identifier)} is not a Linear issue id`)
    return identifier
  }

  function requireRef(value: unknown, name: string): string {
    if (typeof value !== 'string' || value === '' || value.length > MAX_REF) throw pluginError('BAD_REQUEST', `${name} must be a Linear id of at most ${MAX_REF} characters`)
    return value
  }

  /** A reply without the issue: Linear's "Entity not found" (or no error at all) is NOT_FOUND, any other error UPSTREAM */
  function noIssue(reply: unknown, identifier: string): Error {
    const message = firstError(reply)
    if (message !== undefined && !ENTITY_NOT_FOUND.test(message)) return upstream(message)
    return pluginError('NOT_FOUND', `Linear has no issue ${identifier} (or the API key can't see it)`)
  }

  /** The worktree chips' read of one issue */
  async function readDetail(apiKey: string, identifier: string, signal?: AbortSignal): Promise<LinearIssueDetail> {
    const reply: unknown = await request<unknown>(apiKey, ISSUE_PICKER_QUERY, { id: identifier }, signal)
    const issue = isRecord(reply) && isRecord(reply.data) ? reply.data.issue : undefined
    if (!isRecord(issue)) throw noIssue(reply, identifier)
    return issueDetailFrom(issue)
  }

  /** One issueUpdate (Linear takes the identifier as the id), then the issue read again */
  async function updateIssue(identifier: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<LinearIssueDetail> {
    const apiKey = keyOrThrow()
    const reply: unknown = await request<unknown>(apiKey, ISSUE_UPDATE_MUTATION, { id: identifier, input }, signal)
    const result = isRecord(reply) && isRecord(reply.data) ? reply.data.issueUpdate : undefined
    if (!isRecord(result) || result.success !== true) throw noIssue(reply, identifier)
    return readDetail(apiKey, identifier, signal)
  }

  return {
    hasKey: () => !!options.key.get(),

    async setKey(apiKey, { ifAbsent = false } = {}) {
      if (ifAbsent) return options.key.setIfAbsent(apiKey) ? { ok: true, user: '' } : { ok: false, error: PRESENT_ERROR, present: true }
      // An unreadable secrets file fails here, before Linear sees the key.
      options.key.get()
      let viewer: { name: string }
      try {
        const { data, errors } = await graphql<{ viewer: { name: string } }>(apiKey, 'query { viewer { name } }')
        if (!data?.viewer) return { ok: false, error: errors?.[0]?.message ?? 'Invalid API key' }
        viewer = data.viewer
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      // Outside the try: a failed write is the server's error, not a rejected key.
      options.key.set(apiKey)
      return { ok: true, user: String(viewer.name) }
    },

    clearKey: () => options.key.set(null),

    async issues(ids) {
      const apiKey = options.key.get()
      if (!apiKey) return []
      const valid = [...new Set(ids.filter((id) => LINEAR_ISSUE_ID.test(id)))]
      const batches: string[][] = []
      for (let i = 0; i < valid.length; i += BATCH_SIZE) batches.push(valid.slice(i, i + BATCH_SIZE))
      return (await Promise.all(batches.map((b) => fetchBatch(apiKey, b)))).flat()
    },

    async workflowStates(signal) {
      if (signal?.aborted) throw signal.reason
      const apiKey = keyOrThrow()
      const hash = keyHash(apiKey)
      if (statusCache && statusCache.keyHash === hash && now() - statusCache.at < STATUS_CACHE_MS) return copyChoices(statusCache.statuses)
      let read = statusReads.get(hash)
      if (!read) {
        // Read without any one caller's signal (each caller's abort is its own, below); the 15 s timeout still applies
        read = readStates(apiKey).finally(() => statusReads.delete(hash))
        statusReads.set(hash, read)
      }
      return copyChoices(await abortable(read, signal))
    },

    async setStatus(identifier, name, signal) {
      if (typeof identifier !== 'string' || !LINEAR_ISSUE_ID.test(identifier)) throw pluginError('BAD_REQUEST', `${String(identifier)} is not a Linear issue id`)
      if (typeof name !== 'string' || name.trim() === '') throw pluginError('BAD_REQUEST', 'a status name is required')
      const apiKey = keyOrThrow()
      const found = await request<{ issue?: unknown }>(apiKey, ISSUE_STATES_QUERY, { id: identifier }, signal)
      const issue = found.data?.issue
      if (!isRecord(issue) || typeof issue.id !== 'string') {
        const message = found.errors?.[0]?.message
        // Linear answers an issue that isn't there (or the key can't see) with "Entity not found"
        if (message && !ENTITY_NOT_FOUND.test(message)) throw upstream(message)
        throw pluginError('NOT_FOUND', `Linear has no issue ${identifier} (or the API key can't see it)`)
      }
      const previous = isRecord(issue.state) ? str(issue.state.name) : ''
      const team: Record<string, unknown> = isRecord(issue.team) ? issue.team : {}
      const target = nodesOf(team.states).find((s) => s.name === name)
      if (!target || typeof target.id !== 'string') throw pluginError('NOT_FOUND', `${str(team.key) || 'Its team'} has no status named ${name}`)
      if (previous === name) return { previous, status: name, changed: false }
      const updated = await request<{ issueUpdate?: unknown }>(apiKey, SET_STATE_MUTATION, { id: issue.id, stateId: target.id }, signal)
      const result = updated.data?.issueUpdate
      if (!isRecord(result) || result.success !== true) throw upstream(updated.errors?.[0]?.message ?? 'the status was not changed')
      const stateNow = isRecord(result.issue) && isRecord(result.issue.state) ? str(result.issue.state.name) : ''
      return { previous, status: stateNow || name, changed: true }
    },

    async setAssignee(identifier, to, signal) {
      if (typeof identifier !== 'string' || !LINEAR_ISSUE_ID.test(identifier)) throw pluginError('BAD_REQUEST', `${String(identifier)} is not a Linear issue id`)
      const kind = isRecord(to) ? to.to : undefined
      if (kind !== 'me' && kind !== 'nobody' && kind !== 'person') throw pluginError('BAD_REQUEST', 'assign to me, nobody or a person')
      const person = kind === 'person' ? str((to as { person?: unknown }).person).trim() : ''
      if (kind === 'person' && person === '') throw pluginError('BAD_REQUEST', 'a name or email is required')
      const apiKey = keyOrThrow()
      const found = await request<{ viewer?: unknown; issue?: unknown }>(apiKey, ISSUE_ASSIGNEE_QUERY, { id: identifier, person: kind === 'person' }, signal)
      const issue = found.data?.issue
      if (!isRecord(issue) || typeof issue.id !== 'string') {
        const message = found.errors?.[0]?.message
        if (message && !ENTITY_NOT_FOUND.test(message)) throw upstream(message)
        throw pluginError('NOT_FOUND', `Linear has no issue ${identifier} (or the API key can't see it)`)
      }
      const current = isRecord(issue.assignee) && str(issue.assignee.id) ? issue.assignee : null
      const previous = current ? userFrom(current).name : ''
      let target: Record<string, unknown> | null = null
      if (kind === 'me') {
        const viewer = found.data?.viewer
        if (!isRecord(viewer) || !str(viewer.id)) throw upstream(found.errors?.[0]?.message ?? 'the reply has no viewer')
        target = viewer
      } else if (kind === 'person') {
        const team: Record<string, unknown> = isRecord(issue.team) ? issue.team : {}
        const teamName = str(team.key) || 'Its team'
        const member = memberFor(nodesOf(team.members), person, teamName)
        if (!member) throw pluginError('NOT_FOUND', `${teamName} has no member named ${person}`)
        target = member
      }
      const targetId = target ? str(target.id) : null
      if ((current ? str(current.id) : null) === targetId) return { previous, assignee: previous, changed: false }
      const updated = await request<{ issueUpdate?: unknown }>(apiKey, SET_ASSIGNEE_MUTATION, { id: issue.id, assigneeId: targetId }, signal)
      const result = updated.data?.issueUpdate
      if (!isRecord(result) || result.success !== true) throw upstream(updated.errors?.[0]?.message ?? 'the assignee was not changed')
      const now = isRecord(result.issue) && isRecord(result.issue.assignee) ? userFrom(result.issue.assignee).name : ''
      return { previous, assignee: now || (target ? userFrom(target).name : ''), changed: true }
    },

    async statusesOf(ids, signal) {
      if (!Array.isArray(ids)) throw pluginError('BAD_REQUEST', 'ids must be a list of Linear issue ids')
      const apiKey = keyOrThrow()
      const valid = [...new Set(ids.filter((id): id is string => typeof id === 'string' && LINEAR_ISSUE_ID.test(id)))]
      // A ticket Linear said is missing (for this key, in the last 10 minutes) is asked alone, so it doesn't null a
      // whole batch each call: the steady state with k missing tickets is one request per batch plus k
      const hash = keyHash(apiKey)
      if (missingMemo?.keyHash !== hash) missingMemo = { keyHash: hash, ids: new Map() }
      const memo = missingMemo
      const at = now()
      for (const [id, seen] of memo.ids) if (at - seen >= MISSING_MS) memo.ids.delete(id)
      const fresh = valid.filter((id) => !memo.ids.has(id))
      const batches: string[][] = valid.filter((id) => memo.ids.has(id)).map((id) => [id])
      for (let i = 0; i < fresh.length; i += BATCH_SIZE) batches.push(fresh.slice(i, i + BATCH_SIZE))
      const results = await Promise.all(batches.map((b) => statusBatch(apiKey, b, signal)))
      const answer: Record<string, TicketStatusOf> = {}
      for (const { found, missing } of results) {
        for (const [id, status] of found) {
          answer[id] = status
          memo.ids.delete(id)
        }
        for (const id of missing) memo.ids.set(id, now())
      }
      return answer
    },

    async detailsOf(ids, signal) {
      if (!Array.isArray(ids)) throw pluginError('BAD_REQUEST', 'ids must be a list of Linear issue ids')
      const apiKey = keyOrThrow()
      const valid = [...new Set(ids.filter((id): id is string => typeof id === 'string' && LINEAR_ISSUE_ID.test(id)))]
      if (valid.length === 0) return {}
      signal?.throwIfAborted()
      const me = await viewerId(apiKey, signal)
      const answer: Record<string, TicketDetails> = {}
      for (const id of valid) {
        signal?.throwIfAborted()
        const found: unknown = await request<unknown>(apiKey, ISSUE_DETAILS_QUERY, { id }, signal)
        const data = isRecord(found) && isRecord(found.data) ? found.data : null
        const issue = data ? data.issue : undefined
        if (!isRecord(issue)) {
          const message = firstError(found)
          // Only Linear's "Entity not found" (no such issue, or the key can't see it) leaves an issue out; any other
          // reply without the issue is a failure, so a step never reads a ticket as gone when Linear only failed
          if (message !== undefined && ENTITY_NOT_FOUND.test(message)) continue
          throw upstream(message ?? 'the reply has no issue')
        }
        answer[id] = detailsFrom(issue, me)
      }
      return answer
    },

    async search(filter, signal) {
      // An already-aborted call rejects with its abort before anything else (no key check, no empty answer)
      signal?.throwIfAborted()
      if (!isRecord(filter) || !Array.isArray(filter.statuses)) throw pluginError('BAD_REQUEST', 'statuses must be a list of status names')
      const apiKey = keyOrThrow()
      const statuses = [...new Set(filter.statuses.filter((s): s is string => typeof s === 'string' && s.trim() !== ''))]
      if (statuses.length === 0) return []
      const where: Record<string, unknown> = { state: { name: { in: statuses } } }
      if (filter.assignedToMe === true) where.assignee = { isMe: { eq: true } }
      if (typeof filter.updatedSince === 'number' && Number.isFinite(filter.updatedSince)) where.updatedAt = { gte: new Date(filter.updatedSince).toISOString() }
      const reply: unknown = await request<unknown>(apiKey, SEARCH_QUERY, { filter: where, first: MAX_TICKET_SEARCH }, signal)
      const data = isRecord(reply) && isRecord(reply.data) ? reply.data : null
      const connection = data && isRecord(data.issues) ? data.issues : null
      if (!connection || !Array.isArray(connection.nodes)) throw upstream(firstError(reply) ?? 'the reply has no issues')
      const out: TicketSummary[] = []
      for (const node of connection.nodes) {
        if (out.length >= MAX_TICKET_SEARCH) break
        if (!isRecord(node)) continue
        const summary = summaryFrom(node)
        if (summary) out.push(summary)
      }
      return out
    },

    async issueDetail(identifier, signal) {
      const id = requireIssue(identifier)
      return readDetail(keyOrThrow(), id, signal)
    },

    async setIssueState(identifier, stateId, signal) {
      const id = requireIssue(identifier)
      return updateIssue(id, { stateId: requireRef(stateId, 'stateId') }, signal)
    },

    async setIssueAssignee(identifier, assigneeId, signal) {
      const id = requireIssue(identifier)
      return updateIssue(id, { assigneeId: assigneeId === null ? null : requireRef(assigneeId, 'assigneeId') }, signal)
    }
  }
}
