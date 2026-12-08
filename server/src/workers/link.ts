// Worker servers: home's link to one worker for one home project (spec sections 1, 3, 5). It
// binds the worker project, mirrors its topic, polls the worker's load, and relays ptys (Task 9).
import { projectTopic } from '../../../src/shared/model/topics.ts'
import type { Project, Repository, WorkerEntry, WorkerStatus } from '../../../src/shared/model/types'
import { CAPABILITY } from '../../../src/shared/protocolV2.ts'
import { TopicMirror, type ServerConnection, type ServerEvent, type StatusChange, type WelcomeInfo } from '../../../src/shared/client/index.ts'
import type { WorkerView } from './overlay.ts'

export const LOAD_POLL_MS = 15_000

export interface LinkDeps {
  homeServerId: string
  homeProjectId: string
  /** The home project now (name and repositories, for worker.bind) */
  homeProject: () => Pick<Project, 'name' | 'repositories'>
  /** Each home repository's origin, normalized, or null (`readOrigin(repo.path)` in production) */
  originOf: (repo: Repository) => Promise<string | null>
  /** Builds the connection (tests pass a fake) */
  connect: (url: string, token: string) => ServerConnection
  /** Called whenever the view changes */
  onChange: () => void
}

export class WorkerLink {
  readonly entry: WorkerEntry
  readonly index: number
  readonly conn: ServerConnection
  readonly mirror: TopicMirror
  private readonly deps: LinkDeps
  private status: WorkerStatus = { state: 'connecting' }
  private project: Project | null = null
  private workerProjectId: string | null = null
  private repoMap: Record<string, string> = {}
  private unsubscribe: (() => void) | null = null
  private loadTimer: unknown = null
  /** Bumped on every welcome and every drop: a bind that finishes under an older one is dropped */
  private generation = 0
  private closed = false

  constructor(entry: WorkerEntry, index: number, token: string, deps: LinkDeps) {
    this.entry = entry
    this.index = index
    this.deps = deps
    this.conn = deps.connect(entry.url, token)
    // The mirror registers its listeners first, so on a welcome it has resubscribed the bound
    // topic before onWelcome runs, and on topic.ended it has marked the topic ended.
    this.mirror = new TopicMirror(this.conn)
    this.conn.on('status', (s) => this.onStatus(s))
    this.conn.on('welcome', (w) => void this.onWelcome(w))
    this.conn.on('event', (e) => this.onEvent(e))
    if (token === '') {
      this.status = { state: 'needs-auth', message: 'no token stored for this worker' }
      return
    }
    this.conn.connect()
  }

  /** The worker's project id, once bound */
  get boundProjectId(): string | null {
    return this.workerProjectId
  }

  view(): WorkerView {
    return {
      workerId: this.entry.id,
      name: this.entry.name,
      index: this.index,
      project: this.project,
      offline: this.status.state !== 'connected',
      repoMap: this.repoMap,
      status: this.status
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.generation++
    this.stopLoad()
    this.unsubscribe?.()
    this.unsubscribe = null
    this.conn.close()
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
    this.generation++
    this.stopLoad()
    if (status === 'needs-auth') this.set({ state: 'needs-auth', message })
    else if (status === 'incompatible') this.set({ state: 'incompatible', message })
    // 'disconnected' or 'error': rows stay (with the last load) and show offline until the next welcome binds.
    else if (this.status.state === 'connected' || this.status.state === 'connecting' || this.status.state === 'offline') {
      this.set({ ...this.status, state: 'offline', message })
    }
  }

  private async onWelcome(w: WelcomeInfo): Promise<void> {
    if (this.closed) return
    const generation = ++this.generation
    if (w.serverId === this.deps.homeServerId) return this.set({ state: 'incompatible', message: 'this is the home server' })
    if (!w.capabilities.includes(CAPABILITY.worker)) return this.set({ state: 'incompatible', message: 'this server is too old for worker servers' })
    if (w.serverName) this.entry.name = w.serverName
    await this.bind(generation)
  }

  /** The worker deleted the bound project: its rows go, and binding again makes a new one. */
  private onTopicEnded(payload: unknown): void {
    const topic = (payload as { topic?: unknown } | null)?.topic
    if (!this.workerProjectId || topic !== projectTopic(this.workerProjectId)) return
    this.unsubscribe?.()
    this.unsubscribe = null
    this.workerProjectId = null
    this.project = null
    this.deps.onChange()
    if (this.conn.status === 'connected') void this.bind(this.generation)
  }

  /**
   * worker.bind, then subscribes to the worker project unless already subscribed to it (after a
   * reconnect the mirror has resubscribed it itself). A failure is offline until the next welcome.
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
        repos
      })
      if (generation !== this.generation) return
      this.repoMap = Object.fromEntries(bound.repos.flatMap((r) => (r.repoId ? [[r.homeRepoId, r.repoId]] : [])))
      const unmatchedRepoIds = bound.repos.filter((r) => !r.repoId).map((r) => r.homeRepoId)
      if (this.workerProjectId !== bound.projectId || !this.unsubscribe) this.subscribe(bound.projectId)
      const { load } = this.status
      this.set({ state: 'connected', ...(unmatchedRepoIds.length ? { unmatchedRepoIds } : {}), ...(load ? { load } : {}) })
      this.startLoad()
    } catch (err) {
      if (generation !== this.generation) return
      this.set({ state: 'offline', message: (err as Error).message })
    }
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
          if (!this.closed && this.loadTimer !== null && this.status.state === 'connected') this.set({ ...this.status, load })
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
