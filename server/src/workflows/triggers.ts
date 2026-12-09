// Workflows' event triggers (W3a): the one place an event becomes a run. The schedule names its
// workflow, `task.start { workflowId }` names its, and a PR event goes to every enabled workflow in
// the project whose PR trigger listens for it; W3c: a ticket's status change goes to every enabled
// workflow whose ticket trigger takes it, once per worktree that links the ticket, under a loop guard.
// The router finds the run's worktree (a schedule's pin, the PR's branch, the task's new worktree, the
// ticket's worktrees; W7c: none for a ticket the search watch saw enter an any-ticket trigger's statuses), starts it through the engine with no inputs (validation keeps event workflows to
// optional ones), and keeps a refused start as the workflow's lastTriggerProblem; the next start clears
// it. Nothing here retries.
import type { Project } from '../../../src/shared/model/types'
import type { PrTriggerEvent, RunBy, RunSubject, RunTask, RunTicket, RunTriggerFields, Workflow, WorkflowNode } from '../../../src/shared/model/workflows.ts'
import { MAX_RUN_TICKET_ID, MAX_RUN_TICKET_TITLE, MAX_RUN_TICKET_URL, MAX_TICKET_STATUS } from '../../../src/shared/model/workflows.ts'
import { MAX_CHECK_NAME, MAX_FAILED_NAMES, type PrEvent } from '../../../src/shared/prWatch.ts'
import { NODE_DEFS, isObject, prTriggerEvents, ticketScopeOf, ticketSearchFilter, ticketTriggerStatuses } from '../../../src/shared/workflows/registry.ts'
import { validateWorkflow } from '../../../src/shared/workflows/validate.ts'
import type { WorkflowEngine } from './engine.ts'
import type { HeldEvent, HeldEvents } from './heldEvents.ts'
import { messageOf } from './nodes.ts'
import { linkedTickets, type TicketEventFact } from './ticketWatch.ts'

export type TriggerEvent =
  | { kind: 'schedule'; projectId: string; workflowId: string; slot: number }
  | { kind: 'pr'; projectId: string; repoId: string; branch: string; url: string; event: PrTriggerEvent; checks: string[]; comments: number }
  | { kind: 'task'; projectId: string; workflowId: string; repoId: string; worktreeId: string; task: RunTask }
  | { kind: 'ticket'; projectId: string; ticketId: string; from: string; to: string; byWorkflow: boolean; worktrees: Array<{ repoId: string; worktreeId: string }> }
  /** W7c: the search watch saw `ticket` enter one of the any-ticket trigger's statuses of workflow `workflowId` */
  | { kind: 'ticketEntered'; projectId: string; workflowId: string; ticket: RunTicket }

export interface TriggerOutcome {
  /** The runs started, by id */
  started: string[]
  /** The workflows that matched but did not start, and why (a ticket event: once per worktree refused) */
  refused: { workflowId: string; text: string }[]
  /** 2c-2a: the starts held for an offline worker's row (absent when none) */
  held?: { workflowId: string; worktreeId: string }[]
}

export interface TriggerRouter {
  fire(event: TriggerEvent): Promise<TriggerOutcome>
  /** A deleted project: its loop guard counts go (W3c) */
  forgetProject(projectId: string): void
  /** Tests: how many (project, workflow, ticket) counts the loop guard keeps */
  loopGuardSize(): number
  /**
   * 2c-2a: a worker went offline or came back (the session watch's worker.state). Back: its held events start, each
   * re-checked (workflow on, row still there and up); either way the project's held events are pruned first
   */
  onWorkerState(projectId: string, workerId: string, offline: boolean): void
  /** 2c-2a: drops held events whose workflow is off or gone, or whose row left the combined view, each with its line */
  pruneHeld(projectId: string): void
}

export interface TriggerRouterDeps {
  engine: Pick<WorkflowEngine, 'start' | 'noteTriggerProblem' | 'clearTriggerProblem'>
  /** The project's workflows (throws for an unknown project) */
  workflows(projectId: string): readonly Workflow[]
  /** The worktree that has `branch` checked out in the repository, still on disk */
  worktreeFor(projectId: string, repoId: string, branch: string): { worktreeId: string; repoId: string; branch: string } | null
  /** 2c-2a: a row of the combined view (viewLookups.rowOf); with `held`, a PR or ticket start on an offline worker's row is held */
  rowOf?(projectId: string, worktreeId: string): RowOf | undefined
  /** 2c-2a: where held events wait; absent: no holding (engine.start refuses an offline worker's row) */
  held?: HeldEvents
  /** The loop guard's clock (W3c); default Date.now */
  now?: () => number
  log?(message: string): void
}

/** The PR watch's event as the watcher reports it */
export interface PrEventFact {
  projectId: string
  repoId: string
  branch: string
  url: string
  event: PrEvent
}

/** W3c's loop guard: at most this many ticket-started runs of a workflow per ticket … */
export const LOOP_GUARD_STARTS = 10
/** … in this rolling window */
export const LOOP_GUARD_MS = 3_600_000

const triggerOf = (w: Workflow): WorkflowNode | undefined => w.nodes.find((n) => NODE_DEFS[n.kind]?.group === 'trigger')

/** W3c: a trigger for linked tickets (W7c: an any-ticket trigger is the search watch's, never the ticket watch's) */
const linkedTicketTrigger = (t: WorkflowNode | undefined): boolean => t?.kind === 'trigger.ticket' && ticketScopeOf(t.config) !== 'any'
const listensFor = (w: Workflow, kind: 'pr' | 'ticket'): boolean => {
  const t = triggerOf(w)
  return w.enabled && (kind === 'ticket' ? linkedTicketTrigger(t) : t?.kind === 'trigger.pr')
}

/**
 * Whether any enabled workflow starts on `kind`: while one does, the PR watch polls every linked PR ('pr'),
 * and the ticket watcher polls the project's linked tickets ('ticket', W3c: linked ticket triggers only, W7c)
 */
export function workflowsListening(workflows: readonly Workflow[], kind: 'pr' | 'ticket'): boolean {
  return workflows.some((w) => listensFor(w, kind))
}

/** The enabled workflows that start on `kind` (W3c: the ticket watch's problems go to each; 'ticket': linked ticket triggers only, W7c) */
export function listeningWorkflowIds(workflows: readonly Workflow[], kind: 'pr' | 'ticket'): string[] {
  return workflows.filter((w) => listensFor(w, kind)).map((w) => w.id)
}

/** W7c: the enabled workflows with a ticket trigger for any ticket, with their search (the search watch's) */
export function searchTriggers(workflows: readonly Workflow[]): Array<{ workflowId: string; filter: ReturnType<typeof ticketSearchFilter> }> {
  return workflows.flatMap((w) => {
    const t = triggerOf(w)
    return w.enabled && t?.kind === 'trigger.ticket' && ticketScopeOf(t.config) === 'any' ? [{ workflowId: w.id, filter: ticketSearchFilter(t.config) }] : []
  })
}

/** W7c: a found ticket's fields cut to a run's bounds (the tracker's text is not ours to trust) */
export function cutRunTicket(t: RunTicket): RunTicket {
  const cut = (s: unknown, n: number): string => (typeof s === 'string' ? Array.from(s).slice(0, n).join('') : '')
  return { id: cut(t.id, MAX_RUN_TICKET_ID), status: cut(t.status, MAX_TICKET_STATUS), title: cut(t.title, MAX_RUN_TICKET_TITLE), url: cut(t.url, MAX_RUN_TICKET_URL) }
}

/** The ticket watch's listeners (W3c): the ids of the project's workflows listening for ticket changes; [] for a missing project */
export function ticketListeners(projects: { require(projectId: string): Pick<Project, 'workflows'> }, projectId: string): string[] {
  let workflows: readonly Workflow[]
  try {
    workflows = projects.require(projectId).workflows ?? []
  } catch {
    return []
  }
  return listeningWorkflowIds(workflows, 'ticket')
}

/**
 * The worktree that has `branch` checked out in the repository `repoId` (and is still on disk). 2c-2a: on the
 * combined view, home's row before a worker's (linkedTickets picks the same)
 */
export function worktreeOnBranch(project: Pick<Project, 'repositories'>, repoId: string, branch: string): { worktreeId: string; repoId: string; branch: string } | null {
  const repo = project.repositories.find((r) => r.id === repoId)
  const on = repo?.worktrees.filter((w) => w.branch === branch && !w.missing) ?? []
  const wt = on.find((w) => !w.server) ?? on[0]
  return repo && wt ? { worktreeId: wt.id, repoId: repo.id, branch } : null
}

/** A watch event as the router's PR event: a failed check's names, a comment count */
export function prTriggerEventOf(e: PrEventFact): TriggerEvent {
  const ev = e.event
  return {
    kind: 'pr', projectId: e.projectId, repoId: e.repoId, branch: e.branch, url: e.url, event: ev.kind,
    checks: ev.kind === 'checksFailed' ? [...ev.names] : [], comments: ev.kind === 'comments' ? ev.count : 0
  }
}

/** W3c: the ticket watch's change as the router's event, with the worktrees that link the ticket now */
export function ticketTriggerEventOf(e: TicketEventFact, project: Pick<Project, 'repositories'>): TriggerEvent {
  const worktrees = (linkedTickets(project).get(e.ticketId) ?? []).map(({ repoId, worktreeId }) => ({ repoId, worktreeId }))
  return { kind: 'ticket', projectId: e.projectId, ticketId: e.ticketId, from: e.from, to: e.to, byWorkflow: e.byWorkflow, worktrees }
}

/** 2c-2a: a worktree row of the combined view: where it is, and on which worker (offline: not online now) */
export interface RowOf {
  repoId: string
  branch: string
  server?: { id: string; name: string; offline: boolean }
}

/**
 * 2c-2a: the triggers' lookups on the combined view (home's rows and its workers'): `server.ts` passes `combined`.
 * `workerState` (the hub's) says whether a worker is up; without it a row's `serverOffline` does
 */
export function viewLookups(view: (projectId: string) => Project, workerState?: (projectId: string, workerId: string) => 'online' | 'offline' | 'gone') {
  const viewOf = (projectId: string): Project | undefined => {
    try {
      return view(projectId)
    } catch {
      return undefined // the project is gone
    }
  }
  return {
    worktreeFor: (projectId: string, repoId: string, branch: string) => worktreeOnBranch(view(projectId), repoId, branch),
    /** The ticket watch's projects, each as the combined view (a project gone meanwhile is left as it is) */
    projects: (all: () => Iterable<Project>) => ({ all: (): Project[] => [...all()].map((p) => viewOf(p.id) ?? p) }),
    ticketEvent: (e: TicketEventFact): TriggerEvent => ticketTriggerEventOf(e, view(e.projectId)),
    rowOf(projectId: string, worktreeId: string): RowOf | undefined {
      const project = viewOf(projectId)
      for (const repo of project?.repositories ?? []) {
        const w = repo.worktrees.find((x) => x.id === worktreeId && !x.missing)
        if (!w) continue
        const server = w.server
          ? { id: w.server.id, name: w.server.name, offline: workerState ? workerState(projectId, w.server.id) !== 'online' : w.serverOffline === true }
          : undefined
        return { repoId: repo.id, branch: w.branch ?? '', ...(server ? { server } : {}) }
      }
      return undefined
    }
  }
}

/**
 * Whether a ticket trigger takes a change from `from` to `to`: `to` is one of its To names, and its From is empty (any)
 * or names `from`. Exact names, both sides trimmed (the trigger's read as ticketTriggerStatuses reads them, the
 * provider's as it sent them, but for spaces around them)
 */
export function ticketTriggerMatches(config: Record<string, unknown>, from: string, to: string): boolean {
  const names = ticketTriggerStatuses(config)
  return names.to.includes(to.trim()) && (names.from.length === 0 || names.from.includes(from.trim()))
}

/** A time on the server's clock as HH:MM, rounded up to the minute (the loop guard's "skipped until") */
export function clockTime(ms: number): string {
  const d = new Date(Math.ceil(ms / 60_000) * 60_000)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Whether the workflow's trigger takes a PR or ticket event (the events that go to every listening workflow) */
function listensTo(event: TriggerEvent, t: WorkflowNode | undefined): boolean {
  if (event.kind === 'pr') return t?.kind === 'trigger.pr' && prTriggerEvents(t.config).includes(event.event)
  if (event.kind === 'ticket') return linkedTicketTrigger(t) && ticketTriggerMatches(t!.config, event.from, event.to)
  return false
}

/** Not started, and not a problem either (a PR's branch, or a ticket, with no worktree) */
const SKIP = Symbol('skip')

type Start = { subject: RunSubject | null; fields: RunTriggerFields }

export function createTriggerRouter(deps: TriggerRouterDeps): TriggerRouter {
  const log = deps.log ?? ((m: string) => console.error(m))
  const now = deps.now ?? Date.now
  /** [projectId, workflowId, ticketId] → its ticket starts within the last LOOP_GUARD_MS, oldest first (in memory) */
  const ticketStarts = new Map<string, number[]>()
  /** When the loop guard was last swept of counts whose newest start left the window */
  let lastSweep = -Infinity

  /** Drops every count whose newest start is older than LOOP_GUARD_MS; at most once a minute */
  function sweepGuard(): void {
    const at = now()
    if (at - lastSweep < 60_000) return
    lastSweep = at
    for (const [key, starts] of ticketStarts) {
      if ((starts.at(-1) ?? -Infinity) <= at - LOOP_GUARD_MS) ticketStarts.delete(key)
    }
  }

  /** The loop guard: throws its refusal once the ticket has started the workflow LOOP_GUARD_STARTS times in the window */
  function guardTicket(key: string, ticketId: string): void {
    const at = now()
    const recent = (ticketStarts.get(key) ?? []).filter((t) => t > at - LOOP_GUARD_MS)
    if (recent.length > 0) ticketStarts.set(key, recent)
    else ticketStarts.delete(key)
    if (recent.length >= LOOP_GUARD_STARTS) {
      throw new Error(`${ticketId} started this workflow ${LOOP_GUARD_STARTS} times in the last hour: skipped until ${clockTime(recent[0] + LOOP_GUARD_MS)}`)
    }
  }

  /** The runs' subjects and trigger fields; throws a refusal; SKIP for nothing to do */
  function startsOf(event: TriggerEvent, workflow: Workflow, trigger: WorkflowNode): Start[] | typeof SKIP {
    switch (event.kind) {
      case 'schedule': {
        const pin = trigger.config.worktree
        let subject: RunSubject | null = null
        // An off or invalid workflow: engine.start's own refusal says why, not the pin's lookup
        const startable = workflow.enabled && !validateWorkflow(workflow).some((p) => p.severity === 'error')
        if (startable && pin !== undefined) {
          // A backstop: validation already refuses a malformed pin
          if (!isObject(pin) || typeof pin.repoId !== 'string' || typeof pin.branch !== 'string') throw new Error("its pinned worktree isn't set")
          const wt = deps.worktreeFor(event.projectId, pin.repoId, pin.branch)
          if (!wt) throw new Error(`its worktree ${pin.branch} is gone`)
          subject = { repositoryId: wt.repoId, worktreeId: wt.worktreeId }
        }
        return [{ subject, fields: { kind: 'schedule', test: false, slot: event.slot } }]
      }
      case 'pr': {
        const wt = deps.worktreeFor(event.projectId, event.repoId, event.branch)
        if (!wt) return SKIP
        return [{
          subject: { repositoryId: wt.repoId, worktreeId: wt.worktreeId },
          // The same bounds a test event's checks are held to (checkTestTrigger): run records stay small
          fields: { kind: 'pr', test: false, event: event.event, checks: event.checks.slice(0, MAX_FAILED_NAMES).map((c) => c.slice(0, MAX_CHECK_NAME)), comments: event.comments }
        }]
      }
      case 'task':
        return [{ subject: { repositoryId: event.repoId, worktreeId: event.worktreeId }, fields: { kind: 'task', test: false, task: { ...event.task } } }]
      case 'ticket': {
        if (event.worktrees.length === 0) return SKIP
        // The names as the provider gave them, bounded as a test event's are (MAX_TICKET_STATUS)
        const fields: RunTriggerFields = { kind: 'ticket', test: false, from: event.from.slice(0, MAX_TICKET_STATUS), to: event.to.slice(0, MAX_TICKET_STATUS), byWorkflow: event.byWorkflow }
        return event.worktrees.map((w) => ({ subject: { repositoryId: w.repoId, worktreeId: w.worktreeId }, fields }))
      }
      case 'ticketEntered':
        // fire() has already cut the ticket (cutRunTicket); a blank id would key every such run on `ticket:`
        if (event.ticket.id.trim() === '') throw new Error('the ticket has no id')
        return [{ subject: null, fields: { kind: 'ticket', test: false, scope: 'any', event: 'entered', ticket: { ...event.ticket } } }]
    }
  }

  /** One start (fire's, or a held event's release): returns the run's id; throws the refusal */
  function startOne(projectId: string, workflowId: string, start: Start, by: RunBy, guard: { key: string; ticketId: string } | undefined): string {
    if (guard) guardTicket(guard.key, guard.ticketId)
    const run = deps.engine.start(projectId, workflowId, { subject: start.subject, inputs: {}, by, trigger: start.fields })
    if (guard) ticketStarts.set(guard.key, [...(ticketStarts.get(guard.key) ?? []), now()])
    deps.engine.clearTriggerProblem(projectId, workflowId)
    return run.id
  }

  /** 2c-2a: why a held event can't start any more; undefined while it still can */
  function heldGone(e: HeldEvent, list: readonly Workflow[]): string | undefined {
    const w = list.find((x) => x.id === e.workflowId)
    if (!w) return 'the workflow was deleted'
    if (!w.enabled) return 'the workflow is off'
    const t = triggerOf(w)
    if (t?.kind !== (e.by === 'pr' ? 'trigger.pr' : 'trigger.ticket')) return 'the workflow has another trigger now'
    // Its trigger was edited: the event's PR event name, or the ticket's change, isn't one it takes any more
    const f = e.fields
    const listens = f.kind === 'pr' ? prTriggerEvents(t.config).includes(f.event)
      : f.kind === 'ticket' && 'from' in f ? linkedTicketTrigger(t) && ticketTriggerMatches(t.config, f.from, f.to)
      : true
    if (!listens) return 'the workflow no longer listens to it'
    const row = deps.rowOf?.(e.projectId, e.worktreeId)
    if (!row || row.server?.id !== e.workerId) return 'its worktree is gone'
    return undefined
  }

  function pruneHeld(projectId: string): void {
    const held = deps.held
    if (!held) return
    const pending = held.list(projectId)
    if (pending.length === 0) return
    let list: readonly Workflow[]
    try {
      list = deps.workflows(projectId)
    } catch {
      held.forgetProject(projectId) // the project is gone, and its history with it
      return
    }
    for (const e of pending) {
      const why = heldGone(e, list)
      if (why) held.drop(e, why)
    }
  }

  return {
    forgetProject(projectId) {
      for (const key of [...ticketStarts.keys()]) if ((JSON.parse(key) as string[])[0] === projectId) ticketStarts.delete(key)
      deps.held?.forgetProject(projectId)
    },
    loopGuardSize: () => ticketStarts.size,
    pruneHeld,
    onWorkerState(projectId, workerId, offline) {
      const held = deps.held
      if (!held) return
      pruneHeld(projectId)
      if (offline) return
      for (const e of held.list(projectId)) {
        if (e.workerId !== workerId) continue
        // The session watch's word and the view can disagree for a moment: a row still offline waits for the next one
        if (deps.rowOf?.(projectId, e.worktreeId)?.server?.offline) continue
        const guard = e.ticketId !== undefined ? { key: JSON.stringify([projectId, e.workflowId, e.ticketId]), ticketId: e.ticketId } : undefined
        try {
          startOne(projectId, e.workflowId, { subject: e.subject, fields: e.fields }, e.by, guard)
          held.release(e)
        } catch (err) {
          const text = messageOf(err)
          deps.engine.noteTriggerProblem(projectId, e.workflowId, text)
          held.drop(e, text)
        }
      }
    },
    async fire(raw) {
      // W7c: an entered ticket is cut once, so the run, the loop guard's key and its refusal all name the same id
      const event: TriggerEvent = raw.kind === 'ticketEntered' ? { ...raw, ticket: cutRunTicket(raw.ticket) } : raw
      const outcome: TriggerOutcome = { started: [], refused: [] }
      sweepGuard()
      let list: readonly Workflow[]
      try {
        list = deps.workflows(event.projectId)
      } catch (err) {
        log(`[workflows] a ${event.kind} event for project ${event.projectId}: project gone (${messageOf(err)})`)
        return outcome
      }
      // 2c-2a: held events whose workflow or row has gone are dropped before this event can replace them
      pruneHeld(event.projectId)
      const matched: { id: string; workflow: Workflow | undefined }[] =
        event.kind === 'pr' || event.kind === 'ticket'
          ? list.filter((w) => w.enabled && listensTo(event, triggerOf(w))).map((w) => ({ id: w.id, workflow: w }))
          : [{ id: event.workflowId, workflow: list.find((w) => w.id === event.workflowId) }]
      const refuse = (id: string, err: unknown): void => {
        const text = messageOf(err)
        deps.engine.noteTriggerProblem(event.projectId, id, text)
        outcome.refused.push({ workflowId: id, text })
      }
      let noWorktree = false
      for (const { id, workflow } of matched) {
        if (!workflow) {
          outcome.refused.push({ workflowId: id, text: `No workflow with id "${id}"` })
          continue
        }
        let starts: Start[]
        try {
          const trigger = triggerOf(workflow)
          if (!trigger) throw new Error('the workflow has no trigger')
          const found = startsOf(event, workflow, trigger)
          if (found === SKIP) {
            noWorktree = true
            continue
          }
          starts = found
        } catch (err) {
          refuse(id, err)
          continue
        }
        // A ticket's starts are counted per workflow and ticket (the loop guard; W7c: an entered ticket's too); only those that start count
        const ticketId = event.kind === 'ticket' ? event.ticketId : event.kind === 'ticketEntered' ? event.ticket.id : undefined
        const guard = ticketId !== undefined ? { key: JSON.stringify([event.projectId, id, ticketId]), ticketId } : undefined
        for (const start of starts) {
          // 2c-2a: a PR or ticket start on a worker's row that is offline waits for it (newest wins), checked before the
          // loop guard: a held start is not counted until it starts
          if ((event.kind === 'pr' || event.kind === 'ticket') && deps.held && start.subject) {
            const row = deps.rowOf?.(event.projectId, start.subject.worktreeId)
            if (row?.server?.offline) {
              deps.held.hold({
                projectId: event.projectId, workflowId: id, workflowName: workflow.name, worktreeId: start.subject.worktreeId, repoId: row.repoId, branch: row.branch,
                workerId: row.server.id, workerName: row.server.name, what: event.kind === 'pr' ? 'PR event' : 'ticket event',
                subject: start.subject, fields: start.fields, by: event.kind, ...(event.kind === 'ticket' ? { ticketId: event.ticketId } : {})
              })
              ;(outcome.held ??= []).push({ workflowId: id, worktreeId: start.subject.worktreeId })
              continue
            }
          }
          try {
            outcome.started.push(startOne(event.projectId, id, start, event.kind === 'ticketEntered' ? 'ticket' : event.kind, guard))
          } catch (err) {
            refuse(id, err)
          }
        }
      }
      // Not a problem for any workflow, but worth a trace (once per event)
      if (noWorktree && event.kind === 'pr') {
        log(`[workflows] a PR ${event.event} event on ${event.branch} in project ${event.projectId}: no worktree has the branch checked out, nothing started`)
      }
      if (noWorktree && event.kind === 'ticket') {
        log(`[workflows] a ticket change of ${event.ticketId} in project ${event.projectId}: no worktree links it, nothing started`)
      }
      return outcome
    }
  }
}
