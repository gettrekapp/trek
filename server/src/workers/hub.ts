// Worker servers, home side (spec sections 1, 2, 5): every project's links to its workers, the
// overlay ProjectState publishes (decorate), and attaching, detaching and re-attaching workers.
// Routing wire calls to workers (the forwarder, route()) is in its own section below.
//
// Security: a worker token is a full-access token on the worker (tokens carry no scope), kept only
// in home's 0600 secrets file. `project.attachWorker` makes home connect out to whatever URL the
// caller gives, with that token; any signed-in client can already do as much on this machine. Only
// the wire dispatch context gets `workers`: MCP tools, workflows and automations never see it.
import { createHash } from 'node:crypto'
import type { Project, ServerLoad, WorkerEntry } from '../../../src/shared/model/types'
import { allLabels, parseRequires, type Requirement, type ServerLabels } from '../../../src/shared/serverLabels.ts'
import type { Timers } from '../../../src/shared/client/socket.ts'
import { ClientError } from '../../../src/shared/client/index.ts'
import { CAPABILITY } from '../../../src/shared/protocolV2.ts'
import type { BridgedToolWire, WireErrorCode, WorkerToolCallEventWire } from '../../../src/shared/protocolV2.ts'
import { codedError, isPassthroughCode, type Outcome } from '../errors.ts'
import type { ProjectState } from '../projects/state.ts'
import type { SecretFile } from '../secrets.ts'
import type { TerminalSink } from '../sessions/terminalHost.ts'
import { isRecord } from '../validate.ts'
import { INTERNAL_ONLY, REV_WAIT_MS, SERVER_ROUTED, WORKER_NEEDS, badServer, classify, classifyServer, forwardTimeoutMs, refusal, rewriteParams } from './forward.ts'
import type { WorkerLink } from './link.ts'
import { composeWithIndex, type OwnershipIndex } from './overlay.ts'
import { pickServer, placeWithLabels, type LabelCandidate, type PlacementCandidate } from './placement.ts'
import { workerSettingsKey } from './settings.ts'
import type { WorkerSessionWatch } from './sessionWatch.ts'
import { publishedLoad } from './load.ts'
import { encodePtyId } from './ptyIds.ts'
import { bridgedCallProblem, isMachineLocalTool } from './bridgeGuard.ts'

/** A bridged call's answer while its worker's link is offline on a live socket */
const LOST_WORKER = { code: 'NOT_CONNECTED', message: 'the home server lost this worker; try again' } as const

/** The connection a relayed worker pty's output goes to (the pty relay, Task 9) */
export type PtyRelaySink = TerminalSink

/** A worker's token in home's secrets file */
export const workerSecretName = (workerId: string): string => `worker:${workerId}`

/** How often home re-reads its own load while any project has workers */
export const HOME_LOAD_POLL_MS = 15_000
/** Tool calls from one worker's agents home runs at once; more answer CAPACITY */
export const MAX_BRIDGED_CALLS = 16
/** A bridged result's JSON, at most: the worker reads frames of at most 16 MiB (its maxPayload), and a bigger one would close the link */
export const MAX_BRIDGED_RESULT_BYTES = 15 * 1024 * 1024
/** The worker refuses a longer error message or code (worker.toolResult) */
const MAX_BRIDGED_ERROR_MESSAGE = 4 * 1024
const MAX_BRIDGED_ERROR_CODE = 64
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
  /** Worker servers 2a: home's MCP tools for the project, for the bind (see LinkDeps.homeTools) */
  homeTools: () => HomeToolList | undefined
  /** Worker servers 2a: a tool call from an agent on the worker (see LinkDeps.onToolCall) */
  onToolCall: (call: WorkerToolCallEventWire) => void
}

/** Home's MCP for one project, as a worker's agents see it */
export interface HomeToolList {
  tools: BridgedToolWire[]
  instructions: string
}

/**
 * Runs one of home's MCP tools in a home project (server.ts: the project's mcpContext). `from.server`: the calling
 * worker, so a path it shares with home names its own row (SP8).
 */
export type BridgedToolRunner = (homeProjectId: string, tool: string, args: Record<string, unknown>, signal: AbortSignal, from: { server: string }) => Promise<unknown>

type BridgedAnswer = { result: unknown } | { error: { code: string; message: string } }

/** A thrown error as a worker.toolResult error: its string code (else INTERNAL) and message, bounded; never its stack. */
function bridgedError(err: unknown): { code: string; message: string } {
  const code = (err as { code?: unknown } | null)?.code
  const message = err instanceof Error ? err.message : String(err)
  return {
    code: typeof code === 'string' && code !== '' && code.length <= MAX_BRIDGED_ERROR_CODE ? code : 'INTERNAL',
    message: message.slice(0, MAX_BRIDGED_ERROR_MESSAGE)
  }
}

/** A tool's result as it can cross the link: JSON, within the worker's frame bound. */
function bridgedResult(result: unknown): BridgedAnswer {
  const value = result ?? null
  let json: string | undefined
  try {
    json = JSON.stringify(value)
  } catch {
    json = undefined
  }
  if (json === undefined) return { error: { code: 'INTERNAL', message: 'the tool result could not be sent' } }
  if (Buffer.byteLength(json) > MAX_BRIDGED_RESULT_BYTES) return { error: { code: 'INTERNAL', message: 'the tool result is too large to send' } }
  return { result: value }
}

export interface HubDeps {
  projects: ProjectState
  secrets: SecretFile
  /**
   * Builds a link (WorkerLink in production; tests pass a fake). `token` is '' when none could be
   * read; `noTokenMessage` then says why (the link's needs-auth message).
   */
  newLink: (projectId: string, entry: WorkerEntry, index: number, token: string, hooks: LinkHooks, noTokenMessage?: string) => WorkerLink
  /** This server's own load, published as `homeLoad` and used by Auto; read every HOME_LOAD_POLL_MS while any project has workers, and on each Auto placement */
  homeLoad: () => ServerLoad
  /** Server labels (L): this server's own labels, published as `homeLabels` and used by `requires`; absent: none */
  homeLabels?: () => ServerLabels
  /** Server labels (L): home's first detection pass has ended; until then `requires` leaves home out ('still detecting labels'). Absent: true */
  homeLabelsReady?: () => boolean
  /** This server's name, for NO_MATCHING_SERVER messages; absent or '': 'home' */
  homeName?: () => string
  /**
   * 2c-2a: the ref of pull request `fromPr` by home's PR providers (worktreeHandlers' pullRequestRef: prUrl's owner, else
   * the only one); throws the handler's BAD_REQUEST / TOOL_ERROR. Absent: a worker target with fromPr is refused
   */
  prRef?: (projectId: string, fromPr: unknown, prUrl: unknown) => { number: number; ref: string }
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
  /**
   * Each project's bind key as last checked: the synced settings (workerSettingsKey), the
   * repositories and home's tool list for it. A change rebinds its links.
   */
  private readonly settingsKeys = new Map<string, string>()
  /** Projects with a bind-key check queued (one per tick) */
  private readonly bindChecks = new Set<string>()
  /** Worker servers 2a: runs home's tools for agents on workers; unset: home has no MCP */
  private toolRunner: BridgedToolRunner | undefined
  private toolList: ((homeProjectId: string) => HomeToolList) | undefined
  /** Each link's bridged tool calls not yet aborted: aborting one answers it NOT_CONNECTED while the socket is up */
  private readonly bridgedCalls = new Map<WorkerLink, Map<AbortController, WorkerToolCallEventWire>>()
  /** Each link's bridged tool calls still running, aborted or not (the CAPACITY bound) */
  private readonly inFlight = new Map<WorkerLink, number>()
  /** Home's load as last read; publishes use it, so a republish alone never changes it */
  private homeLoad: ServerLoad | undefined
  private loadTimer: unknown = null
  /** 2c-1: diffs each link's mirrored sessions for workflow waits; unset until server.ts builds it */
  private sessionWatch: Pick<WorkerSessionWatch, 'seen' | 'forget'> | undefined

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
      this.settingsKeys.delete(project.id)
      return project
    }
    this.noteBind(project)
    try {
      // Only saved entries show: during a detach the entry goes before its link is stopped.
      const saved = new Set(project.workers.map((w) => w.id))
      const views = this.linksOf(project.id).filter((l) => saved.has(l.entry.id)).map((l) => l.view())
      this.homeLoad ??= publishedLoad(this.deps.homeLoad())
      const { project: out, index } = composeWithIndex(project, views, this.homeLoad, this.deps.homeLabels?.())
      this.indexes.set(project.id, index)
      this.decorated.set(project.id, { source: project, out })
      return out
    } catch (err) {
      // A worker's project that is not what it should be must never stop home publishing its own.
      console.warn(`[workers] project ${project.id}: its workers' rows are left out: ${(err as Error).message}`)
      this.indexes.delete(project.id)
      this.decorated.set(project.id, { source: project, out: project })
      return project
    }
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
      out.push(p.workers?.length ? this.decoratedFor(p) : p)
    }
    return out
  }

  /**
   * The synced settings (session types, default agent…), the repositories and home's tool list went
   * to the workers with their last bind: when home's change, each link binds again. Checked after
   * this publish (not inside it), on the stored project: a publish runs before the store is updated,
   * and the tool list (plugins on in the project) is read from the store.
   */
  private noteBind(project: Project): void {
    if (this.bindChecks.has(project.id)) return
    this.bindChecks.add(project.id)
    queueMicrotask(() => {
      this.bindChecks.delete(project.id)
      try {
        this.checkBind(project.id)
      } catch (err) {
        console.warn(`[workers] project ${project.id}: could not check what its workers were sent: ${(err as Error).message}`)
      }
    })
  }

  private checkBind(projectId: string): void {
    const project = this.savedProject(projectId)
    if (!project?.workers?.length) return
    const tools = this.toolList?.(projectId)
    // The whole list as sent (names, descriptions, input schemas) and the instructions, hashed: any change rebinds.
    const toolKey = tools ? createHash('sha256').update(JSON.stringify(tools)).digest('hex') : ''
    const key = `${workerSettingsKey(project.settings)}\n${project.repositories.map((r) => `${r.id}:${r.path}`).join('\n')}\n${toolKey}`
    const was = this.settingsKeys.get(projectId)
    this.settingsKeys.set(projectId, key)
    if (was === undefined || was === key) return
    for (const link of this.linksOf(projectId)) link.rebind()
  }

  // ── Worker servers 2a: home runs tool calls from agents on its workers ──

  /** Home's MCP tool runner (server.ts, when MCP is on); without one, bridged calls answer NOT_FOUND. */
  setToolRunner(run: BridgedToolRunner): void {
    this.toolRunner = run
  }

  /**
   * Home's MCP tool list per project, sent with each bind to workers that take it. Set at server
   * start, before any link has bound; the bind keys are re-read without rebinding.
   */
  setToolList(list: (homeProjectId: string) => HomeToolList): void {
    // Machine-local tools are refused for workers' agents (bridgeGuard): they are not offered either.
    this.toolList = (projectId) => {
      const all = list(projectId)
      return { ...all, tools: all.tools.filter((t) => !isMachineLocalTool(t.name)) }
    }
    this.settingsKeys.clear()
  }

  /**
   * An agent on worker `workerId` called one of home's tools: home runs it in its own project
   * (unless the guard refuses it) and answers worker.toolResult on the link. Never throws; tool
   * arguments and results are never logged (they may hold secrets).
   */
  private async runBridged(projectId: string, workerId: string, link: WorkerLink, call: WorkerToolCallEventWire): Promise<void> {
    // Offline on a socket that is still up (a failed re-bind, say): no new calls until it is connected again.
    if (link.view().offline) return this.answerBridged(projectId, workerId, link, call, { error: LOST_WORKER })
    const running = this.inFlight.get(link) ?? 0
    if (running >= MAX_BRIDGED_CALLS) {
      return this.answerBridged(projectId, workerId, link, call, { error: { code: 'CAPACITY', message: `home runs at most ${MAX_BRIDGED_CALLS} tool calls at once for a worker server` } })
    }
    const problem = bridgedCallProblem({
      tool: call.tool,
      args: call.args,
      workerId,
      index: this.index(projectId),
      isHomeSession: (id) => this.homeOwns(projectId, { sessionId: id })
    })
    if (problem) return this.answerBridged(projectId, workerId, link, call, { error: { code: problem.code, message: problem.message } })
    const run = this.toolRunner
    if (!run) return this.answerBridged(projectId, workerId, link, call, { error: { code: 'NOT_FOUND', message: 'the home server has no MCP' } })
    let calls = this.bridgedCalls.get(link)
    if (!calls) this.bridgedCalls.set(link, (calls = new Map()))
    const controller = new AbortController()
    calls.set(controller, call)
    this.inFlight.set(link, running + 1)
    let answer: BridgedAnswer
    try {
      answer = bridgedResult(await run(projectId, call.tool, call.args, controller.signal, { server: workerId }))
    } catch (err) {
      answer = { error: bridgedError(err) }
    } finally {
      calls.delete(controller)
      if (calls.size === 0 && this.bridgedCalls.get(link) === calls) this.bridgedCalls.delete(link)
      // Only here: an aborted call that is still running keeps its slot, across offline cycles too.
      const left = (this.inFlight.get(link) ?? 1) - 1
      if (left > 0) this.inFlight.set(link, left)
      else this.inFlight.delete(link)
    }
    // Aborted meanwhile: already answered NOT_CONNECTED (socket up), or the worker has failed it (socket gone).
    if (controller.signal.aborted) return
    this.answerBridged(projectId, workerId, link, call, answer)
  }

  private answerBridged(projectId: string, workerId: string, link: WorkerLink, call: WorkerToolCallEventWire, answer: BridgedAnswer): void {
    if (this.link(projectId, workerId) !== link) return
    link.conn.request('worker.toolResult', { projectId: call.projectId, callId: call.callId, ...answer }).catch((err: unknown) => {
      // The worker gave up on the call (timed out, its agent went away) or the link closed.
      const why = bridgedError(err)
      console.warn(`[workers] worker ${link.view().name}: the answer to a tool call was not taken: ${why.code} ${why.message.replace(/\s+/g, ' ').slice(0, 200)}`)
    })
  }

  /**
   * The link stopped or went offline: its running bridged calls are aborted. Offline on a socket
   * that is still up (a failed bind or re-bind, a snapshot home cannot read, incompatible,
   * needs-auth) answers each NOT_CONNECTED now: the worker would otherwise wait out its BRIDGE_CALL_MS (16 min).
   * A stopped link, or a dropped socket, answers nothing (the worker fails them itself).
   */
  private abortBridged(projectId: string, workerId: string, link: WorkerLink): void {
    const calls = this.bridgedCalls.get(link)
    if (!calls) return
    this.bridgedCalls.delete(link)
    const answer = link.conn.status === 'connected'
    for (const [controller, call] of calls) {
      controller.abort()
      if (answer) this.answerBridged(projectId, workerId, link, call, { error: LOST_WORKER })
    }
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

  /** 2c-1: the watch that diffs worker sessions for workflow waits (server.ts) */
  setSessionWatch(watch: Pick<WorkerSessionWatch, 'seen' | 'forget'> | undefined): void {
    this.sessionWatch = watch
  }

  /** A link's view changed: the project is published again (a no-op publish sends nothing). */
  changed(projectId: string): void {
    this.deps.projects.republish(projectId)
    this.deps.refreshAttention()
    // The index of the publish just made: the watch diffs only the sessions it gives to each worker
    this.sessionWatch?.seen(projectId, this.linksOf(projectId).map((l) => l.view()), this.indexes.get(projectId))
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

  /** Saved on the entry only: Auto (pickFor) reads `accepting` from `project.workers`, never from a link's copy of the entry. */
  setAccepting(projectId: string, workerId: string, accepting: boolean): void {
    this.deps.projects.apply(projectId, (d) => {
      const w = (d.workers ?? []).find((x) => x.id === workerId)
      if (!w) throw codedError('NOT_FOUND', `no worker ${workerId} in this project`)
      w.accepting = accepting
    })
  }

  /** Server labels (L): home's labels changed; each project with workers republishes. */
  homeLabelsChanged(): void {
    for (const [projectId, map] of this.links) if (map.size > 0) this.changed(projectId)
  }

  /** `project.setWorkerTags` / `project.detectWorkerLabels`: the worker's own server.setTags / server.detectLabels, over the link. */
  async workerLabelsCall(projectId: string, workerId: string, method: 'server.setTags' | 'server.detectLabels', params: Record<string, unknown>): Promise<ServerLabels> {
    const project = this.savedProject(projectId)
    if (!project?.workers?.some((w) => w.id === workerId)) throw codedError('NOT_FOUND', `no worker ${workerId} in this project`)
    const link = this.link(projectId, workerId)
    const view = link?.view()
    if (!link || !view || view.offline) throw codedError('NOT_CONNECTED', `worker ${view?.name ?? workerId} is not connected`)
    if (view.status.labelsReadOnly) throw codedError('BAD_REQUEST', `Update ${view.name} to edit its tags`)
    try {
      return (await link.conn.request(method as never, params as never)) as ServerLabels
    } catch (err) {
      if (err instanceof ClientError) throw codedError(err.code as WireErrorCode, err.message, err.details)
      throw err
    }
  }

  /** A deleted project (project.delete): its links go, and its workers' tokens. `workerIds`: its entries, read before the delete. */
  deleteProject(projectId: string, workerIds: readonly string[]): void {
    const ids = new Set([...workerIds, ...(this.links.get(projectId)?.keys() ?? [])])
    this.forgetProject(projectId)
    for (const id of ids) {
      try {
        this.deps.secrets.set(workerSecretName(id), null)
      } catch (err) {
        console.warn(`[workers] could not remove worker ${id}'s token: ${(err as Error).message}`)
      }
    }
  }

  /** A project's links go (on a delete, or at shutdown); the tokens stay. */
  forgetProject(projectId: string): void {
    for (const id of [...(this.links.get(projectId)?.keys() ?? [])]) this.stopLink(projectId, id)
    this.links.delete(projectId)
    this.indexes.delete(projectId)
    this.decorated.delete(projectId)
    this.settingsKeys.delete(projectId)
    this.sessionWatch?.forget(projectId)
  }

  /** Server shutdown */
  closeAll(): void {
    for (const projectId of [...this.links.keys()]) this.forgetProject(projectId)
    this.stopLoadPoll()
  }

  // ── Routing (spec section 4): the forwarder ──

  /**
   * A wire call for a worker, answered here; undefined when it is home's own (dispatch it as
   * usual). Home's own calls are undefined synchronously, so they still answer in the same tick.
   * `ptys` is the calling connection, for the pty relay.
   */
  route(method: string, params: unknown, ptys: PtyRelaySink, internal = false): Promise<Outcome> | Outcome | undefined {
    const p = isRecord(params) ? params : {}
    const projectId = typeof p.projectId === 'string' ? p.projectId : undefined
    if (method === 'worktree.create') return projectId ? this.routeCreate(projectId, p) : undefined
    // 2c-2b: a promote that answers an agent's request is home's: it binds the request, then forwards a plain promote
    if (method === 'worktree.promote' && p.requestId !== undefined) return undefined
    // 2c-2b: a worker's stack slots, counted there, against home's limit
    if (method === 'stack.usage' && typeof p.server === 'string' && p.server !== 'home') {
      return projectId ? this.stackUsageOf(projectId, p.server) : undefined
    }
    // 2c-2b: calls addressed to a server, not a worktree (worktree.demote, worktree.primaryFree, stack.usageInternal)
    if (projectId && SERVER_ROUTED.has(method)) {
      const target = classifyServer(method, p, this.workerIds(projectId))
      if (!target) return undefined
      if (target.kind === 'missing') return { ok: false, error: { code: 'NOT_FOUND', message: `no worker ${target.server} in this project` } }
      if (!internal && INTERNAL_ONLY.has(method)) {
        return { ok: false, error: { code: 'UNAUTHORIZED', message: `${method} on a worker is the home server's own (its workflow steps)` } }
      }
      const { server: _server, ...rest } = p
      return this.forward(projectId, target.workerId, method, rest)
    }
    const index = projectId ? this.indexes.get(projectId) : undefined
    // Home first: a worktree or session id of home's own is home's, whatever a worker has.
    if (index && projectId && this.homeOwns(projectId, p)) return undefined
    const route = classify(method, params, index, (i) => this.byIndex.get(i)?.entry.id)
    if (!route) return undefined
    if (route.kind === 'missing') return { ok: false, error: { code: 'NOT_FOUND', message: `No pty ${String(p.ptyId)}` } }
    if (route.kind === 'refuse') return refusal(method)
    if (route.kind === 'pty') return this.ptyCall(method, route, p, ptys)
    // 2c-2a: worktree.exec / execCancel reach a worker for home's own Run command steps only
    if (!internal && INTERNAL_ONLY.has(method)) {
      return { ok: false, error: { code: 'UNAUTHORIZED', message: `${method} on a worker is the home server's own (its Run command steps)` } }
    }
    return this.forward(projectId!, route.workerId, method, p)
  }

  /** No connection behind a server-side call: a pty relay never comes this way */
  private static readonly NO_SINK: PtyRelaySink = { send() {}, bufferedAmount: () => 0 }

  /**
   * 2c-1: `route` for the server's own callers (the workflow env, MCP tools): the same forwarding, placement and
   * refusals, no pty relay (a `pty.*` call is undefined: home's handler answers it).
   */
  routeInternal(method: string, params: unknown): Promise<Outcome> | Outcome | undefined {
    if (method.startsWith('pty.')) return undefined
    return this.route(method, params, WorkerHub.NO_SINK, true)
  }

  /** 2c-2b: the project's saved worker ids (classifyServer's) */
  private workerIds(projectId: string): string[] {
    return (this.savedProject(projectId)?.workers ?? []).map((w) => w.id)
  }

  /** 2c-2b: stack.usage {server: <worker>}: the worker's own count (stack.usageInternal), home's saved limit */
  private async stackUsageOf(projectId: string, workerId: string): Promise<Outcome> {
    if (!this.workerIds(projectId).includes(workerId)) return { ok: false, error: { code: 'NOT_FOUND', message: `no worker ${workerId} in this project` } }
    const out = await this.forward(projectId, workerId, 'stack.usageInternal', { projectId })
    if (!out.ok) return out
    const max = this.savedProject(projectId)?.settings.maxRunningStacks
    const running = isRecord(out.result) && typeof out.result.running === 'number' ? out.result.running : 0
    return { ok: true, result: { running, max: typeof max === 'number' ? max : null } }
  }

  /** 2c-1: whether a project's worker is linked and connected now (offline until its first snapshot: no rows yet) */
  workerState(projectId: string, workerId: string): 'online' | 'offline' | 'gone' {
    const link = this.link(projectId, workerId)
    if (!link) return 'gone'
    const view = link.view()
    return view.offline || view.project === null ? 'offline' : 'online'
  }

  /** A `pty.*` call for a worker pty, through its link's relay (`sink`: the calling connection). */
  private async ptyCall(method: string, route: { workerId: string; ptyId: string }, p: Record<string, unknown>, sink: PtyRelaySink): Promise<Outcome> {
    const link = [...this.byIndex.values()].find((l) => l.entry.id === route.workerId)
    if (!link) return { ok: false, error: { code: 'NOT_FOUND', message: `No pty ${String(p.ptyId)}` } }
    try {
      // A detach always answers: an offline link's relays are already gone.
      if (method === 'pty.detach') {
        await link.detachPty(route.ptyId, sink)
        return { ok: true, result: null }
      }
      if (link.view().offline) return { ok: false, error: { code: 'NOT_CONNECTED', message: `worker ${link.view().name} is not connected` } }
      if (method === 'pty.attach') return { ok: true, result: await link.attachPty(route.ptyId, sink) }
      if (method === 'pty.write' || method === 'pty.resize') return { ok: true, result: await link.ptyRequest(method, route.ptyId, p, sink) }
      return { ok: false, error: { code: 'NOT_FOUND', message: `Unknown method: ${method}` } }
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown; details?: unknown }
      if (err instanceof ClientError) return { ok: false, error: { code: err.code as WireErrorCode, message: err.message, ...(err.details ? { details: err.details } : {}) } }
      if (typeof e?.code === 'string' && isPassthroughCode(e.code)) return { ok: false, error: { code: e.code, message: String(e.message) } }
      return { ok: false, error: { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) } }
    }
  }

  /** A client connection closed: the worker ptys it held through home are let go. */
  dropSink(sink: PtyRelaySink): void {
    for (const link of this.byIndex.values()) link.dropSink(sink)
  }

  /** Whether the saved (undecorated) project has a worktree or session with the id the call names. */
  private homeOwns(projectId: string, p: Record<string, unknown>): boolean {
    const project = this.savedProject(projectId)
    if (!project) return false
    const worktreeId = typeof p.worktreeId === 'string' ? p.worktreeId : undefined
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : undefined
    if (worktreeId === undefined && sessionId === undefined) return false
    if (sessionId !== undefined && project.globalSessions.some((s) => s.id === sessionId)) return true
    for (const repo of project.repositories) {
      for (const w of repo.worktrees) {
        if (w.id === worktreeId) return true
        if (sessionId !== undefined && w.sessions.some((s) => s.id === sessionId)) return true
      }
    }
    return false
  }

  /**
   * worktree.create in a project with workers, naming a `server` or with `requires`: where it goes
   * (Auto picks; `requires` keeps only servers with those labels), one branch in one place, then
   * forwarded or left to home (undefined).
   */
  private routeCreate(projectId: string, p: Record<string, unknown>): Promise<Outcome> | Outcome | undefined {
    const project = this.savedProject(projectId)
    if (!project) return undefined
    const bad = badServer(p)
    if (bad) return bad
    let requires: Requirement[] | undefined
    if (p.requires !== undefined) {
      const parsed = parseRequires(p.requires)
      if (parsed.error !== undefined) return { ok: false, error: { code: 'BAD_REQUEST', message: parsed.error } }
      if (parsed.requires.length > 0) requires = parsed.requires
    }
    const entries = project.workers ?? []
    if (!requires && entries.length === 0 && (p.server === undefined || p.server === 'home')) return undefined
    // 2c-2a: the worker trusts fromPrRef from home's link: no client names its own ref. A project with no workers (a
    // worker's own, taking home's forwarded create) leaves it to the handler, which checks the home-link token.
    if (p.fromPrRef !== undefined) return { ok: false, error: { code: 'BAD_REQUEST', message: "fromPrRef is the home server's own: pass fromPr" } }
    const repoId = typeof p.repoId === 'string' ? p.repoId : undefined
    // No server with `requires` is Auto.
    let server = (p.server as string | undefined) ?? (requires ? 'auto' : 'home')
    if (server !== 'auto' && server !== 'home' && !entries.some((w) => w.id === server)) return { ok: false, error: { code: 'NOT_FOUND', message: `no worker ${server} in this project` } }
    if (requires) {
      // A named server is the only candidate; Auto with a path keeps it home (a path is on home's machine).
      const only = server !== 'auto' ? server : p.path !== undefined ? 'home' : undefined
      const candidates = this.labelCandidates(projectId, entries, repoId, server === 'auto').filter((c) => only === undefined || c.id === only)
      const placed = placeWithLabels(candidates, requires)
      if (placed.error !== undefined) return { ok: false, error: { code: 'NO_MATCHING_SERVER', message: placed.error, details: { missing: placed.missing } } }
      server = placed.id
    } else if (server === 'auto') {
      // A path is on home's machine: Auto keeps it home.
      server = p.path !== undefined ? 'home' : this.pickFor(projectId, entries, repoId)
    }

    // One branch, one place: a branch checked out on home or a connected worker is refused elsewhere.
    if (typeof p.branch === 'string' && repoId !== undefined && entries.length > 0) {
      const repo = this.decoratedFor(project).repositories.find((r) => r.id === repoId)
      const row = repo?.worktrees.find((w) => w.branch === p.branch && !w.missing && !w.serverOffline && (w.server?.id ?? 'home') !== server)
      if (row) return { ok: false, error: { code: 'CONFLICT', message: `${p.branch} is checked out on ${row.server?.name ?? 'home'} already` } }
    }
    // Home: dispatched as usual; server.ts adds `server: 'home'` to the answer when `server` was given.
    if (server === 'home') return undefined
    if (p.path !== undefined) return refusal('path')
    const link = this.link(projectId, server)
    const view = link?.view()
    if (link?.boundProjectId && view && !view.offline && !(repoId !== undefined && Object.hasOwn(view.repoMap, repoId))) {
      return { ok: false, error: { code: 'BAD_REQUEST', message: `${view.name} has no clone of this repository` } }
    }
    // 2c-2a: a PR on a worker: home's provider names the ref (the worker needs no provider or sign-in); its branch is the call's
    let pr: { fromPrRef: { number: number; ref: string } } | undefined
    if (p.fromPr !== undefined) {
      if (!this.deps.prRef) return refusal('fromPr')
      try {
        pr = { fromPrRef: this.deps.prRef(projectId, p.fromPr, p.prUrl) }
      } catch (err) {
        const code = (err as { code?: unknown }).code
        return { ok: false, error: { code: (typeof code === 'string' ? code : 'BAD_REQUEST') as WireErrorCode, message: err instanceof Error ? err.message : String(err) } }
      }
    }
    // `requires` was for placement here; the worker's own handler doesn't take it, nor fromPr/prUrl (home resolved them).
    const { server: _server, requires: _requires, fromPr: _fromPr, prUrl: _prUrl, ...rest } = p
    return this.forward(projectId, server, 'worktree.create', pr ? { ...rest, ...pr } : rest, { server })
  }

  /** Auto: home and the connected, accepting (as saved) workers holding the repository; home on a tie or when none qualifies. */
  private pickFor(projectId: string, entries: readonly WorkerEntry[], repoId: string | undefined): string {
    // Home's load is read now (it is in process): the 15 s poll's copy misses agents started since.
    this.refreshHomeLoad()
    const candidates: PlacementCandidate[] = [{ id: 'home', load: this.homeLoad, eligible: true }]
    for (const entry of entries) {
      const link = this.link(projectId, entry.id)
      if (!link) continue
      const view = link.view()
      const eligible = view.status.state === 'connected' && entry.accepting && !!link.boundProjectId && repoId !== undefined && Object.hasOwn(view.repoMap, repoId)
      candidates.push({ id: entry.id, load: view.status.load, eligible })
    }
    return pickServer(candidates) ?? 'home'
  }

  /**
   * `requires` candidates (server labels L): home, then every saved worker, each with its labels and,
   * when it can't take the worktree whatever its labels, why. `auto`: a worker not accepting is left out.
   */
  private labelCandidates(projectId: string, entries: readonly WorkerEntry[], repoId: string | undefined, auto: boolean): LabelCandidate[] {
    this.refreshHomeLoad()
    const homeReady = this.deps.homeLabelsReady?.() ?? true
    const out: LabelCandidate[] = [
      {
        id: 'home',
        name: this.deps.homeName?.() || 'home',
        labels: allLabels(this.deps.homeLabels?.()),
        load: this.homeLoad,
        eligible: homeReady,
        ...(homeReady ? {} : { why: 'still detecting labels' })
      }
    ]
    for (const entry of entries) {
      const link = this.link(projectId, entry.id)
      const view = link?.view()
      const state = view?.status.state ?? 'connecting'
      const why =
        state !== 'connected'
          ? state === 'needs-auth' ? 'needs re-attach' : state
          : !link?.boundProjectId ? 'connecting'
            : auto && !entry.accepting ? 'not accepting'
              : repoId === undefined || !Object.hasOwn(view!.repoMap, repoId) ? 'no clone of this repository'
                : undefined
      out.push({
        id: entry.id,
        name: view?.name || entry.name || entry.id,
        labels: allLabels(view?.status.labels),
        load: view?.status.load,
        eligible: why === undefined,
        ...(why !== undefined ? { why } : {})
      })
    }
    return out
  }

  /**
   * Sends the call to the worker with its project and repo ids. On success, waits (bounded) until
   * home's mirror reached the worker's response rev, then republishes: the answer's rev, read by
   * server.ts from home's own topic, covers the change.
   */
  private async forward(projectId: string, workerId: string, method: string, p: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Outcome> {
    const link = this.link(projectId, workerId)
    if (!link || link.view().offline || !link.boundProjectId) {
      return { ok: false, error: { code: 'NOT_CONNECTED', message: `worker ${link?.view().name ?? workerId} is not connected` } }
    }
    // 2c-1: a worker from before session.requestDecision can't take it: say which one needs the update
    if (method === 'session.requestDecision' && !link.has(CAPABILITY.sessionRequestDecision)) {
      return { ok: false, error: { code: 'BAD_REQUEST', message: `${link.view().name} needs an update to ask for decisions`, details: { reason: 'worker' } } }
    }
    // 2c-2a / 2c-2b: a worker from before the method's capability can't take it: say which one needs the update
    const need = Object.hasOwn(WORKER_NEEDS, method) ? WORKER_NEEDS[method] : undefined
    if (need && !link.has(need.capability)) {
      return { ok: false, error: { code: 'BAD_REQUEST', message: `${link.view().name} needs an update to ${need.what}`, details: { reason: 'worker' } } }
    }
    // 2c-2a: a worker from before fromPrRef would ignore it and check out a plain branch
    if (method === 'worktree.create' && p.fromPrRef !== undefined && !link.has(CAPABILITY.prRefCreate)) {
      return { ok: false, error: { code: 'BAD_REQUEST', message: `${link.view().name} needs an update to check out pull requests`, details: { reason: 'worker' } } }
    }
    try {
      const params = rewriteParams(p, link.boundProjectId, link.view().repoMap)
      const timeoutMs = forwardTimeoutMs(method, p)
      const { result, rev } = (await link.conn.requestWithRev(method as never, params as never, { timeoutMs })) as { result: unknown; rev?: { topic: string; rev: number } }
      if (rev) await link.mirror.whenRev(rev.topic as never, rev.rev, { timeoutMs: REV_WAIT_MS }).catch(() => {})
      this.changed(projectId)
      let out = Object.keys(extra).length > 0 && isRecord(result) ? { ...result, ...extra } : result
      // A new pty is named as home publishes it (`w<n>:`), as the session row already is.
      if ((method === 'session.start' || method === 'session.restart') && isRecord(out) && typeof out.ptyId === 'string') {
        out = { ...out, ptyId: encodePtyId(link.index, out.ptyId) }
      }
      return { ok: true, result: out }
    } catch (err) {
      // The worker's own error (or the SDK's TIMEOUT / NOT_CONNECTED) as is; anything else is ours.
      if (!(err instanceof ClientError)) return { ok: false, error: { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) } }
      return { ok: false, error: { code: err.code as WireErrorCode, message: err.message, ...(err.details ? { details: err.details } : {}) } }
    }
  }

  private savedProject(projectId: string): Project | undefined {
    try {
      return this.deps.projects.require(projectId)
    } catch {
      return undefined
    }
  }

  /**
   * The project as last published (decorated again if the stored one changed since); a project without
   * workers is returned as is. Also the MCP tools' merged view (2a: a worker session calling home's tools).
   */
  decoratedFor(project: Project): Project {
    const last = this.decorated.get(project.id)
    return last && last.source === project ? last.out : this.decorate(project)
  }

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
    // Unset while the link is being built (its onChange may fire from the constructor).
    let built: WorkerLink | undefined
    const hooks: LinkHooks = {
      onChange: () => {
        if (built?.view().offline) this.abortBridged(projectId, entry.id, built)
        this.changed(projectId)
      },
      onName: (name) => this.saveName(projectId, entry.id, name),
      duplicateOf: (serverId) => this.duplicateOf(projectId, entry.id, serverId),
      homeTools: () => this.toolList?.(projectId),
      onToolCall: (call) => {
        if (built) void this.runBridged(projectId, entry.id, built, call)
      }
    }
    const link = this.deps.newLink(projectId, { ...entry }, index, token, hooks, noTokenMessage)
    built = link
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
    this.loadTimer = this.timers.setInterval(() => this.refreshHomeLoad(), HOME_LOAD_POLL_MS)
  }

  /** Reads home's load; a change republishes each project with links. */
  private refreshHomeLoad(): void {
    const next = publishedLoad(this.deps.homeLoad())
    if (this.homeLoad && sameLoad(this.homeLoad, next)) return
    this.homeLoad = next
    for (const [projectId, map] of this.links) if (map.size > 0) this.changed(projectId)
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
    this.abortBridged(projectId, workerId, link)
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
