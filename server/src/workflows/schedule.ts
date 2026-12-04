// Workflows' schedule triggers (W3a): the automations' scheduler rules (planSchedule, LATE_MS, the
// same clock and tick hooks) over the project's workflows. A workflow's schedule state is on its record
// (`scheduleState.lastSlot`, `missed`, `nextRunAt`), so a restart picks up where it left off and
// reports the downtime as missed. A due slot goes to the trigger router. Whatever the router answers,
// the slot has been handled: a refused start is the workflow's lastTriggerProblem and is never retried.
// The client never sets these fields; a save keeps them, or starts them afresh (withScheduleState).
import type { Workflow } from '../../../src/shared/model/workflows.ts'
import { nextSlot, parseCron } from '../../../src/shared/cron.ts'
import { codedError } from '../errors.ts'
import { AUTOMATION_TICK_MS, planSchedule, type TickPlan } from '../automations/scheduler.ts'
import type { TriggerRouter } from './triggers.ts'
import type { AutomationMissed } from '../../../src/shared/model/types'

export interface WorkflowScheduleEntry {
  id: string
  enabled: boolean
  cron: string
  timeZone: string
  lastSlot: number
  missed?: AutomationMissed
}

/** One tick over a project's schedule-triggered workflows: automations' plan, the same rules */
export function planWorkflowTick(entries: readonly WorkflowScheduleEntry[], now: number): TickPlan {
  return planSchedule(entries.map(({ timeZone, ...e }) => ({ ...e, tz: timeZone })), now)
}

/** A workflow's schedule trigger's cron and time zone (none for another trigger) */
export function scheduleTriggerOf(w: Pick<Workflow, 'nodes'>): { cron: string; timeZone: string } | undefined {
  const t = w.nodes.find((n) => n.kind === 'trigger.schedule')
  if (!t) return undefined
  return { cron: typeof t.config.cron === 'string' ? t.config.cron : '', timeZone: typeof t.config.timeZone === 'string' ? t.config.timeZone : '' }
}

/** The schedule's first slot after `after`; none for a cron or time zone that does not work here */
export function nextRunOf(s: { cron: string; timeZone: string }, after: number): number | undefined {
  try {
    return nextSlot(parseCron(s.cron), s.timeZone, after)
  } catch {
    return undefined
  }
}

/**
 * The schedule state a saved workflow carries: none when it is off or has no schedule trigger; from
 * `now` (missed cleared) when it is new, was off, or its cron or time zone changed; else what it had.
 * `nextRunAt` is the first slot after `now` (absent when none).
 */
export function withScheduleState(before: Workflow | undefined, saved: Workflow, now: number): Workflow {
  const { scheduleState: _state, nextRunAt: _next, missed: _missed, ...rest } = saved
  const s = scheduleTriggerOf(saved)
  if (!saved.enabled || !s) return rest
  const prev = before ? scheduleTriggerOf(before) : undefined
  const keep = before?.enabled === true && before.scheduleState !== undefined && prev?.cron === s.cron && prev.timeZone === s.timeZone
  const next = nextRunOf(s, now)
  return {
    ...rest,
    scheduleState: { lastSlot: keep ? before.scheduleState!.lastSlot : now },
    ...(keep && before.missed ? { missed: before.missed } : {}),
    ...(next !== undefined ? { nextRunAt: next } : {})
  }
}

export interface WorkflowScheduleDeps {
  /** Every project's workflows */
  workflows(): Iterable<{ projectId: string; workflows: readonly Workflow[] }>
  /** Changes a project's stored workflows (published and saved) */
  save(projectId: string, change: (list: Workflow[]) => void): void
  router: Pick<TriggerRouter, 'fire'>
  now?: () => number
  tickMs?: number
  log?: (message: string) => void
}

export interface WorkflowSchedule {
  start(): void
  stop(): void
  /** One tick over every project; resolves once its due slots have gone to the router */
  check(): Promise<void>
  /** The missed-runs answer: runOnce fires the latest missed slot; either way `missed` goes. NOT_FOUND for an unknown workflow */
  resolveMissed(projectId: string, workflowId: string, action: 'runOnce' | 'skip'): Promise<void>
}

export function createWorkflowSchedule(deps: WorkflowScheduleDeps): WorkflowSchedule {
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((m: string) => console.error(m))
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<void> | undefined
  /** Set by stop(): a tick still going fires no further slots */
  let stopped = false

  const fireSlot = async (projectId: string, workflowId: string, slot: number): Promise<void> => {
    try {
      await deps.router.fire({ kind: 'schedule', projectId, workflowId, slot })
    } catch (err) {
      log(`[workflows] ${projectId}/${workflowId}: the schedule's slot did not reach the router: ${(err as Error).message}`)
    }
  }

  async function checkProject(projectId: string, workflows: readonly Workflow[], at: number): Promise<void> {
    const fresh = new Set<string>()
    const entries: WorkflowScheduleEntry[] = []
    for (const w of workflows) {
      const s = scheduleTriggerOf(w)
      if (!w.enabled || !s) continue
      // Saved before this server kept schedule state: it starts counting now
      if (!w.scheduleState) fresh.add(w.id)
      else entries.push({ id: w.id, enabled: true, ...s, lastSlot: w.scheduleState.lastSlot, ...(w.missed ? { missed: w.missed } : {}) })
    }
    const plan = planWorkflowTick(entries, at)
    if (fresh.size === 0 && plan.updates.length === 0) return
    const updates = new Map(plan.updates.map((u) => [u.id, u]))
    // Only what is still on with a schedule when the change applies (an earlier project's router calls were awaited)
    const applied = new Set<string>()
    deps.save(projectId, (list) => {
      for (const w of list) {
        const s = scheduleTriggerOf(w)
        if (!w.enabled || !s) continue
        const u = updates.get(w.id)
        if (fresh.has(w.id)) w.scheduleState = { lastSlot: at }
        else if (u) {
          w.scheduleState = { lastSlot: u.lastSlot }
          if (u.missed) w.missed = u.missed
          else delete w.missed
          applied.add(w.id)
        } else continue
        const next = nextRunOf(s, at)
        if (next !== undefined) w.nextRunAt = next
        else delete w.nextRunAt
      }
    })
    for (const { id, slot } of plan.due) {
      if (stopped) return
      if (applied.has(id)) await fireSlot(projectId, id, slot)
    }
  }

  async function checkAll(): Promise<void> {
    const at = now()
    for (const { projectId, workflows } of [...deps.workflows()]) {
      try {
        await checkProject(projectId, workflows, at)
      } catch (err) {
        log(`[workflows] schedule: project ${projectId}: ${(err as Error).message}`)
      }
    }
  }

  // A tick still going (its router calls) is shared, never doubled
  const check = (): Promise<void> => (running ??= checkAll().finally(() => (running = undefined)))

  return {
    start() {
      if (timer) return
      stopped = false
      void check()
      timer = setInterval(() => void check(), deps.tickMs ?? AUTOMATION_TICK_MS)
      timer.unref?.()
    },
    stop() {
      stopped = true
      if (timer) clearInterval(timer)
      timer = undefined
    },
    check,
    async resolveMissed(projectId, workflowId, action) {
      const entry = [...deps.workflows()].find((p) => p.projectId === projectId)
      const w = entry?.workflows.find((x) => x.id === workflowId)
      if (!w) throw codedError('NOT_FOUND', `No workflow with id "${workflowId}"`)
      if (!w.missed) return
      const slot = w.scheduleState?.lastSlot
      deps.save(projectId, (list) => {
        const target = list.find((x) => x.id === workflowId)
        if (target) delete target.missed
      })
      if (action === 'runOnce' && slot !== undefined) await fireSlot(projectId, workflowId, slot)
    }
  }
}
