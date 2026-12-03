// The window's workflow saves, one at a time per workflow. Pure: workflowSaves.ts wires it to the
// store and the backend. Each job reads the newest stored workflow when its turn comes (content and
// version together), builds its draft from it and sends it against that version. The backend's
// save resolves only once the window's mirror holds it, so the next job sees the new version: two
// fields of one workflow saved back to back both go through. A draft is never sent against a
// version newer than the content it was built from.
import type { Workflow, WorkflowInputDraft } from '../../shared/model/workflows.ts'
import { draftFromWorkflow } from './workflows.ts'

export interface SaveQueueDeps<R extends { version: number }> {
  /** The stored workflow as the window has it now; undefined when it is gone */
  latest(workflowId: string): Workflow | undefined
  /** workflow.save; resolves once the window's mirror holds the save */
  send(draft: WorkflowInputDraft, expectedVersion: number): Promise<R>
}

/** A job's outcome: not sent (nothing to change), or the save's result and the workflow it was built from */
export type QueuedSave<R> = { sent: false } | { sent: true; result: R; from: Workflow }

export interface SaveQueue<R> {
  /**
   * Runs after the workflow's earlier jobs settle. `build` gets the newest stored workflow and
   * returns the draft to save, or null to skip; a draft that changes nothing is skipped too.
   * Rejects with the save's error (its `code` the wire code), or NOT_FOUND when the workflow is gone.
   */
  enqueue(workflowId: string, build: (latest: Workflow) => WorkflowInputDraft | null): Promise<QueuedSave<R>>
}

export function createSaveQueue<R extends { version: number }>(deps: SaveQueueDeps<R>): SaveQueue<R> {
  const tails = new Map<string, Promise<unknown>>()
  return {
    enqueue(workflowId, build) {
      const run = async (): Promise<QueuedSave<R>> => {
        const from = deps.latest(workflowId)
        if (!from) throw Object.assign(new Error('The workflow was deleted'), { code: 'NOT_FOUND' })
        const draft = build(from)
        if (!draft || JSON.stringify(draft) === JSON.stringify(draftFromWorkflow(from))) return { sent: false }
        const result = await deps.send(draft, from.version)
        return { sent: true, result, from }
      }
      const job = (tails.get(workflowId) ?? Promise.resolve()).then(run, run)
      tails.set(workflowId, job)
      const forget = (): void => {
        if (tails.get(workflowId) === job) tails.delete(workflowId)
      }
      job.then(forget, forget)
      return job
    }
  }
}
