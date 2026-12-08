// Worker servers, home side (spec sections 1, 2, 5): every project's links to its workers, the
// overlay ProjectState publishes (decorate), and attaching, detaching and re-attaching workers.
// Routing wire calls to workers (the forwarder, route()) is added below in its own section.
//
// Security: a worker token is a full-access token on the worker (tokens carry no scope), kept only
// in home's 0600 secrets file. `project.attachWorker` makes home connect out to whatever URL the
// caller gives, with that token; any signed-in client can already do as much on this machine. Only
// the wire dispatch context gets `workers`: MCP tools, workflows and automations never see it.
import type { Project, ServerLoad, WorkerEntry } from '../../../src/shared/model/types'
import type { Timers } from '../../../src/shared/client/socket.ts'
import { codedError } from '../errors.ts'
import type { ProjectState } from '../projects/state.ts'
import type { SecretFile } from '../secrets.ts'
import type { WorkerLink } from './link.ts'
import { composeProject, ownershipIndex, type OwnershipIndex } from './overlay.ts'

/** A worker's token in home's secrets file */
export const workerSecretName = (workerId: string): string => `worker:${workerId}`

/** How often home re-reads its own load while any project has workers */
export const HOME_LOAD_POLL_MS = 15_000
const MAX_URL = 2048
const MAX_TOKEN = 512

/** What a link tells the hub */
export interface LinkHooks {
  /** The link's view changed: republish (may fire synchronously while the link is being built) */
  onChange: () => void
  /** The worker's server name changed: saved to `Project.workers[].name` */
  onName: (name: string) => void
  /** Another link of the same project already reached this serverId: its name (see LinkDeps.duplicateOf) */
  duplicateOf: (serverId: string) => string | undefined
}

export interface HubDeps {
  projects: ProjectState
  secrets: SecretFile
  /**
   * Builds a link (WorkerLink in production; tests pass a fake). `token` is '' when none could be
   * read; `noTokenMessage` then says why (the link's needs-auth message).
   */
  newLink: (projectId: string, entry: WorkerEntry, index: number, token: string, hooks: LinkHooks, noTokenMessage?: string) => WorkerLink
  /** This server's own load, published as `homeLoad` and used by Auto; read every HOME_LOAD_POLL_MS while any project has workers */
  homeLoad: () => ServerLoad
  /** For the home load poll (default: real timers, unref'd) */
  timers?: Pick<Timers, 'setInterval' | 'clearInterval'>
  /** Called after a link change republished its project: home's attention topic reads decorated projects */
  refreshAttention: () => void
}

/** A ws:// or wss:// URL, normalized (`new URL(url).href`) */
function parseWorkerUrl(url: string): string {
  if (url.length > MAX_URL) throw codedError('BAD_REQUEST', `url must be at most ${MAX_URL} characters`)
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw codedError('BAD_REQUEST', 'url must be a ws:// or wss:// URL')
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') throw codedError('BAD_REQUEST', 'url must be a ws:// or wss:// URL')
  return parsed.href
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href
  } catch {
    return a === b
  }
}

const unrefTimers: Pick<Timers, 'setInterval' | 'clearInterval'> = {
  setInterval: (fn, ms) => {
    const h = setInterval(fn, ms)
    h.unref()
    return h
  },
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>)
}

const sameLoad = (a: ServerLoad, b: ServerLoad): boolean => a.runningAgents === b.runningAgents && a.loadavg1 === b.loadavg1 && a.cpus === b.cpus

function checkToken(token: string): void {
  if (token === '' || token.length > MAX_TOKEN) throw codedError('BAD_REQUEST', `token must be 1 to ${MAX_TOKEN} characters`)
}

export class WorkerHub {
  private readonly deps: HubDeps
  /** projectId → workerId → link */
  private readonly links = new Map<string, Map<string, WorkerLink>>()
  /** Runtime index (the `w<n>:` of pty ids) → link */
  private readonly byIndex = new Map<number, WorkerLink>()
  private nextIndex = 1
  /** Each project's ownership index, as of its last publish */
  private readonly indexes = new Map<string, OwnershipIndex>()
  /** Each project's last decorate: its input (stored projects are replaced, never mutated) and output */
  private readonly decorated = new Map<string, { source: Project; out: Project }>()
  private readonly timers: Pick<Timers, 'setInterval' | 'clearInterval'>
  /** Home's load as last read; publishes use it, so a republish alone never changes it */
  private homeLoad: ServerLoad | undefined
  private loadTimer: unknown = null

  constructor(deps: HubDeps) {
    this.deps = deps
    this.timers = deps.timers ?? unrefTimers
    for (const p of deps.projects.all()) for (const w of p.workers ?? []) this.startLink(p.id, w)
    // Republishes every project through the overlay (the boot publishes ran undecorated).
    deps.projects.setDecorator((p) => this.decorate(p))
  }

  /** The project as published: its workers' rows appended, `workerStatus` and `homeLoad` set. */
  decorate(project: Project): Project {
    if (!project.workers?.length) {
      this.indexes.delete(project.id)
      this.decorated.delete(project.id)
      return project
    }
    // Only saved entries show: during a detach the entry goes before its link is stopped.
    const saved = new Set(project.workers.map((w) => w.id))
    const views = this.linksOf(project.id).filter((l) => saved.has(l.entry.id)).map((l) => l.view())
    this.indexes.set(project.id, ownershipIndex(views))
    this.homeLoad ??= this.deps.homeLoad()
    const out = composeProject(project, views, this.homeLoad)
    this.decorated.set(project.id, { source: project, out })
    return out
  }

  /**
   * The user-visible projects as published, for home's attention topic (refreshed on every session
   * status change). Reuses each project's last decorate while the stored project is the same object:
   * every link or load change republishes, which decorates again.
   */
  decoratedAll(): Project[] {
    const out: Project[] = []
    for (const p of this.deps.projects.all()) {
      if (p.workerOf) continue
      if (!p.workers?.length) out.push(p)
      else {
        const last = this.decorated.get(p.id)
        out.push(last && last.source === p ? last.out : this.decorate(p))
      }
    }
    return out
  }

  index(projectId: string): OwnershipIndex | undefined {
    return this.indexes.get(projectId)
  }

  link(projectId: string, workerId: string): WorkerLink | undefined {
    return this.links.get(projectId)?.get(workerId)
  }

  linkByIndex(index: number): WorkerLink | undefined {
    return this.byIndex.get(index)
  }

  linksOf(projectId: string): WorkerLink[] {
    return [...(this.links.get(projectId)?.values() ?? [])]
  }

  /** A link's view changed: the project is published again (a no-op publish sends nothing). */
  changed(projectId: string): void {
    this.deps.projects.republish(projectId)
    this.deps.refreshAttention()
  }

  attach(projectId: string, url: string, token: string): string {
    const project = this.deps.projects.require(projectId)
    if (project.workerOf) throw codedError('BAD_REQUEST', 'a worker project cannot have workers')
    const href = parseWorkerUrl(url)
    if ((project.workers ?? []).some((w) => sameUrl(w.url, href))) throw codedError('CONFLICT', 'that server is already a worker of this project')
    checkToken(token)
    const id = this.deps.projects.newId()
    const entry: WorkerEntry = { id, url: href, name: new URL(href).host, accepting: true }
    this.deps.secrets.set(workerSecretName(id), token)
    try {
      this.deps.projects.apply(projectId, (d) => {
        d.workers = [...(d.workers ?? []), entry]
      })
    } catch (err) {
      this.deps.secrets.set(workerSecretName(id), null)
      throw err
    }
    this.startLink(projectId, entry)
    this.changed(projectId)
    return id
  }

  detach(projectId: string, workerId: string): void {
    this.requireEntry(projectId, workerId)
    // The entry goes first: if saving fails, the link and the token stay as they were.
    this.deps.projects.apply(projectId, (d) => {
      const rest = (d.workers ?? []).filter((w) => w.id !== workerId)
      if (rest.length) d.workers = rest
      else delete d.workers
    })
    this.stopLink(projectId, workerId)
    this.deps.secrets.set(workerSecretName(workerId), null)
    this.changed(projectId)
  }

  /** Re-attach: a new token (the old one was refused) is stored and the link reconnects with it. */
  reattach(projectId: string, workerId: string, token: string): void {
    const entry = this.requireEntry(projectId, workerId)
    checkToken(token)
    this.deps.secrets.set(workerSecretName(workerId), token)
    const link = this.link(projectId, workerId)
    if (link) link.setToken(token)
    else this.startLink(projectId, entry)
    this.changed(projectId)
  }

  /** Saved on the entry only: Auto (Task 8) reads `accepting` from `project.workers`, never from a link's copy of the entry. */
  setAccepting(projectId: string, workerId: string, accepting: boolean): void {
    this.deps.projects.apply(projectId, (d) => {
      const w = (d.workers ?? []).find((x) => x.id === workerId)
      if (!w) throw codedError('NOT_FOUND', `no worker ${workerId} in this project`)
      w.accepting = accepting
    })
  }

  /** A deleted project's links go (project.delete) */
  forgetProject(projectId: string): void {
    for (const id of [...(this.links.get(projectId)?.keys() ?? [])]) this.stopLink(projectId, id)
    this.links.delete(projectId)
    this.indexes.delete(projectId)
    this.decorated.delete(projectId)
  }

  /** Server shutdown */
  closeAll(): void {
    for (const projectId of [...this.links.keys()]) this.forgetProject(projectId)
    this.stopLoadPoll()
  }

  // ── Routing (forwarder, pty relay) goes here: route(method, params, sink) ──

  private requireEntry(projectId: string, workerId: string): WorkerEntry {
    const entry = (this.deps.projects.require(projectId).workers ?? []).find((w) => w.id === workerId)
    if (!entry) throw codedError('NOT_FOUND', `no worker ${workerId} in this project`)
    return entry
  }

  private startLink(projectId: string, entry: WorkerEntry): void {
    let token = ''
    let noTokenMessage: string | undefined
    try {
      token = this.deps.secrets.get(workerSecretName(entry.id)) ?? ''
    } catch (err) {
      // A corrupt secrets file must not stop the server: the link waits for a re-attach.
      noTokenMessage = `the secrets file cannot be read: ${(err as Error).message}`
      console.warn(`[workers] worker ${entry.id}: ${noTokenMessage}`)
    }
    const index = this.nextIndex++
    const hooks: LinkHooks = {
      onChange: () => this.changed(projectId),
      onName: (name) => this.saveName(projectId, entry.id, name),
      duplicateOf: (serverId) => this.duplicateOf(projectId, entry.id, serverId)
    }
    const link = this.deps.newLink(projectId, { ...entry }, index, token, hooks, noTokenMessage)
    let map = this.links.get(projectId)
    if (!map) this.links.set(projectId, (map = new Map()))
    map.set(entry.id, link)
    this.byIndex.set(index, link)
    this.startLoadPoll()
  }

  /** Another live link of this project that reached `serverId` (one worker under two URLs): its name. */
  private duplicateOf(projectId: string, workerId: string, serverId: string): string | undefined {
    if (!serverId) return undefined
    for (const [id, link] of this.links.get(projectId) ?? []) {
      if (id === workerId || link.serverId !== serverId) continue
      const view = link.view()
      if (view.status.state !== 'incompatible') return view.name
    }
    return undefined
  }

  /** Re-reads home's load while any project has links; a change republishes those projects. */
  private startLoadPoll(): void {
    if (this.loadTimer !== null) return
    this.homeLoad = undefined // read afresh by the next publish
    this.loadTimer = this.timers.setInterval(() => {
      const next = this.deps.homeLoad()
      if (this.homeLoad && sameLoad(this.homeLoad, next)) return
      this.homeLoad = next
      for (const [projectId, map] of this.links) if (map.size > 0) this.changed(projectId)
    }, HOME_LOAD_POLL_MS)
  }

  private stopLoadPoll(): void {
    if (this.loadTimer === null) return
    this.timers.clearInterval(this.loadTimer)
    this.loadTimer = null
  }

  private stopLink(projectId: string, workerId: string): void {
    const map = this.links.get(projectId)
    const link = map?.get(workerId)
    if (!map || !link) return
    map.delete(workerId)
    if (map.size === 0) this.links.delete(projectId)
    this.byIndex.delete(link.index)
    link.close()
    if (this.links.size === 0) this.stopLoadPoll()
  }

  private saveName(projectId: string, workerId: string, name: string): void {
    try {
      this.deps.projects.apply(projectId, (d) => {
        const w = (d.workers ?? []).find((x) => x.id === workerId)
        if (w) w.name = name
      })
    } catch (err) {
      // The project went (deleted) while the link was live: nothing to save.
      console.warn(`[workers] could not save worker ${workerId}'s name: ${(err as Error).message}`)
    }
  }
}
