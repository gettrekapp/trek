// The automations' scheduler: every tick (30 s) it reads each project's enabled automations,
// runs the one whose latest slot is on time (at most LATE_MS old) and records the rest as missed
// (a laptop asleep, the server down), for the user to answer in a window. Everything it needs is
// on the project (`lastSlot`, `missed`, `history`), so a restart picks up where it left off and
// its first check reports the downtime. Each automation has one run tab, a Global session with
// `context.automationId` set: a run opens it (none yet, or the user closed it) or renews it as a
// brand-new conversation, the prompt its first message; while the previous run is still busy the
// run is skipped. A failure or a skip is recorded, never retried.
import { readFileSync } from 'node:fs'
import type { Automation, AutomationMissed, AutomationRun, Project, Session, SessionContext } from '../../../src/shared/model/types'
import { formatWall, parseCron, slotSpan } from '../../../src/shared/cron.ts'
import type { LlmSelection } from '../../../src/shared/providers/types'
import { codedError } from '../errors.ts'
import { runEvent } from '../history/migrate.ts'
import { BY_USER, clampActor, type Attribution } from '../history/record.ts'
import type { HistoryStore } from '../history/store.ts'
import type { ProjectState } from '../projects/state.ts'
import { MAX_TITLE_LENGTH } from '../sessions/limits.ts'
import type { RunBy, RunCaller, RunSubject } from '../../../src/shared/model/workflows.ts'
import { worktreeOnBranch } from '../workflows/triggers.ts'

export const AUTOMATION_TICK_MS = 30_000
/**
 * A run tab whose pty a run started this recently is busy: the agent may not have printed yet (a
 * tab is `idle` until it does), and a second run would renew it under the first.
 */
export const STARTING_MS = 10_000
/** A slot this old or less still runs; older, it is missed. */
export const LATE_MS = 2 * 60_000
export const AUTOMATION_HISTORY = 20
const MAX_ERROR = 200
/** A run's Global session's size until a window shows it (a window resizes it). */
const RUN_COLS = 120
const RUN_ROWS = 32

export interface TickUpdate {
  id: string
  lastSlot: number
  /** null: clear it */
  missed: AutomationMissed | null
}

export interface TickPlan {
  updates: TickUpdate[]
  due: { id: string; slot: number }[]
}

/** One schedule as a tick sees it: automations' and workflows' schedule triggers (W3a) alike */
export interface ScheduleEntry {
  id: string
  enabled: boolean
  cron: string
  tz: string
  /** The latest slot handled (run or counted missed) */
  lastSlot: number
  missed?: AutomationMissed
}

/**
 * What one tick does to a list of schedules: the latest slot since `lastSlot` runs when it is at most
 * LATE_MS old; otherwise the slots are added to `missed`. An on-time slot clears `missed`. Pure.
 */
export function planSchedule(entries: readonly ScheduleEntry[], now: number): TickPlan {
  const plan: TickPlan = { updates: [], due: [] }
  for (const e of entries) {
    if (!e.enabled) continue
    let span
    try {
      span = slotSpan(parseCron(e.cron), e.tz, e.lastSlot, now)
    } catch {
      continue // saved before a stricter check, or a timezone this machine lacks: leave it be
    }
    if (!span) continue
    if (now - span.last <= LATE_MS) {
      plan.updates.push({ id: e.id, lastSlot: span.last, missed: null })
      plan.due.push({ id: e.id, slot: span.last })
    } else {
      plan.updates.push({ id: e.id, lastSlot: span.last, missed: { since: e.missed?.since ?? span.first, count: (e.missed?.count ?? 0) + span.count } })
    }
  }
  return plan
}

/** What one tick does to a project's automations. Pure. */
export function planTick(automations: readonly Automation[], now: number): TickPlan {
  return planSchedule(
    automations.map((a) => ({ id: a.id, enabled: a.enabled, cron: a.schedule.cron, tz: a.schedule.tz, lastSlot: a.lastSlot, ...(a.missed ? { missed: a.missed } : {}) })),
    now
  )
}

export interface StartGlobal {
  projectId: string
  worktreeId: null
  title: string
  llm?: LlmSelection
  initialMessage: string
  cols: number
  rows: number
}

export interface RenewSession {
  projectId: string
  sessionId: string
  title: string
  /** null: the project's Global agent now */
  llm: LlmSelection | null
  initialMessage: string
  cols: number
  rows: number
}

/** What a workflow automation's run asks of the workflow engine (WorkflowEngine.start) */
export interface WorkflowStarter {
  start(projectId: string, workflowId: string, req: { subject: RunSubject | null; inputs: unknown; by: RunBy; startedBy?: RunCaller }): { id: string }
}

export interface AutomationSchedulerDeps {
  projects: ProjectState
  sessions: {
    /** `options` is the server's own path: a client's session.start cannot set a context */
    start(p: StartGlobal, options: { context: SessionContext }): { sessionId: string; ptyId: string }
    renew(p: RenewSession): { ptyId: string }
  }
  /** Where each run is recorded (`automation.run`); without it nothing is */
  history?: HistoryStore
  now?: () => number
  tickMs?: number
  log?: (message: string) => void
}

export class AutomationScheduler {
  readonly now: () => number
  private readonly deps: AutomationSchedulerDeps
  private timer: ReturnType<typeof setInterval> | undefined
  /**
   * automationId → the pty its latest run started and when (the scheduler's clock). In memory only:
   * after a restart no run tab has a live pty of a run.
   */
  private readonly launched = new Map<string, { ptyId: string; at: number }>()
  /** The workflow engine, once built (after the scheduler: its env's tool context holds the scheduler) */
  private workflows: WorkflowStarter | undefined

  constructor(deps: AutomationSchedulerDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
  }

  /** Wires in the workflow engine that workflow automations start their runs with; without it their runs fail */
  setWorkflows(engine: WorkflowStarter | undefined): void {
    this.workflows = engine
  }

  start(): void {
    if (this.timer) return
    this.check()
    this.timer = setInterval(() => this.check(), this.deps.tickMs ?? AUTOMATION_TICK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  /** One tick over every project. A project that fails is logged and tried again next tick. */
  check(): void {
    for (const project of [...this.deps.projects.all()]) {
      try {
        this.checkProject(project)
      } catch (err) {
        this.deps.log?.(`automations: project ${project.id}: ${(err as Error).message}`)
      }
    }
  }

  private checkProject(project: Project): void {
    if (!project.automations?.length) return
    const plan = planTick(project.automations, this.now())
    if (plan.updates.length === 0) return
    const byId = new Map(plan.updates.map((u) => [u.id, u]))
    this.deps.projects.apply(project.id, (d) => {
      for (const a of d.automations ?? []) {
        const u = byId.get(a.id)
        if (!u) continue
        a.lastSlot = u.lastSlot
        if (u.missed) a.missed = u.missed
        else delete a.missed
      }
    })
    for (const { id, slot } of plan.due) {
      try {
        this.run(project.id, id, 'schedule', slot)
      } catch (err) {
        this.deps.log?.(`automations: ${project.id}/${id}: ${(err as Error).message}`)
      }
    }
  }

  /**
   * Runs the automation now in its run tab (opened, or renewed) and records it; skips it while the
   * tab is busy. `error`: why it failed (as thrown) or was skipped (CONFLICT). A manual run is the
   * `attribution`'s, its reason included (the user when absent); a scheduled or missed one is Trek's.
   */
  run(projectId: string, automationId: string, trigger: AutomationRun['trigger'], slot?: number, attribution?: Attribution, caller?: RunCaller): { run: AutomationRun; error?: unknown } {
    const project = this.deps.projects.require(projectId)
    const a = project.automations?.find((x) => x.id === automationId)
    if (!a) throw codedError('NOT_FOUND', `No automation with id "${automationId}"`)
    const at = this.now()
    const base = { at, ...(slot !== undefined ? { slot } : {}), trigger }
    if (a.workflow) return this.record(projectId, a, trigger, attribution, this.startWorkflow(project, a, base, trigger, attribution, caller))
    const tab = project.globalSessions.find((s) => s.context?.kind === 'automation' && s.context.automationId === automationId)
    const title = runTitle(a, slot ?? at)
    let run: AutomationRun
    let error: unknown
    const recent = this.launched.get(automationId)
    const starting = tab?.ptyId !== undefined && recent?.ptyId === tab.ptyId && at - recent.at < STARTING_MS
    if (tab && (starting || isBusy(tab))) {
      run = { ...base, outcome: 'skipped', error: SKIPPED }
      error = codedError('CONFLICT', `${a.name}: ${SKIPPED}`)
    } else {
      try {
        let sessionId: string
        let ptyId: string
        if (tab) {
          ;({ ptyId } = this.deps.sessions.renew({ projectId, sessionId: tab.id, title, llm: a.llm ?? null, initialMessage: a.prompt, cols: RUN_COLS, rows: RUN_ROWS }))
          sessionId = tab.id
        } else {
          ;({ sessionId, ptyId } = this.deps.sessions.start(
            { projectId, worktreeId: null, title, ...(a.llm ? { llm: a.llm } : {}), initialMessage: a.prompt, cols: RUN_COLS, rows: RUN_ROWS },
            { context: { kind: 'automation', automationId } }
          ))
        }
        this.launched.set(automationId, { ptyId, at })
        run = { ...base, outcome: 'ran', sessionId }
      } catch (err) {
        error = err
        run = { ...base, outcome: 'failed', error: (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR) }
      }
    }
    return this.record(projectId, a, trigger, attribution, error === undefined ? { run } : { run, error })
  }

  /**
   * A workflow automation's run: a run of its workflow on the worktree that has its branch checked out now, by the
   * automation (scheduled, missed) or by whoever ran it now (manual: the user, or the MCP caller kept as startedBy).
   * Whatever the engine refuses (the workflow off, deleted or changed, a busy `skip`, inputs no longer right) is the
   * run's failure, recorded and never retried, as a prompt automation's failed start is.
   */
  private startWorkflow(project: Project, a: Automation, base: Pick<AutomationRun, 'at' | 'slot' | 'trigger'>, trigger: AutomationRun['trigger'], attribution: Attribution | undefined, caller: RunCaller | undefined): { run: AutomationRun; error?: unknown } {
    const w = a.workflow!
    try {
      if (!this.workflows) throw codedError('TOOL_ERROR', 'this server runs no workflows')
      let subject: RunSubject | null = null
      if (w.worktree) {
        const found = worktreeOnBranch(project, w.worktree.repoId, w.worktree.branch)
        if (!found) throw codedError('NOT_FOUND', `no worktree has ${w.worktree.branch} checked out`)
        subject = { repositoryId: found.repoId, worktreeId: found.worktreeId }
      }
      const by: RunBy = trigger === 'manual' ? ((attribution ?? BY_USER).actor.kind === 'mcp' ? 'mcp' : 'user') : 'automation'
      const started = this.workflows.start(project.id, w.workflowId, { subject, inputs: w.inputs ?? {}, by, ...(caller ? { startedBy: caller } : {}) })
      return { run: { ...base, outcome: 'ran', workflowRunId: started.id } }
    } catch (err) {
      return { run: { ...base, outcome: 'failed', error: (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR) }, error: err }
    }
  }

  /** Records a run in the automation's `history` and the project history; returns it as given */
  private record(projectId: string, a: Automation, trigger: AutomationRun['trigger'], attribution: Attribution | undefined, out: { run: AutomationRun; error?: unknown }): { run: AutomationRun; error?: unknown } {
    const { run } = out
    this.deps.projects.apply(projectId, (d) => {
      const target = d.automations?.find((x) => x.id === a.id)
      if (target) target.history = [run, ...target.history].slice(0, AUTOMATION_HISTORY)
    })
    try {
      const manual = trigger === 'manual' ? (attribution ?? BY_USER) : undefined
      this.deps.history?.record(projectId, runEvent(a, run, manual ? clampActor(manual.actor) : { kind: 'trek' }, manual?.reason))
    } catch (err) {
      this.deps.log?.(`automations: ${projectId}/${a.id}: run not recorded in the history: ${(err as Error).message}`)
    }
    return out
  }
}

const SKIPPED = 'previous run still working'

/**
 * A run tab still on the previous run: working, waiting on the user, or with an open decision (a
 * decision left on an exited tab waits on nothing).
 */
function isBusy(s: Session): boolean {
  return s.status === 'working' || s.status === 'attention' || (s.decision !== undefined && s.status !== 'exited')
}

/** "<name> · HH:MM" in the automation's timezone. */
export function runTitle(a: Automation, at: number): string {
  return `${a.name} · ${formatWall(at, a.schedule.tz)}`.slice(0, MAX_TITLE_LENGTH)
}

/**
 * `TREK_SERVER_AUTOMATION_CLOCK_FILE`, for the smokes only: the scheduler's "now" is the number of
 * milliseconds in that file, read each time (Date.now when it can't be read).
 */
export function clockFromFile(file: string | undefined): (() => number) | undefined {
  if (!file) return undefined
  return () => {
    try {
      const n = Number(readFileSync(file, 'utf8').trim())
      return Number.isFinite(n) && n > 0 ? n : Date.now()
    } catch {
      return Date.now()
    }
  }
}
