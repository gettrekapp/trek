// Workflows' event triggers (W3a): the one place an event becomes a run. The schedule names its
// workflow, `task.start { workflowId }` names its, and a PR event goes to every enabled workflow in
// the project whose PR trigger listens for it. The router finds the run's worktree (a schedule's pin,
// the PR's branch, the task's new worktree), starts it through the engine with no inputs (validation
// keeps event workflows to optional ones), and keeps a refused start as the workflow's
// lastTriggerProblem; the next start clears it. Nothing here retries.
import type { Project } from '../../../src/shared/model/types'
import type { PrTriggerEvent, RunSubject, RunTask, RunTriggerFields, Workflow, WorkflowNode } from '../../../src/shared/model/workflows.ts'
import { MAX_CHECK_NAME, MAX_FAILED_NAMES, type PrEvent } from '../../../src/shared/prWatch.ts'
import { NODE_DEFS, isObject, prTriggerEvents } from '../../../src/shared/workflows/registry.ts'
import { validateWorkflow } from '../../../src/shared/workflows/validate.ts'
import type { WorkflowEngine } from './engine.ts'
import { messageOf } from './nodes.ts'

export type TriggerEvent =
  | { kind: 'schedule'; projectId: string; workflowId: string; slot: number }
  | { kind: 'pr'; projectId: string; repoId: string; branch: string; url: string; event: PrTriggerEvent; checks: string[]; comments: number }
  | { kind: 'task'; projectId: string; workflowId: string; repoId: string; worktreeId: string; task: RunTask }

export interface TriggerOutcome {
  /** The runs started, by id */
  started: string[]
  /** The workflows that matched but did not start, and why */
  refused: { workflowId: string; text: string }[]
}

export interface TriggerRouter {
  fire(event: TriggerEvent): Promise<TriggerOutcome>
}

export interface TriggerRouterDeps {
  engine: Pick<WorkflowEngine, 'start' | 'noteTriggerProblem' | 'clearTriggerProblem'>
  /** The project's workflows (throws for an unknown project) */
  workflows(projectId: string): readonly Workflow[]
  /** The worktree that has `branch` checked out in the repository, still on disk */
  worktreeFor(projectId: string, repoId: string, branch: string): { worktreeId: string; repoId: string; branch: string } | null
  log?(message: string): void
}

/** The PR watch's event as the watcher reports it */
export interface PrEventFact {
  projectId: string
  repoId: string
  branch: string
  url: string
  event: PrEvent
}

const triggerOf = (w: Workflow): WorkflowNode | undefined => w.nodes.find((n) => NODE_DEFS[n.kind]?.group === 'trigger')

/**
 * Whether any enabled workflow starts on `kind`: while one does, the PR watch polls every linked PR ('pr'),
 * and the ticket watcher polls the project's linked tickets ('ticket', W3c)
 */
export function workflowsListening(workflows: readonly Workflow[], kind: 'pr' | 'ticket'): boolean {
  return workflows.some((w) => w.enabled && triggerOf(w)?.kind === `trigger.${kind}`)
}

/** The worktree that has `branch` checked out in the repository `repoId` (and is still on disk) */
export function worktreeOnBranch(project: Pick<Project, 'repositories'>, repoId: string, branch: string): { worktreeId: string; repoId: string; branch: string } | null {
  const repo = project.repositories.find((r) => r.id === repoId)
  const wt = repo?.worktrees.find((w) => w.branch === branch && !w.missing)
  return repo && wt ? { worktreeId: wt.id, repoId: repo.id, branch } : null
}

/** A watch event as the router's PR event: a failed check's names, a comment count */
export function prTriggerEventOf(e: PrEventFact): TriggerEvent {
  const ev = e.event
  return {
    kind: 'pr', projectId: e.projectId, repoId: e.repoId, branch: e.branch, url: e.url, event: ev.kind,
    checks: ev.kind === 'checksFailed' ? [...ev.names] : [], comments: ev.kind === 'comments' ? ev.count : 0
  }
}

/** Not started, and not a problem either (a PR's branch with no worktree) */
const SKIP = Symbol('skip')

export function createTriggerRouter(deps: TriggerRouterDeps): TriggerRouter {
  const log = deps.log ?? ((m: string) => console.error(m))

  /** The run's subject and trigger fields; throws a refusal; SKIP for nothing to do */
  function startOf(event: TriggerEvent, workflow: Workflow, trigger: WorkflowNode): { subject: RunSubject | null; fields: RunTriggerFields } | typeof SKIP {
    switch (event.kind) {
      case 'schedule': {
        const pin = trigger.config.worktree
        let subject: RunSubject | null = null
        // An off or invalid workflow: engine.start's own refusal says why, not the pin's lookup
        const startable = workflow.enabled && !validateWorkflow(workflow).some((p) => p.severity === 'error')
        if (startable && pin !== undefined) {
          // A backstop: validation already refuses a malformed pin
          if (!isObject(pin) || typeof pin.repoId !== 'string' || typeof pin.branch !== 'string') throw new Error("its pinned worktree isn't set")
          const wt = deps.worktreeFor(event.projectId, pin.repoId, pin.branch)
          if (!wt) throw new Error(`its worktree ${pin.branch} is gone`)
          subject = { repositoryId: wt.repoId, worktreeId: wt.worktreeId }
        }
        return { subject, fields: { kind: 'schedule', test: false, slot: event.slot } }
      }
      case 'pr': {
        const wt = deps.worktreeFor(event.projectId, event.repoId, event.branch)
        if (!wt) return SKIP
        return {
          subject: { repositoryId: wt.repoId, worktreeId: wt.worktreeId },
          // The same bounds a test event's checks are held to (checkTestTrigger): run records stay small
          fields: { kind: 'pr', test: false, event: event.event, checks: event.checks.slice(0, MAX_FAILED_NAMES).map((c) => c.slice(0, MAX_CHECK_NAME)), comments: event.comments }
        }
      }
      case 'task':
        return { subject: { repositoryId: event.repoId, worktreeId: event.worktreeId }, fields: { kind: 'task', test: false, task: { ...event.task } } }
    }
  }

  return {
    async fire(event) {
      const outcome: TriggerOutcome = { started: [], refused: [] }
      let list: readonly Workflow[]
      try {
        list = deps.workflows(event.projectId)
      } catch (err) {
        log(`[workflows] a ${event.kind} event for project ${event.projectId}: project gone (${messageOf(err)})`)
        return outcome
      }
      const matched: { id: string; workflow: Workflow | undefined }[] =
        event.kind === 'pr'
          ? list
            .filter((w) => {
              const t = triggerOf(w)
              return w.enabled && t?.kind === 'trigger.pr' && prTriggerEvents(t.config).includes(event.event)
            })
            .map((w) => ({ id: w.id, workflow: w }))
          : [{ id: event.workflowId, workflow: list.find((w) => w.id === event.workflowId) }]
      let noWorktree = false
      for (const { id, workflow } of matched) {
        if (!workflow) {
          outcome.refused.push({ workflowId: id, text: `No workflow with id "${id}"` })
          continue
        }
        try {
          const trigger = triggerOf(workflow)
          if (!trigger) throw new Error('the workflow has no trigger')
          const start = startOf(event, workflow, trigger)
          if (start === SKIP) {
            noWorktree = true
            continue
          }
          const run = deps.engine.start(event.projectId, id, { subject: start.subject, inputs: {}, by: event.kind, trigger: start.fields })
          deps.engine.clearTriggerProblem(event.projectId, id)
          outcome.started.push(run.id)
        } catch (err) {
          const text = messageOf(err)
          deps.engine.noteTriggerProblem(event.projectId, id, text)
          outcome.refused.push({ workflowId: id, text })
        }
      }
      // Not a problem for any workflow, but worth a trace (once per event)
      if (noWorktree && event.kind === 'pr') {
        log(`[workflows] a PR ${event.event} event on ${event.branch} in project ${event.projectId}: no worktree has the branch checked out, nothing started`)
      }
      return outcome
    }
  }
}
