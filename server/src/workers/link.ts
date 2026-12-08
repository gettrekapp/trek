// Worker servers: home's link to one worker for one home project (spec sections 1, 3, 5). It
// binds the worker project, mirrors its topic, polls the worker's load, and relays ptys (Task 9).
import { projectTopic } from '../../../src/shared/model/topics.ts'
import type { Project, Repository, WorkerEntry, WorkerStatus } from '../../../src/shared/model/types'
import { CAPABILITY } from '../../../src/shared/protocolV2.ts'
import { TopicMirror, type ServerConnection, type ServerEvent, type StatusChange, type WelcomeInfo } from '../../../src/shared/client/index.ts'
import type { WorkerView } from './overlay.ts'
import { pickWorkerSettings } from './settings.ts'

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

  view(): WorkerView {
    return {
      workerId: this.entry.id,
      name: this.name,
      index: this.index,
      project: this.project,
      offline: this.status.state !== 'connected',
      repoMap: this.repoMap,
      status: this.status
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
    if (event === 'topic.ended') this.onTopicEnded(payload)
  }

  private onStatus({ status, message }: StatusChange): void {
    if (this.closed) return
    // 'connected' comes just before the welcome, which binds; 'connecting' is a reconnect attempt
    // and keeps the state until it succeeds; 'closed' is only ever ours.
    if (status === 'connected' || status === 'connecting' || status === 'closed') return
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
    const generation = this.nextGeneration()
    this.stopLoad()
    if (w.serverId === this.deps.homeServerId) return this.setIncompatible('this is the home server')
    if (!w.capabilities.includes(CAPABILITY.worker)) return this.setIncompatible('this server is too old for worker servers')
    this.workerServerId = w.serverId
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
      const repos = await Promise.all(home.repositories.map(async (r) => ({ repoId: r.id, origin: await this.deps.originOf(r) })))
      if (generation !== this.generation) return
      const bound = await this.conn.request('worker.bind', {
        homeServerId: this.deps.homeServerId,
        homeProjectId: this.deps.homeProjectId,
        homeProjectName: home.name,
        repos,
        ...(home.settings ? { settings: pickWorkerSettings(home.settings) } : {})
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
      this.project = u.snapshot as Project
      this.deps.onChange()
    })
  }

  private startLoad(): void {
    if (this.loadTimer !== null) return
    const poll = (): void => {
      this.conn.request('server.load', {}).then(
        (load) => {
          if (this.closed || this.loadTimer === null || this.status.state !== 'connected') return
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
