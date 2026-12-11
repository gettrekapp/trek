// A run's property values: the JSON its expressions and templates read (the shape of
// src/shared/workflows/properties.ts's base scope), from the project as it is now.
import type { Project } from '../../../src/shared/model/types'
import type { RunTask, WorkflowRun } from '../../../src/shared/model/workflows.ts'
import type { PrRemote, TicketRead } from '../../../src/shared/workflows/reads.ts'
import { FINDING_STEPS, findingsAt } from '../../../src/shared/workflows/findings.ts'

export function subjectWorktree(project: Project, subject: WorkflowRun['subject']) {
  if (!subject) return undefined
  const repo = project.repositories.find((r) => r.id === subject.repositoryId)
  const worktree = repo?.worktrees.find((w) => w.id === subject.worktreeId && !w.missing)
  return repo && worktree ? { repo, worktree } : undefined
}

/** `trigger.*` and, for a task-started run, `task.*` (W3a); a run stored before W3a has no `test` */
function triggerValues(t: WorkflowRun['trigger']): { trigger: Record<string, unknown>; task?: RunTask } {
  const test = t.test === true
  if (t.kind === 'task') {
    const { task, ...rest } = t
    return { trigger: { ...rest, test }, task }
  }
  return { trigger: { ...t, test } }
}

/**
 * W5: what a step read before it ran: `ticket.*` / `pr.*` beyond their local fields, with the ticket id
 * or PR link each was read for (a root relinked meanwhile keeps only its local fields)
 */
export interface RemoteValues {
  ticket?: { id: string; details: TicketRead }
  pr?: { url: string; details: PrRemote }
}

/** The subject's branch's data (its ticket, PR, tag…), when it has a worktree on a branch */
function branchDataOf(project: Project, subject: WorkflowRun['subject']) {
  const found = subjectWorktree(project, subject)
  const branch = found?.worktree.branch
  const data = found && branch && Object.hasOwn(found.repo.branchData, branch) ? found.repo.branchData[branch] : undefined
  return { found, branch, data }
}

/** W5: the ticket id and PR link the run's subject links now (null when none) */
export function linkedOf(project: Project, subject: WorkflowRun['subject']): { ticket: string | null; pr: string | null } {
  const { data } = branchDataOf(project, subject)
  return { ticket: data?.ticket || null, pr: data?.pr || null }
}

/** `remote`: the step's ticket and PR reads (W5), merged under the local fields; only while that root still links what was read */
export function runValues(project: Project, run: Pick<WorkflowRun, 'subject' | 'inputs' | 'trigger' | 'steps'> & Partial<Pick<WorkflowRun, 'findings'>>, remote: RemoteValues = {}): Record<string, unknown> {
  const { found, branch, data } = branchDataOf(project, run.subject)
  const steps: Record<string, unknown> = {}
  // W8: how many of each step's records have finished (a loop's passes), counted now
  const passes = new Map<string, number>()
  for (const s of run.steps) if (!s.setAside && s.status !== 'running' && s.status !== 'waiting') passes.set(s.nodeId, (passes.get(s.nodeId) ?? 0) + 1)
  run.steps.forEach((s, i) => {
    // Run handling: a set-aside record (retried, or before a Run from here) no longer counts
    if (s.setAside || s.status === 'running' || s.status === 'waiting') return
    // W7b: a Start agent's or Start agents' findings: its record's pass, counted now (late reports count)
    const findings = FINDING_STEPS.includes(s.kind) ? { findings: findingsAt(run, i) } : {}
    steps[s.nodeId] = { error: s.error ?? null, ...(s.outputs ?? {}), ...findings, passes: passes.get(s.nodeId) ?? 0 }
  })
  const { trigger, task } = triggerValues(run.trigger)
  return {
    worktree: found && branch
      ? { id: found.worktree.id, name: found.worktree.name, branch, path: found.worktree.path, server: found.worktree.server?.name ?? 'home', tag: data?.tag ?? null, customTags: data?.customTags ?? [], note: data?.note ?? null }
      : null,
    ticket: data?.ticket ? { ...(remote.ticket?.id === data.ticket ? remote.ticket.details : {}), id: data.ticket } : null,
    pr: data?.pr ? { ...(remote.pr?.url === data.pr ? remote.pr.details : {}), url: data.pr, watched: data.prWatch !== undefined } : null,
    trigger,
    ...(task ? { task } : {}),
    inputs: run.inputs,
    steps
  }
}
