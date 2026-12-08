import { useCallback, useEffect, useState } from 'react'
import type { Workflow } from '../../../shared/model/workflows'
import { useAppStore } from '../store'
import { getBackend } from '../backend'
import { runErrorText, worktreeRunAction } from '../workflows'
import { WorkflowRunDialog } from './WorkflowRunDialog'

/**
 * Runs a workflow picked from a worktree's "Run workflow ▸" (its "…" menu or the sidebar row's right-click): one with no
 * inputs starts at once and the Workflows page shows the run; one with inputs, or a start that failed, opens the Run dialog
 * on that worktree. The dialog holds its own row, and goes if its workflow is deleted meanwhile.
 */
export function useWorktreeWorkflowRun(): { pick: (w: Workflow, path: string) => void; dialog: React.JSX.Element | null } {
  const workflows = useAppStore((s) => s.project?.workflows)
  const [open, setOpen] = useState<{ workflowId: string; path: string; error?: string } | null>(null)
  const pick = useCallback((w: Workflow, path: string) => {
    if (worktreeRunAction(w) === 'dialog') {
      setOpen({ workflowId: w.id, path })
      return
    }
    const backend = getBackend()
    backend.workflows.run(w.id, { worktreePath: path, inputs: {} }).then(
      ({ runId }) => useAppStore.getState().showWorkflow(w.id, runId),
      (err: unknown) => {
        // null: nothing should show (the window already says its link is down)
        const error = runErrorText(err) ?? backend.errors.inline(err)
        if (error) setOpen({ workflowId: w.id, path, error })
      }
    )
  }, [])
  const workflow = open ? workflows?.find((w) => w.id === open.workflowId) : undefined
  const gone = !!open && !workflow
  useEffect(() => {
    if (gone) setOpen(null)
  }, [gone])
  const dialog =
    open && workflow ? (
      <WorkflowRunDialog
        key={`${open.workflowId}:${open.path}:${open.error ?? ''}`}
        workflow={workflow}
        worktreePath={open.path}
        initialError={open.error}
        onClose={() => setOpen(null)}
      />
    ) : null
  return { pick, dialog }
}
