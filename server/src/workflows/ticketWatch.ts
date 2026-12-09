// Workflows W3c: the ticket watch (PROTOCOL.md, "Ticket trigger"). For each project with an enabled
// ticket-triggered workflow it reads the statuses of the tickets linked to the project's worktrees
// through the ticket providers' writers (their optional statusesOf), compares them with what it saw
// last (in memory only) and tells the trigger router of each change. Core keeps the state; a plugin
// only reads. A first sight is a baseline; a rename (same status id) is no change; a ticket the
// provider leaves out, or no longer linked, is forgotten (its next sight is a baseline again).
// Changes go to the router (onChange); a workflow's own write (noteWrite) marks its change byWorkflow.
import type { Project, Repository } from '../../../src/shared/model/types'
import type { TicketStatusOf, TicketWriter } from '../../../src/shared/plugins/server.ts'
import type { TicketProvider } from '../../../src/shared/plugins/tickets.ts'
import { ticketOwner } from '../../../src/shared/tickets.ts'
import type { ScheduledJob } from '../prWatch/watcher.ts'
import { writeFailure } from './ticketWrites.ts'

/** A worktree that links a ticket: on disk, with its branch checked out */
export interface TicketLink {
  repoId: string
  worktreeId: string
  branch: string
}

/** A ticket's status change between two reads */
export interface TicketChange {
  ticketId: string
  from: string
  to: string
}

/** The ticket linked to `branch` in the repository; none for no entry, no ticket or an empty one */
export function branchTicket(repo: Pick<Repository, 'branchData'>, branch: string): string | undefined {
  const data = Object.hasOwn(repo.branchData, branch) ? repo.branchData[branch] : undefined
  return typeof data?.ticket === 'string' && data.ticket !== '' ? data.ticket : undefined
}

/**
 * Every ticket linked in the project, with the worktrees that link it: for each repository, each
 * worktree on disk with a branch checked out whose branch data has a ticket. A ticket linked in two
 * repositories (or on two branches) lists both. Branch data of a branch no worktree has is left out.
 * 2c-2a: on the combined view a branch can be checked out on home and on a worker: it links once,
 * through home's row (else the first worker's), as a PR trigger picks one worktree per branch.
 */
export function linkedTickets(project: Pick<Project, 'repositories'>): Map<string, TicketLink[]> {
  const out = new Map<string, TicketLink[]>()
  for (const repo of project.repositories) {
    // Each branch's link, and whether it is home's row
    const byBranch = new Map<string, { link: TicketLink; home: boolean }>()
    for (const w of repo.worktrees) {
      if (w.missing || !w.branch) continue
      const ticket = branchTicket(repo, w.branch)
      if (ticket === undefined) continue
      const home = !w.server
      const had = byBranch.get(w.branch)
      if (had) {
        // Home's row takes the place a worker's row had
        if (home && !had.home) {
          had.link.worktreeId = w.id
          had.home = true
        }
        continue
      }
      const link = { repoId: repo.id, worktreeId: w.id, branch: w.branch }
      byBranch.set(w.branch, { link, home })
      const links = out.get(ticket)
      if (links) links.push(link)
      else out.set(ticket, [link])
    }
  }
  return out
}

/** One ticket of a provider's answer; none when it isn't one (no status name) */
function statusOf(value: unknown): TicketStatusOf | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { status, statusId } = value as { status?: unknown; statusId?: unknown }
  if (typeof status !== 'string' || status === '') return undefined
  return typeof statusId === 'string' && statusId !== '' ? { status, statusId } : { status }
}

/**
 * Compares a provider's answer for the `asked` tickets with what was seen before (spec §3, steps 4-5):
 * a ticket not seen before is remembered (a baseline, no change); the same status id under another
 * name is a rename (remembered, no change); another status is remembered and is a change; a ticket the
 * answer leaves out (or gives no status name for) is forgotten. The new `seen` holds only the asked
 * tickets the answer has: anything else the old one had is forgotten. The old map is not changed.
 * Ticket ids are compared exactly as linked (no case folding): the answer is keyed by the ids as asked.
 * An answer that isn't a plain object (an array, null, a string) holds no ticket.
 */
export function diffStatuses(
  seen: ReadonlyMap<string, TicketStatusOf>,
  answer: unknown,
  asked: readonly string[]
): { seen: Map<string, TicketStatusOf>; changes: TicketChange[] } {
  const given: Record<string, unknown> =
    typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? (answer as Record<string, unknown>) : {}
  const next = new Map<string, TicketStatusOf>()
  const changes: TicketChange[] = []
  for (const ticketId of new Set(asked)) {
    const now = Object.hasOwn(given, ticketId) ? statusOf(given[ticketId]) : undefined
    if (!now) continue
    next.set(ticketId, now)
    const before = seen.get(ticketId)
    if (!before || before.status === now.status) continue
    // A rename: the provider says it is the same status
    if (before.statusId !== undefined && before.statusId === now.statusId) continue
    changes.push({ ticketId, from: before.status, to: now.status })
  }
  return { seen: next, changes }
}

/** Between ticks; the smokes set another with TREK_SERVER_TICKET_WATCH_MS (main.ts) */
export const TICKET_WATCH_MS = 60_000
/** How long a Set ticket status step's change counts as the workflow's own (`byWorkflow`) */
export const NOTE_WRITE_MS = 600_000
/** Failed reads in a row, per project and provider, before the listening workflows are told */
export const FAILS_BEFORE_PROBLEM = 5

/** A change the watch saw, for the trigger router (triggers.ts ticketTriggerEventOf) */
export interface TicketEventFact {
  projectId: string
  ticketId: string
  from: string
  to: string
  /** The new status is the one a workflow's Set ticket status step set on the ticket in the last NOTE_WRITE_MS */
  byWorkflow: boolean
}

export interface TicketWatchDeps {
  /** The server's projects (ProjectState) */
  projects: { all(): Iterable<Project> }
  /** The plugin registry's: the ticket providers and writers on in a project, and a plugin's name for a problem's text */
  plugins: {
    ticketProviders(projectId: string): readonly TicketProvider[]
    ticketWriters(projectId: string): readonly TicketWriter[]
    pluginName?(pluginId: string): string | undefined
  }
  /** Whether the project has an enabled ticket-triggered workflow (a throw counts as no) */
  listening(projectId: string): boolean
  /**
   * The ids of the project's listening workflows (triggers.ts listeningWorkflowIds), so a problem
   * already told is told again when a workflow starts listening. Without it a problem is told once per text.
   */
  listeners?(projectId: string): readonly string[]
  /** A status change: the router starts the workflows that take it (a throw or a rejection is logged) */
  onChange(e: TicketEventFact): void | Promise<void>
  /** Sets the listening workflows' lastTriggerProblem (no key; failures in a row) */
  setProblem(projectId: string, text: string): void
  /** Default TICKET_WATCH_MS */
  tickMs?: number
  /** How long one provider's read may take before it is aborted and counted as a failure; default readTimeoutMsFor(tickMs) */
  readTimeoutMs?: number
  now?: () => number
  /** Tests: a fake timer (the PR watch's shape) */
  schedule?: (fn: () => void, ms: number) => ScheduledJob
  log?: (message: string) => void
}

export interface TicketWatch {
  /** One pass over the listening projects; resolves when it is done. A tick while one runs, or after stop(), returns at once */
  tick(): Promise<void>
  /** Ticks now, then every tickMs; a second start does nothing */
  start(): void
  /** No more ticks; aborts the running one (its reads; nothing it found fires) */
  stop(): void
  /**
   * A workflow's Set ticket status step is about to set the ticket to `status` (noted before the write: the provider
   * may apply it before it answers, and a read in between must already read byWorkflow). The change to it the watch
   * sees next reads byWorkflow. Tell the handle how the write ended: done(the status the provider set) or done(null)
   * when it failed or changed nothing (the note is taken back, if no later note replaced it).
   */
  noteWrite(projectId: string, ticketId: string, status: string): TicketWriteNote
  /** The project was deleted: its read in flight is aborted; what was seen, its counts and its notes go */
  forgetProject(projectId: string): void
}

/** A noted write's handle (TicketWatch.noteWrite) */
export interface TicketWriteNote {
  /** The write ended: the status the provider set (the note now reads that), or null to take the note back */
  done(status: string | null): void
}

/** A read's bound: two ticks, at least 30 s */
export const readTimeoutMsFor = (tickMs: number): number => Math.max(2 * tickMs, 30_000)

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code

/** A workflow's write: the status, until when it counts, and (once the write ended) the seq it ended at */
interface Note {
  status: string
  until: number
  settled?: number
}

export function createTicketWatch(deps: TicketWatchDeps): TicketWatch {
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((m: string) => console.error(m))
  const tickMs = deps.tickMs ?? TICKET_WATCH_MS
  const readTimeoutMs = deps.readTimeoutMs ?? readTimeoutMsFor(tickMs)
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number): ScheduledJob => {
      const timer = setTimeout(fn, ms)
      timer.unref()
      return { cancel: () => clearTimeout(timer) }
    })
  /** projectId → ticketId → its status as the last good read gave it */
  const seen = new Map<string, Map<string, TicketStatusOf>>()
  /** projectId → ticketId → the status a workflow's step set, and until when that counts */
  const notes = new Map<string, Map<string, Note>>()
  /**
   * Orders writes' ends against reads' starts: a note whose write ended (settled) before a read of its ticket started
   * and that the read doesn't use up is stale (the ticket moved on, or was already there), and goes
   */
  let seq = 0
  /** [projectId, providerId] → failed reads in a row */
  const fails = new Map<string, number>()
  /**
   * [projectId, providerId] → the problem last told and the workflows that were listening then (told
   * again when the text changes, when a workflow starts listening, or after a good read)
   */
  const told = new Map<string, { text: string; to: Set<string> }>()
  let job: ScheduledJob | undefined
  let stopped = false
  /** The tick running now: stop() aborts it */
  let running: AbortController | undefined
  /** The project the running tick reads now: forgetProject aborts it */
  let current: { projectId: string; controller: AbortController } | undefined
  /** Projects forgotten while the running tick goes on: it reads them no more */
  const forgotten = new Set<string>()

  const keyOf = (projectId: string, providerId: string): string => JSON.stringify([projectId, providerId])
  const projectOfKey = (key: string): string => (JSON.parse(key) as string[])[0]

  /** All but its notes: a project that stops listening starts afresh (its next read is a baseline) */
  function dropState(projectId: string): void {
    seen.delete(projectId)
    for (const map of [fails, told]) {
      for (const key of [...map.keys()]) if (projectOfKey(key) === projectId) map.delete(key)
    }
  }

  function tell(projectId: string, providerId: string, text: string): void {
    const key = keyOf(projectId, providerId)
    let listeners: readonly string[] = []
    try {
      listeners = deps.listeners?.(projectId) ?? []
    } catch {
      listeners = []
    }
    const last = told.get(key)
    if (last && last.text === text && listeners.every((id) => last.to.has(id))) return
    told.set(key, { text, to: new Set(last && last.text === text ? [...last.to, ...listeners] : listeners) })
    try {
      deps.setProblem(projectId, text)
    } catch (err) {
      log(`[workflows] ticket watch: project ${projectId}: could not record the problem: ${messageOf(err)}`)
    }
  }

  /** No key: told at once. Anything else: counted, told from the FAILS_BEFORE_PROBLEMth in a row. The text is writeFailure's (never a key) */
  function failed(projectId: string, providerId: string, err: unknown): void {
    const text = writeFailure(err, deps.plugins.pluginName?.(providerId) ?? providerId)
    if (codeOf(err) === 'NOT_CONFIGURED') {
      tell(projectId, providerId, text)
      return
    }
    const key = keyOf(projectId, providerId)
    const count = (fails.get(key) ?? 0) + 1
    fails.set(key, count)
    if (count === 1) log(`[workflows] ticket watch: project ${projectId}: ${text}`)
    if (count >= FAILS_BEFORE_PROBLEM) tell(projectId, providerId, text)
  }

  function succeeded(projectId: string, providerId: string): void {
    const key = keyOf(projectId, providerId)
    fails.delete(key)
    told.delete(key)
  }

  /** Whether the change to `to` is a workflow's own (a live note for that status, used up); an old note goes */
  function byWorkflow(projectId: string, ticketId: string, to: string): boolean {
    const forProject = notes.get(projectId)
    const note = forProject?.get(ticketId)
    if (!forProject || !note) return false
    const live = note.until > now()
    if (live && note.status !== to) return false
    forProject.delete(ticketId)
    if (forProject.size === 0) notes.delete(projectId)
    return live
  }

  /**
   * One provider's read, settled by the first of: its answer, `signal`'s abort (rejects with its reason),
   * or readTimeoutMs (its own signal is aborted; rejects as a failure). A read that ignores its signal
   * can't hold the tick.
   */
  async function bounded<T>(read: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const stop = new Promise<never>((_, reject) => {
      onAbort = (): void => {
        controller.abort(signal.reason)
        reject(signal.reason)
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        const err = new Error(`didn't answer in ${Math.ceil(readTimeoutMs / 1000)} s`)
        controller.abort(err)
        reject(err)
      }, readTimeoutMs)
      // Not unref'd: it is cleared as soon as the read settles or the tick is aborted
    })
    try {
      return await Promise.race([Promise.resolve().then(() => read(controller.signal)), stop])
    } finally {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  async function readProject(project: Project, signal: AbortSignal): Promise<void> {
    const links = linkedTickets(project)
    const providers = deps.plugins.ticketProviders(project.id)
    const writers = deps.plugins.ticketWriters(project.id)
    // Each provider's tickets, in one read of its writer; a writer that can't read statuses is skipped
    const groups = new Map<string, { writer: TicketWriter; read: NonNullable<TicketWriter['statusesOf']>; ids: string[] }>()
    for (const ticketId of links.keys()) {
      const owner = ticketOwner(providers, ticketId)
      const writer = owner ? writers.find((w) => w.id === owner.id) : undefined
      const read = writer?.statusesOf
      if (!owner || !writer || typeof read !== 'function') continue
      const group = groups.get(owner.id)
      if (group) group.ids.push(ticketId)
      else groups.set(owner.id, { writer, read, ids: [ticketId] })
    }
    const before = seen.get(project.id) ?? new Map<string, TicketStatusOf>()
    const after = new Map<string, TicketStatusOf>()
    const changes: TicketChange[] = []
    /** The tickets each good read answered, and the seq it started at */
    const answered: Array<{ ids: string[]; started: number }> = []
    for (const [providerId, { writer, read, ids }] of groups) {
      if (signal.aborted) return
      let answer: unknown
      const started = ++seq
      try {
        answer = await bounded((s) => read.call(writer, ids, s), signal)
        if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) throw new Error("its answer isn't a list of statuses")
      } catch (err) {
        if (signal.aborted) return
        failed(project.id, providerId, err)
        // Nothing fires for its tickets this time; what was seen is kept for the next read
        for (const id of ids) {
          const s = before.get(id)
          if (s) after.set(id, s)
        }
        continue
      }
      if (signal.aborted) return
      succeeded(project.id, providerId)
      const diff = diffStatuses(before, answer, ids)
      // Only the tickets it gave a well-formed status for (diffStatuses' own reading)
      answered.push({ ids: [...diff.seen.keys()], started })
      for (const [id, s] of diff.seen) after.set(id, s)
      changes.push(...diff.changes)
    }
    if (signal.aborted) return
    if (after.size > 0) seen.set(project.id, after)
    else seen.delete(project.id)
    for (const c of changes) {
      const fact: TicketEventFact = { projectId: project.id, ticketId: c.ticketId, from: c.from, to: c.to, byWorkflow: byWorkflow(project.id, c.ticketId, c.to) }
      const lost = (err: unknown): void =>
        log(`[workflows] ticket watch: a change of ${c.ticketId} in project ${project.id} did not reach the router: ${messageOf(err)}`)
      try {
        const result: unknown = deps.onChange(fact)
        if (result instanceof Promise) result.catch(lost)
      } catch (err) {
        lost(err)
      }
    }
    // A note its write had settled before the read started, and that no change used up: the read shows the ticket
    // somewhere else (or already there), so a later move back to it is someone else's
    const forProject = notes.get(project.id)
    if (forProject) {
      for (const { ids, started } of answered) {
        for (const id of ids) {
          const note = forProject.get(id)
          if (note?.settled !== undefined && note.settled < started) forProject.delete(id)
        }
      }
      if (forProject.size === 0) notes.delete(project.id)
    }
  }

  async function readAll(signal: AbortSignal): Promise<void> {
    const listening = new Set<string>()
    for (const project of [...deps.projects.all()]) {
      if (signal.aborted) return
      if (forgotten.has(project.id)) continue
      let on = false
      try {
        on = deps.listening(project.id) === true
      } catch {
        on = false
      }
      if (!on) continue
      listening.add(project.id)
      const controller = new AbortController()
      const abort = (): void => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      current = { projectId: project.id, controller }
      try {
        await readProject(project, controller.signal)
      } catch (err) {
        log(`[workflows] ticket watch: project ${project.id}: ${messageOf(err)}`)
      } finally {
        current = undefined
        signal.removeEventListener('abort', abort)
      }
    }
    if (signal.aborted) return
    // A project that no longer listens (or is gone) starts afresh
    const known = new Set([...seen.keys(), ...[...fails.keys(), ...told.keys()].map(projectOfKey)])
    for (const projectId of known) if (!listening.has(projectId)) dropState(projectId)
  }

  async function tick(): Promise<void> {
    if (stopped || running) return
    const controller = new AbortController()
    running = controller
    forgotten.clear()
    try {
      await readAll(controller.signal)
    } catch (err) {
      log(`[workflows] ticket watch: ${messageOf(err)}`)
    } finally {
      running = undefined
      forgotten.clear()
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

    noteWrite(projectId, ticketId, status) {
      let forProject = notes.get(projectId)
      if (!forProject) notes.set(projectId, (forProject = new Map()))
      const at = now()
      for (const [id, n] of forProject) if (n.until <= at) forProject.delete(id)
      const note: Note = { status, until: at + NOTE_WRITE_MS }
      forProject.set(ticketId, note)
      return {
        done(set) {
          // Only the note placed here: a later write's note, or a read that used this one up, wins
          const map = notes.get(projectId)
          if (map?.get(ticketId) !== note) return
          if (set === null) {
            map.delete(ticketId)
            if (map.size === 0) notes.delete(projectId)
            return
          }
          note.status = set
          note.until = now() + NOTE_WRITE_MS
          note.settled = ++seq
        }
      }
    },

    forgetProject(projectId) {
      dropState(projectId)
      notes.delete(projectId)
      if (running) forgotten.add(projectId)
      if (current?.projectId === projectId) current.controller.abort()
    }
  }
}
