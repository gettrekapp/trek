// Workflows W7c: the search watch (PROTOCOL.md, "Ticket trigger", any ticket). For each enabled workflow whose ticket
// trigger is for any ticket it asks the trigger's provider (its writer's optional `search`) every minute for the tickets
// in the trigger's statuses, compares the ids with what it saw last for that trigger (in memory only) and tells the
// router of each ticket that entered. A first good answer is a baseline; a ticket that leaves and comes back enters
// again; a full answer (MAX_TICKET_SEARCH) forgets nothing. Triggers with the same (project, provider, filter) share one
// search per tick. A failure is the workflow's lastTriggerProblem at once ("Ticket search failed: …"); a good search clears it.
import type { Project } from '../../../src/shared/model/types'
import { TICKET_SEARCH_FAILED, type RunTicket } from '../../../src/shared/model/workflows.ts'
import { MAX_TICKET_SEARCH, type TicketSummary, type TicketWriter } from '../../../src/shared/plugins/server.ts'
import type { TicketProvider } from '../../../src/shared/plugins/tickets.ts'
import type { ScheduledJob } from '../prWatch/watcher.ts'
import { readTimeoutMsFor } from './ticketWatch.ts'
import { searchTriggers } from './triggers.ts'
import { writeFailure } from './ticketWrites.ts'

export const TICKET_SEARCH_MS = 60_000
/** The ids a trigger keeps as seen, at most (a full answer adds to what was seen) */
export const MAX_SEEN = 1000

export interface TicketEnteredFact {
  projectId: string
  workflowId: string
  ticket: RunTicket
}

export interface TicketSearchDeps {
  projects: { all(): Iterable<Project> }
  plugins: {
    ticketProviders(projectId: string): readonly TicketProvider[]
    ticketWriters(projectId: string): readonly TicketWriter[]
    pluginName?(pluginId: string): string | undefined
  }
  /** A ticket entered: the router starts the workflow (a throw or a rejection is logged) */
  onEntered(e: TicketEnteredFact): void | Promise<void>
  /** The workflow's lastTriggerProblem: `Ticket search failed: …` */
  setProblem(projectId: string, workflowId: string, text: string): void
  /** A good search: the workflow's lastTriggerProblem goes, if it is still a search failure (the caller checks) */
  clearProblem(projectId: string, workflowId: string): void
  tickMs?: number
  readTimeoutMs?: number
  schedule?: (fn: () => void, ms: number) => ScheduledJob
  log?: (message: string) => void
}

export interface TicketSearchWatch {
  tick(): Promise<void>
  start(): void
  stop(): void
  forgetProject(projectId: string): void
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function createTicketSearch(deps: TicketSearchDeps): TicketSearchWatch {
  const log = deps.log ?? ((m: string) => console.error(m))
  const tickMs = deps.tickMs ?? TICKET_SEARCH_MS
  const readTimeoutMs = deps.readTimeoutMs ?? readTimeoutMsFor(tickMs)
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number): ScheduledJob => {
      const timer = setTimeout(fn, ms)
      timer.unref()
      return { cancel: () => clearTimeout(timer) }
    })
  /** [projectId, workflowId] → the filter's signature and the ids seen (absent: the next good answer is a baseline) */
  const state = new Map<string, { sig: string; seen: Set<string> }>()
  /** [projectId, workflowId] → the problem text last told (logged and set once per text) */
  const told = new Map<string, string>()
  let job: ScheduledJob | undefined
  let stopped = false
  let running: AbortController | undefined

  const keyOf = (projectId: string, workflowId: string): string => JSON.stringify([projectId, workflowId])

  function tell(projectId: string, workflowId: string, text: string): void {
    const key = keyOf(projectId, workflowId)
    if (told.get(key) === text) return
    told.set(key, text)
    log(`[workflows] ticket search: project ${projectId}, workflow ${workflowId}: ${text}`)
    try {
      deps.setProblem(projectId, workflowId, text)
    } catch (err) {
      log(`[workflows] ticket search: could not record the problem: ${messageOf(err)}`)
    }
  }

  /**
   * A good search for the workflow. Its problem is cleared when this watch told one, and on the trigger's first good
   * answer (its baseline): a search failure stored before a restart, or before a new filter, goes too
   */
  function good(projectId: string, workflowId: string, baseline: boolean): void {
    const key = keyOf(projectId, workflowId)
    if (!told.has(key) && !baseline) return
    told.delete(key)
    try {
      deps.clearProblem(projectId, workflowId)
    } catch (err) {
      log(`[workflows] ticket search: could not clear the problem: ${messageOf(err)}`)
    }
  }

  /** One search, bounded as the ticket watch's reads are (its timeout, the tick's abort) */
  async function bounded(read: (signal: AbortSignal) => Promise<TicketSummary[]>, signal: AbortSignal): Promise<TicketSummary[]> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => controller.abort(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    const stop = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
      timer = setTimeout(() => controller.abort(new Error(`didn't answer in ${Math.ceil(readTimeoutMs / 1000)} s`)), readTimeoutMs)
    })
    try {
      return await Promise.race([Promise.resolve().then(() => read(controller.signal)), stop])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }

  async function searchProject(project: Project, signal: AbortSignal, live: Set<string>): Promise<void> {
    const triggers = searchTriggers(project.workflows ?? [])
    if (triggers.length === 0) return
    const providers = deps.plugins.ticketProviders(project.id)
    const writers = deps.plugins.ticketWriters(project.id)
    // One search per (provider, filter)
    const groups = new Map<string, { provider: string; filter: { statuses: string[]; assignedToMe: boolean }; workflowIds: string[] }>()
    for (const t of triggers) {
      const sig = JSON.stringify([t.filter.provider, t.filter.statuses, t.filter.assignedToMe])
      const key = keyOf(project.id, t.workflowId)
      live.add(key)
      // Another filter than last time: a new baseline
      if (state.get(key)?.sig !== sig) state.delete(key)
      const group = groups.get(sig)
      if (group) group.workflowIds.push(t.workflowId)
      else groups.set(sig, { provider: t.filter.provider, filter: { statuses: t.filter.statuses, assignedToMe: t.filter.assignedToMe }, workflowIds: [t.workflowId] })
    }
    for (const [sig, g] of groups) {
      if (signal.aborted) return
      const name = deps.plugins.pluginName?.(g.provider) ?? g.provider
      const fail = (text: string): void => { for (const id of g.workflowIds) tell(project.id, id, `${TICKET_SEARCH_FAILED}${text}`) }
      if (!providers.some((p) => p.id === g.provider)) { fail(`${name} isn't on in this project`); continue }
      const writer = writers.find((w) => w.id === g.provider)
      const search = writer?.search
      if (!writer || typeof search !== 'function') { fail(`${name} can't search tickets yet`); continue }
      let answer: TicketSummary[]
      try {
        answer = await bounded((s) => search.call(writer, { ...g.filter, statuses: [...g.filter.statuses] }, s), signal)
        if (!Array.isArray(answer)) throw new Error("its answer isn't a list of tickets")
      } catch (err) {
        if (signal.aborted) return
        fail(writeFailure(err, name))
        continue // what was seen is kept
      }
      if (signal.aborted) return
      // A summary without a usable id is skipped: never fired (the router refuses a blank id), never seen
      const found = answer.filter((t) => t !== null && typeof t === 'object' && typeof t.id === 'string' && t.id.trim() !== '')
      const full = answer.length >= MAX_TICKET_SEARCH
      for (const workflowId of g.workflowIds) {
        const key = keyOf(project.id, workflowId)
        const before = state.get(key)
        good(project.id, workflowId, !before)
        const now = new Set(found.map((t) => t.id))
        if (full && before) for (const id of before.seen) if (now.size < MAX_SEEN) now.add(id)
        state.set(key, { sig, seen: now })
        if (!before) continue // a baseline
        for (const t of found) {
          if (before.seen.has(t.id)) continue
          const fact: TicketEnteredFact = { projectId: project.id, workflowId, ticket: { id: t.id, status: String(t.status ?? ''), title: String(t.title ?? ''), url: String(t.url ?? '') } }
          const lost = (err: unknown): void => log(`[workflows] ticket search: ${t.id} entering in project ${project.id} did not reach the router: ${messageOf(err)}`)
          try {
            const r: unknown = deps.onEntered(fact)
            if (r instanceof Promise) r.catch(lost)
          } catch (err) {
            lost(err)
          }
        }
      }
    }
  }

  async function tick(): Promise<void> {
    if (stopped || running) return
    const controller = new AbortController()
    running = controller
    const live = new Set<string>()
    try {
      for (const project of [...deps.projects.all()]) {
        if (controller.signal.aborted) return
        try {
          await searchProject(project, controller.signal, live)
        } catch (err) {
          log(`[workflows] ticket search: project ${project.id}: ${messageOf(err)}`)
        }
      }
      if (controller.signal.aborted) return
      // A trigger that no longer searches (off, deleted, invalid, another scope) starts afresh
      for (const key of [...state.keys()]) if (!live.has(key)) state.delete(key)
      for (const key of [...told.keys()]) if (!live.has(key)) told.delete(key)
    } finally {
      if (running === controller) running = undefined
    }
  }

  return {
    tick,
    start() {
      if (job) return
      stopped = false
      // The next tick is due tickMs after this one started; one still running then makes it skip (tick())
      const next = (): void => {
        job = schedule(() => {
          next()
          void tick()
        }, tickMs)
      }
      next()
      void tick()
    },
    stop() {
      stopped = true
      job?.cancel()
      job = undefined
      running?.abort()
    },
    forgetProject(projectId) {
      for (const map of [state, told]) for (const key of [...map.keys()]) if ((JSON.parse(key) as string[])[0] === projectId) map.delete(key)
    }
  }
}
