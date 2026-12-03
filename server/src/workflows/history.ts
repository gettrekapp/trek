// Workflow runs in the project history (PROTOCOL.md, "Workflows"); never throws.
import type { WorkflowRun } from '../../../src/shared/model/workflows.ts'
import type { HistoryStore } from '../history/store.ts'

export function recordWorkflowRun(_history: HistoryStore | undefined, _run: WorkflowRun): void {}
