// Worker servers, home side (spec sections 1, 2, 5): every project's links to its workers, the
// overlay ProjectState publishes (decorate), and attaching, detaching and re-attaching workers.
// Routing wire calls to workers (the forwarder, route()) is added below in its own section.
import type { Project, ServerLoad, WorkerEntry } from '../../../src/shared/model/types'
import { codedError } from '../errors.ts'
import type { ProjectState } from '../projects/state.ts'
import type { SecretFile } from '../secrets.ts'
import type { WorkerLink } from './link.ts'
import { composeProject, ownershipIndex, type OwnershipIndex } from './overlay.ts'

/** A worker's token in home's secrets file */
export const workerSecretName = (workerId: string): string => `worker:${workerId}`

const MAX_URL = 2048
const MAX_TOKEN = 512

/** What a link tells the hub */
export interface LinkHooks {
  /** The link's view changed: republish (may fire synchronously while the link is being built) */
  onChange: () => void
  /** The worker's server name changed: saved to `Project.workers[].name` */
  onName: (name: string) => void
}

export interface HubDeps {
  projects: ProjectState
  secrets: SecretFile
  /** Builds a link (WorkerLink in production; tests pass a fake). `token` is '' when none is stored. */
  newLink: (projectId: string, entry: WorkerEntry, index: number, token: string, hooks: LinkHooks) => WorkerLink
  /** This server's own load, published as `homeLoad` and used by Auto */
  homeLoad: () => ServerLoad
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

  constructor(deps: HubDeps) {
    this.deps = deps
    for (const p of deps.projects.all()) for (const w of p.workers ?? []) this.startLink(p.id, w)
    // Republishes every project through the overlay (the boot publishes ran undecorated).
    deps.projects.setDecorator((p) => this.decorate(p))
  }

  /** The project as published: its workers' rows appended, `workerStatus` and `homeLoad` set. */
  decorate(project: Project): Project {
    const links = this.links.get(project.id)
    const views = links ? [...links.values()].map((l) => l.view()) : []
    this.indexes.set(project.id, ownershipIndex(views))
    return composeProject(project, views, project.workers?.length ? this.deps.homeLoad() : undefined)
  }

  /** The decorated user-visible projects, for home's attention topic */
  decoratedAll(): Project[] {
    return [...this.deps.projects.all()].filter((p) => !p.workerOf).map((p) => this.decorate(p))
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
    this.stopLink(projectId, workerId)
    this.deps.projects.apply(projectId, (d) => {
      const rest = (d.workers ?? []).filter((w) => w.id !== workerId)
      if (rest.length) d.workers = rest
      else delete d.workers
    })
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
  }

  /** Server shutdown */
  closeAll(): void {
    for (const projectId of [...this.links.keys()]) this.forgetProject(projectId)
  }

  // ── Routing (forwarder, pty relay) goes here: route(method, params, sink) ──

  private requireEntry(projectId: string, workerId: string): WorkerEntry {
    const entry = (this.deps.projects.require(projectId).workers ?? []).find((w) => w.id === workerId)
    if (!entry) throw codedError('NOT_FOUND', `no worker ${workerId} in this project`)
    return entry
  }

  private startLink(projectId: string, entry: WorkerEntry): void {
    const token = this.deps.secrets.get(workerSecretName(entry.id)) ?? ''
    const index = this.nextIndex++
    const link = this.deps.newLink(projectId, { ...entry }, index, token, {
      onChange: () => this.changed(projectId),
      onName: (name) => this.saveName(projectId, entry.id, name)
    })
    let map = this.links.get(projectId)
    if (!map) this.links.set(projectId, (map = new Map()))
    map.set(entry.id, link)
    this.byIndex.set(index, link)
  }

  private stopLink(projectId: string, workerId: string): void {
    const map = this.links.get(projectId)
    const link = map?.get(workerId)
    if (!map || !link) return
    map.delete(workerId)
    this.byIndex.delete(link.index)
    link.close()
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
