// Worker servers: home's link to one worker for one home project (spec sections 1, 3, 5). It
// binds the worker project, mirrors its topic, polls the worker's load, and relays ptys (Task 9).
import { isLabel, MAX_TAGS, osLabelOf, type ServerLabels } from '../../../src/shared/serverLabels.ts'
import { projectTopic } from '../../../src/shared/model/topics.ts'
import type { Project, Repository, WorkerEntry, WorkerStatus } from '../../../src/shared/model/types'
import { CAPABILITY, type BridgedToolWire, type WorkerToolCallEventWire } from '../../../src/shared/protocolV2.ts'
import { ClientError, TopicMirror, type ServerConnection, type ServerEvent, type StatusChange, type WelcomeInfo } from '../../../src/shared/client/index.ts'
import type { WorkerView } from './overlay.ts'
import { encodePtyId } from './ptyIds.ts'
import { SINK_HIGH_WATER, type TerminalSink } from '../sessions/terminalHost.ts'
import { isQueryReply } from '../sessions/status.ts'
import { codedError } from '../errors.ts'
import { pickWorkerSettings } from './settings.ts'
import { WORKER_CLIENT_CAPS } from '../../../src/shared/workerRows.ts'
import { publishedLoad } from './load.ts'

export const LOAD_POLL_MS = 15_000
/** A failed worker.bind on a live connection retries after 5 s, doubling to 60 s */
export const BIND_RETRY_MIN_MS = 5_000
export const BIND_RETRY_MAX_MS = 60_000

export interface LinkDeps {
  homeServerId: string
  homeProjectId: string
  /** The home project now (name, repositories and the synced settings, for worker.bind; settings absent: none sent) */
  homeProject: () => Pick<Project, 'name' | 'repositories'> & { settings?: Project['settings'] }
  /** Each home repository's origin, normalized, or null (`readOrigin(repo.path)` in production) */
  originOf: (repo: Repository) => Promise<string | null>
  /** Builds the connection (tests pass a fake) */
  connect: (url: string, token: string) => ServerConnection
  /**
   * Called whenever the view changes. It may fire synchronously from the constructor (the
   * connection's socket factory throwing gives an 'error' status at once): tolerate that.
   */
  onChange: () => void
  /** The worker's server name changed (from a welcome): the hub saves it to `Project.workers` */
  onName?: (name: string) => void
  /**
   * The name of another link of the same home project that already reached this worker's server
   * (the same serverId under another URL), or undefined. Asked on each welcome, before binding:
   * a duplicate goes 'incompatible' and never binds.
   */
  duplicateOf?: (serverId: string) => string | undefined
  /**
   * Worker servers 2a: home's MCP tools for this project, sent with each bind to a worker whose
   * welcome lists `workerTools`; undefined (home has no MCP): none sent.
   */
  homeTools?: () => { tools: BridgedToolWire[]; instructions: string } | undefined
  /** Worker servers 2a: an agent on the worker called a home tool (a `worker.toolCall` for the bound project, its shape checked) */
  onToolCall?: (call: WorkerToolCallEventWire) => void
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A worker's labels are untrusted: valid labels only, capped. */
function sanitizeLabels(l: ServerLabels): ServerLabels {
  return { detected: l.detected.filter(isLabel).slice(0, 128), custom: l.custom.filter(isLabel).slice(0, MAX_TAGS) }
}

/** A `server.labelsChanged` payload's labels, or null */
function labelsOf(payload: unknown): ServerLabels | null {
  const labels = isPlainObject(payload) ? payload.labels : undefined
  if (!isPlainObject(labels)) return null
  const { detected, custom } = labels
  if (!Array.isArray(detected) || !Array.isArray(custom) || ![...detected, ...custom].every((x) => typeof x === 'string')) return null
  return sanitizeLabels({ detected: detected as string[], custom: custom as string[] })
}

const sameLabels = (a: ServerLabels, b: ServerLabels): boolean =>
  a.detected.join('\n') === b.detected.join('\n') && a.custom.join('\n') === b.custom.join('\n')

/** A `worker.toolCall` payload with the wire shape, or null */
function toolCallOf(payload: unknown): WorkerToolCallEventWire | null {
  if (!isPlainObject(payload)) return null
  const { projectId, callId, tool, args } = payload
  if (typeof projectId !== 'string' || typeof callId !== 'string' || typeof tool !== 'string' || !isPlainObject(args)) return null
  return { projectId, callId, tool, args }
}

/** Bounds on a worker project home mirrors: a bigger one is refused like a malformed one. */
export const MAX_WORKER_WORKTREES = 5000
export const MAX_WORKER_SESSIONS = 5000

/**
 * What is wrong with a worker's project snapshot, as far as home reads it (the overlay and the
 * ownership index), or null. Bounds the worktree and session counts.
 */
export function workerProjectProblem(value: unknown): string | null {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  if (!isObj(value)) return 'not an object'
  if (!Array.isArray(value.repositories)) return 'repositories is not an array'
  let worktrees = 0
  let sessions = 0
  for (const [i, r] of value.repositories.entries()) {
    if (!isObj(r) || typeof r.id !== 'string' || !Array.isArray(r.worktrees)) return `repositories[${i}] needs a string id and a worktrees array`
    for (const [j, w] of r.worktrees.entries()) {
      if (!isObj(w) || typeof w.id !== 'string' || typeof w.isMain !== 'boolean' || !Array.isArray(w.sessions)) return `repositories[${i}].worktrees[${j}] needs a string id, isMain and a sessions array`
      if (w.branch !== undefined && typeof w.branch !== 'string') return `repositories[${i}].worktrees[${j}].branch is not a string`
      if (++worktrees > MAX_WORKER_WORKTREES) return `more than ${MAX_WORKER_WORKTREES} worktrees`
      for (const [k, ses] of w.sessions.entries()) {
        if (!isObj(ses) || typeof ses.id !== 'string' || (ses.ptyId !== undefined && typeof ses.ptyId !== 'string')) return `repositories[${i}].worktrees[${j}].sessions[${k}] needs a string id`
        if (++sessions > MAX_WORKER_SESSIONS) return `more than ${MAX_WORKER_SESSIONS} sessions`
      }
    }
  }
  return null
}

/** A relayed pty event: only its known fields (PtyDataEventWire, PtyExitEventWire, PtyResizedEventWire), with home's pty id. */
function relayedPayload(event: 'pty.data' | 'pty.exit' | 'pty.resized', p: Record<string, unknown>, ptyId: string): Record<string, unknown> {
  if (event === 'pty.data') return { ptyId, seq: p.seq, data: p.data, ...(p.replay === true ? { replay: true } : {}) }
  if (event === 'pty.exit') return { ptyId, exitCode: p.exitCode }
  return { ptyId, cols: p.cols, rows: p.rows }
}

/** Home's clients of one worker pty (the relay, spec section 4) */
interface RelayEntry {
  /** Attached through home, in attach order: the first is the reply owner */
  attached: Set<TerminalSink>
  /** The one attach in flight (attaches are serialized), or null */
  pending: TerminalSink | null
  /** The pending attach's replay has begun: live output reaches it from then on (none is lost before it) */
  replayStarted: boolean
  /** Clients whose attach waits its turn, with how many attaches each has waiting */
  queued: Map<TerminalSink, number>
  /** The pty's attaches run one at a time */
  queue: Promise<unknown>
  /** Attaches queued or in flight */
  waiting: number
  /** Home is attached to the pty on the worker */
  onWorker: boolean
  /** Why the entry ended while attaches still waited: the pty exited, or the worker connection went */
  ended: 'exit' | 'drop' | null
}

export class WorkerLink {
  /** The link's own copy of the entry, as given; never mutated (the current name is `view().name`) */
  readonly entry: WorkerEntry
  readonly index: number
  readonly conn: ServerConnection
  readonly mirror: TopicMirror
  private readonly deps: LinkDeps
  private name: string
  private status: WorkerStatus = { state: 'connecting' }
  private project: Project | null = null
  private workerProjectId: string | null = null
  private repoMap: Record<string, string> = {}
  private unsubscribe: (() => void) | null = null
  private loadTimer: unknown = null
  /**
   * Bumped on every welcome, drop, rebind, new token and close: a bind (or bind retry) that
   * finishes under an older generation is dropped. Use `nextGeneration()`.
   */
  private generation = 0
  private retryTimer: unknown = null
  private retryDelay = BIND_RETRY_MIN_MS
  private closed = false
  /** The worker's serverId, from its last welcome */
  private workerServerId: string | null = null
  /** The worker's last welcome listed `workerTools`: binds send home's tools */
  private workerTools = false
  /** The worker's welcome capabilities (2c-1: what home may forward to it) */
  private capabilities: readonly string[] = []
  /** The worker's labels (server labels L), from its welcome and `server.labelsChanged`; null before the first welcome */
  private labels: ServerLabels | null = null
  private labelsReadOnly = false
  /** The worker's last snapshot or patch could not be read (workerProjectProblem) */
  private malformed = false
  /** Worker pty id → home's clients attached to it through this link */
  private readonly relays = new Map<string, RelayEntry>()

  /** `noTokenMessage`: the needs-auth message when `token` is '' (default: no token stored). */
  constructor(entry: WorkerEntry, index: number, token: string, deps: LinkDeps, noTokenMessage?: string) {
    this.entry = entry
    this.index = index
    this.deps = deps
    this.name = entry.name
    this.conn = deps.connect(entry.url, token)
    // The mirror registers its listeners first, so on a welcome it has resubscribed the bound
    // topic before onWelcome runs, and on topic.ended it has marked the topic ended.
    this.mirror = new TopicMirror(this.conn)
    this.conn.on('status', (s) => this.onStatus(s))
    this.conn.on('welcome', (w) => void this.onWelcome(w))
    this.conn.on('event', (e) => this.onEvent(e))
    if (token === '') {
      this.status = { state: 'needs-auth', message: noTokenMessage ?? 'no token stored for this worker' }
      return
    }
    this.conn.connect()
  }

  /** The worker's serverId as its last welcome gave it; null before the first */
  get serverId(): string | null {
    return this.workerServerId
  }

  /** The worker's project id, once bound */
  get boundProjectId(): string | null {
    return this.workerProjectId
  }

  /** 2c-1: the worker's welcome said it has this capability (false before its first welcome) */
  has(capability: string): boolean {
    return this.capabilities.includes(capability)
  }

  view(): WorkerView {
    // 2c-2b: the worker capabilities clients gate on, from its last welcome (kept while offline, as its labels)
    const caps = this.capabilities.filter((c) => WORKER_CLIENT_CAPS.includes(c))
    const status = this.labels ? { ...this.status, labels: this.labels, ...(this.labelsReadOnly ? { labelsReadOnly: true } : {}) } : this.status
    return {
      workerId: this.entry.id,
      name: this.name,
      index: this.index,
      project: this.project,
      offline: this.status.state !== 'connected',
      repoMap: this.repoMap,
      status: caps.length > 0 ? { ...status, capabilities: caps } : status
    }
  }

  /** A new token (re-attach): reconnects now, also after an empty-token start that never connected. */
  setToken(token: string): void {
    if (this.closed) return
    this.nextGeneration()
    this.stopLoad()
    this.set({ state: 'connecting' })
    this.conn.setToken(token)
  }

  /**
   * Home's synced settings changed: bind again now, which sends them (the worker replaces its copy).
   * Only on a live connection past its welcome; otherwise the next welcome's bind sends them.
   */
  rebind(): void {
    if (this.closed || this.conn.status !== 'connected' || this.workerServerId === null) return
    const state = this.status.state
    if (state === 'incompatible' || state === 'needs-auth') return
    void this.bind(this.nextGeneration())
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.clearRelays()
    this.nextGeneration()
    this.stopLoad()
    this.unsubscribe?.()
    this.unsubscribe = null
    this.conn.close()
  }

  private nextGeneration(): number {
    this.cancelRetry()
    return ++this.generation
  }

  private set(status: WorkerStatus): void {
    this.status = status
    this.deps.onChange()
  }

  private onEvent({ event, payload }: ServerEvent): void {
    if (this.closed) return
    if (event === 'pty.data' || event === 'pty.exit' || event === 'pty.resized') this.relayEvent(event, payload)
    else if (event === 'topic.ended') this.onTopicEnded(payload)
    else if (event === 'server.labelsChanged') {
      const next = labelsOf(payload)
      if (!next || (this.labels && sameLabels(this.labels, next))) return
      this.labels = next
      this.labelsReadOnly = false
      this.deps.onChange()
    } else if (event === 'worker.toolCall') {
      const call = toolCallOf(payload)
      if (call && this.workerProjectId !== null && call.projectId === this.workerProjectId) this.deps.onToolCall?.(call)
    }
  }

  // ── The pty relay ──

  /**
   * One worker pty's event to home's clients, its id as home publishes it. A replay chunk goes to
   * the client whose attach is in flight (the worker replays on each attach of home's one
   * connection); live output to the attached clients, and to the attaching one once its replay
   * began (before, the replay will carry it); exit and resize to all. Exit ends the entry.
   */
  private relayEvent(event: 'pty.data' | 'pty.exit' | 'pty.resized', payload: unknown): void {
    const p = payload as { ptyId?: unknown; replay?: unknown } | null
    if (!p || typeof p.ptyId !== 'string') return
    const entry = this.relays.get(p.ptyId)
    if (!entry) return
    const out = relayedPayload(event, p as Record<string, unknown>, encodePtyId(this.index, p.ptyId))
    const targets = new Set<TerminalSink>()
    if (event === 'pty.data' && p.replay === true) {
      if (entry.pending) {
        entry.replayStarted = true
        targets.add(entry.pending)
      }
    } else {
      for (const sink of entry.attached) targets.add(sink)
      if (entry.pending && (event !== 'pty.data' || entry.replayStarted)) targets.add(entry.pending)
    }
    for (const sink of targets) sink.send(event, out as never)
    if (event === 'pty.exit') {
      entry.ended = 'exit'
      this.relays.delete(p.ptyId)
    }
  }

  private newEntry(ptyId: string): RelayEntry {
    const entry: RelayEntry = { attached: new Set(), pending: null, replayStarted: false, queued: new Map(), queue: Promise.resolve(), waiting: 0, onWorker: false, ended: null }
    this.relays.set(ptyId, entry)
    return entry
  }

  /**
   * A home client attaches to worker pty `ptyId` (the worker's own id): home attaches on the worker
   * (once per client attach, one at a time per pty, so each replay reaches only its own client).
   * Resolves with the worker's PtyInfo, its id re-encoded. CONGESTED, as home's own attach, when
   * the client's connection has a large backlog unsent.
   */
  attachPty(ptyId: string, sink: TerminalSink): Promise<unknown> {
    if (sink.bufferedAmount() > SINK_HIGH_WATER) return Promise.reject(codedError('CONGESTED', 'the connection is congested; try again'))
    const e = this.relays.get(ptyId) ?? this.newEntry(ptyId)
    e.waiting++
    e.queued.set(sink, (e.queued.get(sink) ?? 0) + 1)
    const run = async (): Promise<unknown> => {
      try {
        const left = e.queued.get(sink)
        // Detached or disconnected while waiting its turn: nothing is sent.
        if (left === undefined) throw codedError('PTY_NOT_FOUND', `detached from ${ptyId} before the attach ran`)
        if (left > 1) e.queued.set(sink, left - 1)
        else e.queued.delete(sink)
        if (this.relays.get(ptyId) !== e) {
          if (e.ended === 'exit') throw codedError('PTY_NOT_FOUND', `No such pty: ${ptyId}`)
          throw new ClientError('NOT_CONNECTED', `worker ${this.name} is not connected`)
        }
        if (sink.bufferedAmount() > SINK_HIGH_WATER) throw codedError('CONGESTED', 'the connection is congested; try again')
        e.pending = sink
        e.replayStarted = false
        const info = (await this.conn.request('pty.attach', { ptyId })) as unknown
        if (this.relays.get(ptyId) === e) {
          e.onWorker = true
          // Not if the client detached while its attach was in flight
          if (e.pending === sink) e.attached.add(sink)
        }
        const i = info as { ptyId?: unknown } | null
        return i && typeof i === 'object' && typeof i.ptyId === 'string' ? { ...i, ptyId: encodePtyId(this.index, i.ptyId) } : info
      } finally {
        if (e.pending === sink) e.pending = null
        e.waiting--
        void this.settle(ptyId, e)
      }
    }
    const next = e.queue.then(run, run)
    e.queue = next.catch(() => {})
    return next
  }

  /** A home client detaches (also its waiting attaches); when none is left, home detaches on the worker. */
  async detachPty(ptyId: string, sink: TerminalSink): Promise<void> {
    const entry = this.relays.get(ptyId)
    if (!entry) return
    entry.attached.delete(sink)
    entry.queued.delete(sink)
    if (entry.pending === sink) entry.pending = null
    await this.settle(ptyId, entry)
  }

  /** With no client attached or attaching: detach home on the worker (if attached there), and drop the entry once no attach waits. */
  private async settle(ptyId: string, e: RelayEntry): Promise<void> {
    if (this.relays.get(ptyId) !== e || e.attached.size > 0 || e.pending !== null) return
    if (e.waiting === 0) this.relays.delete(ptyId)
    if (!e.onWorker) return
    e.onWorker = false
    await this.conn.request('pty.detach', { ptyId }).catch(() => {})
  }

  /**
   * `pty.write` / `pty.resize` from a home client attached to the pty, sent with the worker's id.
   * Home is the worker's one connection, so it applies the reply-owner rule itself (as
   * TerminalHost.writeFrom): data that is only query replies goes through from the earliest
   * client still attached, and is dropped (answered null) from any other.
   */
  ptyRequest(method: 'pty.write' | 'pty.resize', ptyId: string, params: Record<string, unknown>, sink: TerminalSink): Promise<unknown> {
    const entry = this.relays.get(ptyId)
    if (!entry?.attached.has(sink)) return Promise.reject(codedError('BAD_REQUEST', 'attach to the pty first'))
    if (method === 'pty.write' && typeof params.data === 'string' && isQueryReply(params.data) && entry.attached.values().next().value !== sink) {
      return Promise.resolve(null)
    }
    return this.conn.request(method, { ...params, ptyId } as never)
  }

  /** A home client's connection closed: every worker pty it held or waited to attach. */
  dropSink(sink: TerminalSink): void {
    for (const [ptyId, entry] of [...this.relays]) {
      if (entry.attached.has(sink) || entry.pending === sink || entry.queued.has(sink)) void this.detachPty(ptyId, sink)
    }
  }

  /**
   * The worker connection dropped (or a new one began): its attaches are gone on the worker. Cleared
   * silently: the worker's rows lose their ptys while offline, so clients detach, and attach again
   * (a fresh replay) when the rows have them back.
   */
  private clearRelays(): void {
    for (const entry of this.relays.values()) entry.ended = 'drop'
    this.relays.clear()
  }

  private onStatus({ status, message }: StatusChange): void {
    if (this.closed) return
    // 'connected' comes just before the welcome, which binds; 'connecting' is a reconnect attempt
    // and keeps the state until it succeeds; 'closed' is only ever ours.
    if (status === 'connected' || status === 'connecting' || status === 'closed') return
    this.clearRelays()
    this.nextGeneration()
    this.stopLoad()
    if (status === 'needs-auth') this.set({ state: 'needs-auth', message })
    else if (status === 'incompatible') this.setIncompatible(message)
    // 'disconnected' or 'error': rows stay (with the last load) and show offline until the next welcome binds.
    else if (this.status.state === 'offline' && this.status.message === message) return
    else if (this.status.state === 'connected' || this.status.state === 'connecting' || this.status.state === 'offline') {
      this.set({ ...this.status, state: 'offline', message })
    }
  }

  private async onWelcome(w: WelcomeInfo): Promise<void> {
    if (this.closed) return
    this.clearRelays()
    const generation = this.nextGeneration()
    this.stopLoad()
    if (w.serverId === this.deps.homeServerId) return this.setIncompatible('this is the home server')
    if (!w.capabilities.includes(CAPABILITY.worker)) return this.setIncompatible('this server is too old for worker servers')
    this.workerServerId = w.serverId
    this.workerTools = w.capabilities.includes(CAPABILITY.workerTools)
    this.capabilities = [...w.capabilities]
    if (w.labels) {
      this.labels = sanitizeLabels(w.labels)
      this.labelsReadOnly = false
    } else {
      const os = osLabelOf(w.platform)
      this.labels = { detected: os ? [os] : [], custom: [] }
      this.labelsReadOnly = true
    }
    const other = this.deps.duplicateOf?.(w.serverId)
    if (other !== undefined) return this.setIncompatible(`already attached as ${other}`)
    if (w.serverName && w.serverName !== this.name) {
      this.name = w.serverName
      this.deps.onName?.(w.serverName)
    }
    this.retryDelay = BIND_RETRY_MIN_MS
    await this.bind(generation)
  }

  /**
   * Incompatible: stop mirroring (the rows stay as they were, offline). The socket deliberately
   * stays open, so a worker upgraded in place recovers on its next welcome, which binds and
   * subscribes again.
   */
  private setIncompatible(message: string): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.set({ state: 'incompatible', message })
  }

  /** The worker deleted the bound project: its rows go, and binding again makes a new one. */
  private onTopicEnded(payload: unknown): void {
    const topic = (payload as { topic?: unknown } | null)?.topic
    if (!this.workerProjectId || topic !== projectTopic(this.workerProjectId)) return
    this.unsubscribe?.()
    this.unsubscribe = null
    this.workerProjectId = null
    this.project = null
    this.stopLoad()
    const generation = this.nextGeneration()
    this.deps.onChange()
    if (this.conn.status === 'connected') void this.bind(generation)
  }

  /**
   * worker.bind, then subscribes to the worker project unless already subscribed to it (after a
   * reconnect the mirror has resubscribed it itself). A failure is offline; on a live connection
   * it retries with back-off (5 s doubling to 60 s), otherwise the next welcome binds.
   */
  private async bind(generation: number): Promise<void> {
    try {
      const home = this.deps.homeProject()
      // An older worker may refuse unknown bind params, and has no bridge anyway.
      const tools = this.workerTools ? this.deps.homeTools?.() : undefined
      const repos = await Promise.all(home.repositories.map(async (r) => ({ repoId: r.id, origin: await this.deps.originOf(r) })))
      if (generation !== this.generation) return
      const bound = await this.conn.request('worker.bind', {
        homeServerId: this.deps.homeServerId,
        homeProjectId: this.deps.homeProjectId,
        homeProjectName: home.name,
        repos,
        ...(home.settings ? { settings: pickWorkerSettings(home.settings) } : {}),
        ...(tools ? { homeTools: tools.tools, homeInstructions: tools.instructions } : {})
      })
      if (generation !== this.generation) return
      this.repoMap = Object.fromEntries(bound.repos.flatMap((r) => (r.repoId ? [[r.homeRepoId, r.repoId]] : [])))
      const unmatchedRepoIds = bound.repos.filter((r) => !r.repoId).map((r) => r.homeRepoId)
      if (this.workerProjectId !== bound.projectId || !this.unsubscribe) this.subscribe(bound.projectId)
      this.retryDelay = BIND_RETRY_MIN_MS
      const { load } = this.status
      this.set({ state: 'connected', ...(unmatchedRepoIds.length ? { unmatchedRepoIds } : {}), ...(load ? { load } : {}) })
      this.startLoad()
    } catch (err) {
      if (generation !== this.generation) return
      this.stopLoad()
      this.set({ state: 'offline', message: (err as Error).message })
      if (this.conn.status === 'connected') this.scheduleRetry(generation)
    }
  }

  private scheduleRetry(generation: number): void {
    this.cancelRetry()
    const delay = this.retryDelay
    this.retryDelay = Math.min(delay * 2, BIND_RETRY_MAX_MS)
    this.retryTimer = this.conn.timers.setTimeout(() => {
      this.retryTimer = null
      if (generation === this.generation && !this.closed && this.conn.status === 'connected') void this.bind(generation)
    }, delay)
  }

  private cancelRetry(): void {
    if (this.retryTimer === null) return
    this.conn.timers.clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private subscribe(projectId: string): void {
    this.unsubscribe?.()
    this.workerProjectId = projectId
    const topic = projectTopic(projectId)
    this.unsubscribe = this.mirror.subscribe(topic, (u) => {
      // Errors (NOT_FOUND, TOPIC_ENDED, CLOSED) keep the last rows; topic.ended rebinds.
      if ('error' in u || this.workerProjectId !== projectId) return
      const problem = workerProjectProblem(u.snapshot)
      if (problem) {
        // The last good rows stay; the link shows offline until a good snapshot or patch comes.
        if (!this.malformed) console.warn(`[workers] worker ${this.name}: its project cannot be read: ${problem}`)
        this.malformed = true
        if (this.status.state === 'connected' || this.status.state === 'offline') this.set({ ...this.status, state: 'offline', message: `home cannot read the worker's project: ${problem}` })
        return
      }
      this.project = u.snapshot as Project
      if (this.malformed) {
        this.malformed = false
        if (this.status.state === 'offline') {
          const { message: _m, ...rest } = this.status
          this.status = { ...rest, state: 'connected' }
        }
      }
      this.deps.onChange()
    })
  }

  private startLoad(): void {
    if (this.loadTimer !== null) return
    const poll = (): void => {
      this.conn.request('server.load', {}).then(
        (answer) => {
          if (this.closed || this.loadTimer === null || this.status.state !== 'connected') return
          const load = publishedLoad(answer)
          const was = this.status.load
          if (was && was.runningAgents === load.runningAgents && was.loadavg1 === load.loadavg1 && was.cpus === load.cpus) return
          this.set({ ...this.status, load })
        },
        () => {} // a missed poll keeps the last value; the next one tries again
      )
    }
    this.loadTimer = this.conn.timers.setInterval(poll, LOAD_POLL_MS)
    poll()
  }

  private stopLoad(): void {
    if (this.loadTimer === null) return
    this.conn.timers.clearInterval(this.loadTimer)
    this.loadTimer = null
  }
}
