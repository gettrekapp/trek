// A run's property values: the JSON its expressions and templates read (the shape of
// src/shared/workflows/properties.ts's base scope), from the project as it is now.
import type { Project } from '../../../src/shared/model/types'
import type { WorkflowRun } from '../../../src/shared/model/workflows.ts'

export function subjectWorktree(project: Project, subject: WorkflowRun['subject']) {
  if (!subject) return undefined
  const repo = project.repositories.find((r) => r.id === subject.repositoryId)
  const worktree = repo?.worktrees.find((w) => w.id === subject.worktreeId && !w.missing)
  return repo && worktree ? { repo, worktree } : undefined
}

export function runValues(project: Project, run: Pick<WorkflowRun, 'subject' | 'inputs' | 'trigger' | 'steps'>): Record<string, unknown> {
  const found = subjectWorktree(project, run.subject)
  const branch = found?.worktree.branch
  const data = found && branch && Object.hasOwn(found.repo.branchData, branch) ? found.repo.branchData[branch] : undefined
  const steps: Record<string, unknown> = {}
  for (const s of run.steps) {
    if (s.status === 'running' || s.status === 'waiting') continue
    steps[s.nodeId] = { error: s.error ?? null, ...(s.outputs ?? {}) }
  }
  return {
    worktree: found && branch
      ? { id: found.worktree.id, name: found.worktree.name, branch, path: found.worktree.path, tag: data?.tag ?? null, customTags: data?.customTags ?? [], note: data?.note ?? null }
      : null,
    ticket: data?.ticket ? { id: data.ticket } : null,
    pr: data?.pr ? { url: data.pr, watched: data.prWatch !== undefined } : null,
    trigger: run.trigger,
    inputs: run.inputs,
    steps
  }
}
