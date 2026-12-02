// The automations' past runs (Automation.history, the newest 20) imported into the project history
// at server start. Ids are `run:<automationId>:<at>`, the ones the scheduler gives new runs, so a
// run is never in the history twice and running this at every start is harmless.
import { MAX_HISTORY_FIELD, MAX_HISTORY_REASON, MAX_VALUE_TEXT, type HistoryActor, type HistoryEvent } from '../../../src/shared/model/history.ts'
import type { AutomationRun } from '../../../src/shared/model/types'
import type { HistoryStore } from './store.ts'

export const runEventId = (automationId: string, at: number): string => `run:${automationId}:${at}`
export const runDetail = (run: Pick<AutomationRun, 'trigger' | 'error'>): string => (run.error ? `${run.trigger} · ${run.error}` : run.trigger)

/** An automation run's history entry; `reason`: a manual run's, as its caller gave it (clamped) */
export function runEvent(a: { id: string; name: string }, run: AutomationRun, actor: HistoryActor, reason?: string): HistoryEvent {
  const why = reason?.trim().slice(0, MAX_HISTORY_REASON)
  return {
    id: runEventId(a.id, run.at).slice(0, MAX_HISTORY_FIELD),
    at: run.at,
    kind: 'automation.run',
    actor,
    subject: { type: 'automation', id: a.id.slice(0, MAX_HISTORY_FIELD), name: a.name.slice(0, MAX_HISTORY_FIELD) },
    to: { text: run.outcome },
    detail: runDetail(run).slice(0, MAX_VALUE_TEXT),
    ...(why ? { reason: why } : {})
  }
}

interface MigratableProject {
  id: string
  automations?: readonly { id: string; name: string; history?: readonly AutomationRun[] }[]
}

/**
 * Imports every project's past runs; never throws. A past manual run is put down to the user: the
 * runs an MCP tool started can't be told apart any more.
 */
export function migrateAutomationRuns(history: HistoryStore, projects: Iterable<MigratableProject>): void {
  for (const p of projects) {
    try {
      const events = (p.automations ?? []).flatMap((a) =>
        (a.history ?? []).map((run) => runEvent(a, run, run.trigger === 'manual' ? { kind: 'user' } : { kind: 'trek' }))
      )
      if (events.length > 0) history.importEvents(p.id, events)
    } catch (err) {
      console.warn(`[history] ${p.id}: past automation runs not imported: ${(err as Error).message}`)
    }
  }
}
