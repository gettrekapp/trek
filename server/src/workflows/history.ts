// Workflow runs in the project history (PROTOCOL.md, "Workflows"); never throws.
import { MAX_HISTORY_FIELD, MAX_VALUE_TEXT, type HistoryActor } from '../../../src/shared/model/history.ts'
import type { WorkflowRun } from '../../../src/shared/model/workflows.ts'
import type { HistoryStore } from '../history/store.ts'

const ACTOR: Record<WorkflowRun['trigger']['by'], HistoryActor> = { user: { kind: 'user' }, mcp: { kind: 'mcp' }, trek: { kind: 'trek' } }

export function recordWorkflowRun(history: HistoryStore | undefined, run: WorkflowRun): void {
  if (!history) return
  try {
    history.record(run.projectId, {
      id: `workflow-run:${run.id}`.slice(0, MAX_HISTORY_FIELD),
      at: run.endedAt ?? run.updatedAt,
      kind: 'workflow.run',
      actor: ACTOR[run.trigger.by],
      subject: { type: 'workflow', id: run.workflowId.slice(0, MAX_HISTORY_FIELD), name: run.workflowName.slice(0, MAX_HISTORY_FIELD) },
      to: { text: run.status },
      ...(run.error ? { detail: run.error.slice(0, MAX_VALUE_TEXT) } : {})
    })
  } catch (err) {
    console.error(`[workflows] history: ${(err as Error).message}`)
  }
}
