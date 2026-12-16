// Workflow runs in the project history (PROTOCOL.md, "Workflows"); never throws.
import { randomUUID } from 'node:crypto'
import { MAX_HISTORY_FIELD, MAX_HISTORY_REASON, MAX_VALUE_TEXT, type HistoryActor } from '../../../src/shared/model/history.ts'
import type { RunBy, RunCaller, WorkflowRun } from '../../../src/shared/model/workflows.ts'
import { clampActor } from '../history/record.ts'
import type { HistoryStore } from '../history/store.ts'
import type { HeldMark } from './heldEvents.ts'

/** Event-started runs (W3a; W3c's ticket) are Trek's */
const ACTOR: Record<RunBy, HistoryActor> = {
  user: { kind: 'user' }, mcp: { kind: 'mcp' }, trek: { kind: 'trek' }, schedule: { kind: 'trek' }, pr: { kind: 'trek' }, task: { kind: 'trek' }, ticket: { kind: 'trek' }, automation: { kind: 'trek' }, workflow: { kind: 'trek' }
}

/**
 * The MCP call the entry names (W4a): a cancelled run's canceller when an agent cancelled it, else an MCP
 * run's starter; undefined when a person or Trek did it
 */
function callerOf(run: WorkflowRun): RunCaller | undefined {
  if (run.status === 'cancelled' && run.cancelledBy) return run.cancelledBy
  return run.trigger.by === 'mcp' ? run.startedBy : undefined
}

/** Who the entry names: the calling session of the MCP call (W4a), else the run's starter */
function actorOf(run: WorkflowRun): HistoryActor {
  const caller = callerOf(run)
  if (!caller) return ACTOR[run.trigger.by]
  return clampActor({
    kind: 'mcp',
    ...(caller.terminalId !== undefined ? { terminalId: caller.terminalId } : {}),
    ...(caller.sessionTitle !== undefined ? { sessionTitle: caller.sessionTitle } : {})
  })
}

export function recordWorkflowRun(history: HistoryStore | undefined, run: WorkflowRun): void {
  if (!history) return
  try {
    // A run a person cancelled still names its MCP starter, but not the starter's reason: that reason was for starting it
    const cancelledByPerson = run.status === 'cancelled' && !run.cancelledBy
    const reason = cancelledByPerson ? undefined : callerOf(run)?.reason?.slice(0, MAX_HISTORY_REASON)
    // Run handling: each Run from here makes the run's next end a new entry (the first end keeps its own)
    const again = run.steps.filter((s) => s.manual?.action === 'runFrom').length
    history.record(run.projectId, {
      id: `workflow-run:${run.id}${again > 0 ? `:${again}` : ''}`.slice(0, MAX_HISTORY_FIELD),
      at: run.endedAt ?? run.updatedAt,
      kind: 'workflow.run',
      actor: actorOf(run),
      ...(reason ? { reason } : {}),
      subject: { type: 'workflow', id: run.workflowId.slice(0, MAX_HISTORY_FIELD), name: run.workflowName.slice(0, MAX_HISTORY_FIELD) },
      to: { text: run.status },
      ...(run.error ? { detail: run.error.slice(0, MAX_VALUE_TEXT) } : {})
    })
  } catch (err) {
    console.error(`[workflows] history: ${(err as Error).message}`)
  }
}

/** 2c-2a: a held event's line on its workflow (waiting, started, dropped), as Trek; never throws */
export function recordHeldLine(history: HistoryStore | undefined, mark: HeldMark, text: string, at: number): void {
  if (!history) return
  try {
    history.record(mark.projectId, {
      id: `workflow-held:${randomUUID()}`,
      at,
      kind: 'workflow.held',
      actor: { kind: 'trek' },
      subject: { type: 'workflow', id: mark.workflowId.slice(0, MAX_HISTORY_FIELD), name: mark.workflowName.slice(0, MAX_HISTORY_FIELD) },
      ...(mark.branch ? { context: { repoId: mark.repoId.slice(0, MAX_HISTORY_FIELD), branch: mark.branch.slice(0, MAX_HISTORY_FIELD) } } : {}),
      to: { text: text.slice(0, MAX_VALUE_TEXT) }
    })
  } catch (err) {
    console.error(`[workflows] history: ${(err as Error).message}`)
  }
}
