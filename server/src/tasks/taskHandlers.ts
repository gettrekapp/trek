// Tasks' v2 methods (PROTOCOL.md, "Tasks"). Every change is on the project (`tasks`), so the
// project topic carries it to every window. Each refuses while the project has Tasks off.
import { existsSync } from 'node:fs'
import * as gitService from '../../../src/host/gitService.ts'
import type { HistoryKind, HistorySubject } from '../../../src/shared/model/history.ts'
import type { Project, Task } from '../../../src/shared/model/types'
import { slugifyTaskTitle, taskBranchName, taskPrompt } from '../../../src/shared/tasks.ts'
import { codedError, isPassthroughCode } from '../errors.ts'
import { recordSubject, type SubjectExtra } from '../history/record.ts'
import { recordSessionStarted } from '../history/sessionRecorder.ts'
import { repoIn } from '../projects/model.ts'
import { requireBoolean, requireString } from '../validate.ts'
import type { V2Context } from '../v2.ts'
import { checkLlm } from '../sessions/manager.ts'
import { MAX_TITLE_LENGTH } from '../sessions/limits.ts'
import { defaultWorktreePath, viaGit, worktreeHandlers } from '../worktreeHandlers.ts'
import { findWorkflow } from '../workflows/model.ts'
import { messageOf } from '../workflows/nodes.ts'
import {
  checkTaskInput,
  deleteTask,
  findTask,
  recordTaskStart,
  reorderTasks,
  requireTasksOn,
  saveTask,
  setTaskArchived,
  setTaskCompleted
} from './model.ts'

type Handler = (params: any, ctx: V2Context) => unknown

function expectedUpdatedAt(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) throw codedError('BAD_REQUEST', 'expectedUpdatedAt must be an integer')
  return value
}

/**
 * Changes the project's tasks after checking Tasks is on; an empty list removes the field. A change
 * that returns the list it was given leaves the project alone (apply then publishes and saves nothing).
 */
export function withTasks<T>(ctx: V2Context, projectId: unknown, change: (list: readonly Task[]) => { list: readonly Task[]; result: T }): T {
  return ctx.projects.apply(projectId as string, (d) => {
    requireTasksOn(d)
    const before = d.tasks ?? []
    const { list, result } = change(before)
    if (list === before) return result
    if (list.length > 0) d.tasks = [...list]
    else delete d.tasks
    return result
  })
}

/** A task as the history names it: its title as stored now (or `title`, for one about to go) */
function taskSubject(ctx: V2Context, projectId: string, id: string, title?: string): HistorySubject {
  return { type: 'task', id, name: title ?? ctx.projects.require(projectId).tasks?.find((t) => t.id === id)?.title ?? id }
}

/** Records a task change once it went through; never throws */
function recordTask(ctx: V2Context, projectId: string, id: string, kind: HistoryKind, title?: string, extra?: SubjectExtra): void {
  try {
    recordSubject(ctx, projectId, taskSubject(ctx, projectId, id, title), kind, extra)
  } catch (err) {
    console.warn(`[history] could not record ${kind} on task ${id}: ${(err as Error).message}`)
  }
}

const sameText = (a: Task, b: Task): boolean => a.title === b.title && a.details === b.details && a.status === b.status

/** A task session's terminal size until a window shows it (as start_session's). */
const START_COLS = 120
const START_ROWS = 32
const MAX_BRANCH_TRIES = 99

/** The first of task/<slug>, task/<slug>-2 … that names no local branch and no existing default worktree folder. GIT_ERROR when git cannot read the branches. */
export async function freeTaskBranch(repoPath: string, slug: string): Promise<string> {
  for (let n = 1; n <= MAX_BRANCH_TRIES; n++) {
    const branch = taskBranchName(slug, n)
    if ((await viaGit(() => gitService.localBranchSha(repoPath, branch))) === null && !existsSync(defaultWorktreePath(repoPath, branch))) return branch
  }
  throw codedError('BAD_REQUEST', `${taskBranchName(slug, 1)} and its -2 … -${MAX_BRANCH_TRIES} are all taken; rename the task or delete some of those branches`)
}

/** W3a: what `task.start { workflowId }` refuses before any git work */
function checkTaskWorkflow(ctx: V2Context, project: Project, workflowId: string, llm: unknown): void {
  // No session starts: a model would be silently ignored
  if (llm !== undefined && llm !== null) throw codedError('BAD_REQUEST', "llm doesn't apply when a workflow starts the task")
  if (!ctx.workflowTriggers) throw codedError('TOOL_ERROR', 'this server runs no workflows')
  const w = findWorkflow(project.workflows ?? [], workflowId)
  if (!w.enabled) throw codedError('CONFLICT', 'the workflow is off')
  if (!w.nodes.some((n) => n.kind === 'trigger.task')) throw codedError('BAD_REQUEST', "the workflow doesn't start on a task")
}

export const taskHandlers: Record<string, Handler> = {
  'task.save': (p, ctx) => {
    const input = checkTaskInput(p.task)
    const expected = expectedUpdatedAt(p.expectedUpdatedAt)
    let kind: HistoryKind | undefined
    const result = withTasks(ctx, p.projectId, (list) => {
      const { list: next, id, updatedAt } = saveTask(list, input, Date.now(), ctx.projects.newId, expected)
      const before = input.id === undefined ? undefined : list.find((t) => t.id === id)
      const after = next.find((t) => t.id === id)
      kind = !before ? 'task.created' : after && !sameText(before, after) ? 'task.edited' : undefined
      return { list: next, result: { id, updatedAt } }
    })
    if (kind) recordTask(ctx, p.projectId, result.id, kind)
    return result
  },

  'task.setCompleted': (p, ctx) => {
    const id = requireString(p.taskId, 'taskId')
    const completed = requireBoolean(p.completed, 'completed')
    const changed = withTasks(ctx, p.projectId, (list) => {
      const next = setTaskCompleted(list, id, completed, Date.now())
      return { list: next, result: next !== list }
    })
    if (changed) recordTask(ctx, p.projectId, id, completed ? 'task.completed' : 'task.reopened')
    return null
  },

  'task.setArchived': (p, ctx) => {
    const id = requireString(p.taskId, 'taskId')
    const archived = requireBoolean(p.archived, 'archived')
    const changed = withTasks(ctx, p.projectId, (list) => {
      const next = setTaskArchived(list, id, archived, Date.now())
      return { list: next, result: next !== list }
    })
    if (changed) recordTask(ctx, p.projectId, id, archived ? 'task.archived' : 'task.unarchived')
    return null
  },

  'task.delete': (p, ctx) => {
    const id = requireString(p.taskId, 'taskId')
    let title: string | undefined
    withTasks(ctx, p.projectId, (list) => {
      title = list.find((t) => t.id === id)?.title
      return { list: deleteTask(list, id), result: null }
    })
    recordTask(ctx, p.projectId, id, 'task.deleted', title)
    return null
  },

  'task.reorder': (p, ctx) => withTasks(ctx, p.projectId, (list) => ({ list: reorderTasks(list, p.taskIds), result: null })),

  // A new worktree on task/<slug> in the repository asked for, and a session there with the task as
  // its first message. The worktree is made by worktree.create's own handler. A session that fails
  // to start leaves the worktree (as create_worktree then start_session would) and is recorded
  // without a session id; the error names the branch.
  // W3a: with `workflowId` no session starts; the router's task event runs that workflow on the new
  // worktree, and a refused run keeps the worktree and answers `runError`.
  'task.start': async (p, ctx) => {
    const projectId = requireString(p.projectId, 'projectId')
    const taskId = requireString(p.taskId, 'taskId')
    const project = ctx.projects.require(projectId)
    requireTasksOn(project)
    const task = findTask(project.tasks ?? [], taskId)
    if (task.archivedAt !== undefined) throw codedError('BAD_REQUEST', 'An archived task cannot be started; unarchive it first')
    const repo = repoIn(project, requireString(p.repositoryId, 'repositoryId'))
    // W3a: with a workflow no session starts; the workflow's run takes the new worktree
    const workflowId = p.workflowId === undefined ? undefined : requireString(p.workflowId, 'workflowId')
    let llm: ReturnType<typeof checkLlm> | undefined
    if (workflowId !== undefined) checkTaskWorkflow(ctx, project, workflowId, p.llm)
    else {
      // What the session would refuse, refused before any git work leaves a worktree behind.
      llm = checkLlm(p.llm, ctx.sessions.agentRegistry)
      if (llm) ctx.sessions.agentRegistry.checkOn(projectId, llm.provider)
      ctx.sessions.assertRoomFor(projectId)
    }
    const branch = await freeTaskBranch(repo.path, slugifyTaskTitle(task.title))
    const { worktreeId, linkWarnings } = (await worktreeHandlers['worktree.create']({ projectId, repoId: repo.id, branch, createBranch: true }, ctx)) as {
      worktreeId: string
      linkWarnings?: string[]
    }
    // Started once the worktree exists, whether or not its session then starts
    recordTask(ctx, projectId, taskId, 'task.started', task.title, { context: { repoId: repo.id, branch } })
    if (workflowId !== undefined) {
      let runId: string | undefined
      let runError: string | undefined
      try {
        const outcome = await ctx.workflowTriggers!.fire({
          kind: 'task', projectId, workflowId, repoId: repo.id, worktreeId,
          task: { id: task.id, title: task.title, description: task.details ?? '', branch }
        })
        runId = outcome.started[0]
        if (runId === undefined) runError = outcome.refused[0]?.text ?? 'the workflow did not start'
      } catch (err) {
        runError = messageOf(err)
      }
      ctx.projects.apply(projectId, (d) => {
        if (!d.tasks?.some((t) => t.id === taskId)) return
        const at = Date.now()
        d.tasks = recordTaskStart(d.tasks, taskId, { at, repositoryId: repo.id, worktreeId, branch, workflowId }, at)
      })
      return { worktreeId, branch, ...(runId ? { runId } : {}), ...(runError ? { runError } : {}), ...(linkWarnings?.length ? { linkWarnings } : {}) }
    }
    let sessionId: string | undefined
    let failure: unknown
    try {
      ;({ sessionId } = ctx.sessions.start({
        projectId,
        worktreeId,
        title: task.title.slice(0, MAX_TITLE_LENGTH),
        initialMessage: taskPrompt(task),
        ...(llm !== undefined ? { llm } : {}),
        cols: START_COLS,
        rows: START_ROWS
      }))
    } catch (err) {
      failure = err
    }
    if (sessionId) recordSessionStarted(ctx, () => ctx.projects.require(projectId), sessionId)
    // The task may have changed (or gone) during the git work: record on what is there now.
    ctx.projects.apply(projectId, (d) => {
      if (!d.tasks?.some((t) => t.id === taskId)) return
      const at = Date.now()
      d.tasks = recordTaskStart(d.tasks, taskId, { at, repositoryId: repo.id, worktreeId, branch, ...(sessionId ? { sessionId } : {}) }, at)
    })
    if (failure !== undefined) {
      const e = failure as { code?: string; message?: string; details?: Parameters<typeof codedError>[2] }
      throw codedError(isPassthroughCode(e.code) ? e.code : 'TOOL_ERROR', `Created the worktree on ${branch}, but its session did not start: ${e.message ?? String(failure)}`, e.details)
    }
    return { worktreeId, sessionId: sessionId!, branch, ...(linkWarnings?.length ? { linkWarnings } : {}) }
  }
}
