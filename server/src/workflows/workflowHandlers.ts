// Workflows' v2 methods (PROTOCOL.md, "Workflows"). Workflows live on the project (the project topic
// carries them and the active runs' summaries); a run's steps are read with workflowRun.get.
import { MAX_HISTORY_FIELD, MAX_HISTORY_REASON } from '../../../src/shared/model/history.ts'
import type { RunCaller, RunSubject, RunTriggerFields, Workflow } from '../../../src/shared/model/workflows.ts'
import { isTriggerKind, ticketScopeOf } from '../../../src/shared/workflows/registry.ts'
import { checkTestTrigger, workflowRefsOf } from '../../../src/shared/workflows/validate.ts'
import { deepEqual } from '../../../src/shared/sync/jsonDiff.ts'
import { codedError } from '../errors.ts'
import { recordSubject } from '../history/record.ts'
import { findSession } from '../sessions/locate.ts'
import { requireString } from '../validate.ts'
import type { V2Context } from '../v2.ts'
import { decideAvailability } from './decideStatus.ts'
import { ticketSearchProviders, ticketStatuses } from './ticketWrites.ts'
import { branchTicket } from './ticketWatch.ts'
import { queuePosition, summaryOf, type WorkflowEngine } from './engine.ts'
import { checkWorkflowInput, deleteWorkflow, findWorkflow, saveWorkflow } from './model.ts'
import { isActive, type WorkflowRunStore } from './runStore.ts'

type Handler = (params: any, ctx: V2Context) => unknown

const MAX_LIST = 200
const DEFAULT_LIST = 50
/** The longest option key (DECIDE_KEY_RE): a longer `workflowRun.answer` key is refused before the engine echoes it */
const MAX_ANSWER_KEY = 30

function engine(ctx: V2Context): { engine: WorkflowEngine; runs: WorkflowRunStore } {
  if (!ctx.workflows || !ctx.workflowRuns) throw codedError('TOOL_ERROR', 'this server runs no workflows')
  return { engine: ctx.workflows, runs: ctx.workflowRuns }
}

/**
 * What a save changed: created, or edited (its graph, name, inputs or settings; moving nodes is layout,
 * not an edit), and/or enabled (stored on again) or disabled (by the caller); a save the server stores
 * disabled for its problems is only an edit (or a creation)
 */
function recordSave(ctx: V2Context, projectId: string, before: Workflow | undefined, saved: Workflow, askedEnabled: boolean): void {
  const subject = { type: 'workflow' as const, id: saved.id, name: saved.name }
  if (!before) {
    recordSubject(ctx, projectId, subject, 'workflow.created')
    return
  }
  const graph = (w: Workflow) => ({
    name: w.name, description: w.description ?? null, inputs: w.inputs, edges: w.edges, settings: w.settings,
    nodes: w.nodes.map(({ position: _, ...rest }) => rest)
  })
  if (!deepEqual(graph(before), graph(saved))) recordSubject(ctx, projectId, subject, 'workflow.edited')
  // Enabled: the stored state turned on. Disabled: the caller turned it off. The server's own disable
  // (a save with problems) records nothing.
  if (!before.enabled && saved.enabled) recordSubject(ctx, projectId, subject, 'workflow.enabled')
  else if (before.enabled && !askedEnabled) recordSubject(ctx, projectId, subject, 'workflow.disabled')
}

/** `expectedVersion`: absent, or a positive integer */
function expectedVersion(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw codedError('BAD_REQUEST', 'expectedVersion must be a positive integer')
  return value
}

const now = (ctx: V2Context): number => ctx.workflows?.now() ?? Date.now()

/**
 * The run a session belongs to (a session a Start agent step opened); undefined for any other, or one that is gone.
 * 2c-1: a session a run started on a worker is in its run's workerSessions, not home's project
 */
function sessionRun(ctx: V2Context, projectId: string, terminalId: string | undefined): string | undefined {
  if (!terminalId) return undefined
  try {
    const { context } = findSession(ctx.projects.require(projectId), terminalId).session
    return context?.kind === 'workflow' ? context.runId : undefined
  } catch {
    // not one of home's own sessions: a worker session's run, below
  }
  return ctx.workflows?.workerSessionContext(projectId, terminalId)?.runId
}

/**
 * W4a: an MCP call's session and reason (its attribution), kept on the run it starts, cancels or answers;
 * undefined for a client. Bounded as history's fields are (MAX_HISTORY_FIELD, MAX_HISTORY_REASON). `runId`
 * is the calling session's own run, read here from the session's context (never from the call's arguments),
 * so run_workflow's loop guard can follow a chain of runs after its sessions close.
 */
export function mcpCaller(ctx: V2Context, projectId: string): RunCaller | undefined {
  const a = ctx.attribution
  if (a?.actor.kind !== 'mcp') return undefined
  const runId = sessionRun(ctx, projectId, a.actor.terminalId)
  return {
    ...(a.actor.terminalId !== undefined ? { terminalId: a.actor.terminalId.slice(0, MAX_HISTORY_FIELD) } : {}),
    ...(a.actor.sessionTitle !== undefined ? { sessionTitle: a.actor.sessionTitle.slice(0, MAX_HISTORY_FIELD) } : {}),
    ...(a.reason ? { reason: a.reason.slice(0, MAX_HISTORY_REASON) } : {}),
    ...(runId ? { runId: runId.slice(0, MAX_HISTORY_FIELD) } : {})
  }
}

/** Run handling: a step index parameter */
function stepParam(step: unknown): number {
  if (!Number.isInteger(step) || (step as number) < 0) throw codedError('BAD_REQUEST', 'step must be a whole number from 0')
  return step as number
}

/** Run handling: the engine, the run named, and who acts (the client kind, or `mcp` with its caller) */
function handling(p: any, ctx: V2Context): { e: WorkflowEngine; projectId: string; runId: string; by: string; agent: RunCaller | undefined } {
  const { engine: e } = engine(ctx)
  const projectId = requireString(p.projectId, 'projectId')
  const runId = requireString(p.runId, 'runId')
  ctx.projects.require(projectId)
  const agent = mcpCaller(ctx, projectId)
  return { e, projectId, runId, by: agent ? 'mcp' : (ctx.clientKind ?? 'desktop'), agent }
}

export const workflowHandlers: Record<string, Handler> = {
  'workflow.save': (p, ctx) => {
    const projectId = requireString(p.projectId, 'projectId')
    const input = checkWorkflowInput(p.workflow)
    const expected = expectedVersion(p.expectedVersion)
    // W7c: an any-ticket trigger's provider is checked against the plugin registry's (none: not checked)
    // (an unknown project is NOT_FOUND first)
    ctx.projects.require(projectId)
    const ticketProviders = ctx.plugins ? ticketSearchProviders(ctx, projectId) : undefined
    let before: Workflow | undefined
    let saved: Workflow | undefined
    const result = ctx.projects.apply(projectId, (d) => {
      const stored = input.id === undefined ? undefined : d.workflows?.find((w) => w.id === input.id)
      const { list, id, problems, changed } = saveWorkflow(
        d.workflows ?? [], input, now(ctx), ctx.projects.newId, input.id === undefined ? undefined : expected, workflowRefsOf({ ...d.settings, workflows: d.workflows ?? [] }, ticketProviders)
      )
      const version = list.find((w) => w.id === id)!.version
      if (!changed) return { id, version, problems }
      d.workflows = list
      // Copies: the draft is not ours once apply returns
      before = stored && structuredClone(stored)
      saved = structuredClone(list.find((w) => w.id === id))
      return { id, version, problems }
    })
    // Only once the save went through and changed something: a refused or identical one records nothing
    if (saved) recordSave(ctx, projectId, before, saved, input.enabled)
    // 2c-2a: a workflow turned off, or its trigger changed, drops its held events now (not at the worker's return)
    ctx.workflowTriggers?.pruneHeld(projectId)
    return result
  },

  'workflow.delete': (p, ctx) => {
    const projectId = requireString(p.projectId, 'projectId')
    const workflowId = requireString(p.workflowId, 'workflowId')
    ctx.projects.require(projectId)
    if (ctx.workflowRuns?.list(projectId, workflowId).some(isActive)) throw codedError('CONFLICT', 'the workflow has a run going; cancel it first')
    let name = workflowId
    ctx.projects.apply(projectId, (d) => {
      name = d.workflows?.find((w) => w.id === workflowId)?.name ?? workflowId
      const list = deleteWorkflow(d.workflows ?? [], workflowId)
      if (list.length > 0) d.workflows = list
      else delete d.workflows
    })
    ctx.workflowRuns?.removeWorkflow(projectId, workflowId)
    recordSubject(ctx, projectId, { type: 'workflow', id: workflowId, name }, 'workflow.deleted')
    // 2c-2a: a deleted workflow's held events are dropped now
    ctx.workflowTriggers?.pruneHeld(projectId)
    return null
  },

  'workflow.run': (p, ctx) => {
    const { engine: e } = engine(ctx)
    const projectId = requireString(p.projectId, 'projectId')
    const workflowId = requireString(p.workflowId, 'workflowId')
    ctx.projects.require(projectId)
    // 2c-1: the subject may be a worker's row: found in the engine's combined view
    const project = e.view(projectId)
    let subject: RunSubject | null = null
    if (p.worktreeId !== undefined && p.worktreeId !== null) {
      const worktreeId = requireString(p.worktreeId, 'worktreeId')
      // The client names only the worktree; its repository is found here
      const repo = project.repositories.find((r) => r.worktrees.some((w) => w.id === worktreeId && !w.missing))
      if (!repo) throw codedError('NOT_FOUND', `No worktree with id "${worktreeId}"`)
      subject = { repositoryId: repo.id, worktreeId }
    }
    // W3a: a hand run of an event trigger runs on a test event, checked against the trigger
    let trigger: RunTriggerFields | undefined
    /** W3c's ticket trigger: for the tickets the project's worktrees link (ticketScopeOf), not W7c's for any ticket */
    let linkedTicketTrigger = false
    if (p.trigger !== undefined && p.trigger !== null) {
      const node = findWorkflow(project.workflows ?? [], workflowId).nodes.find((n) => isTriggerKind(n.kind))
      if (node) {
        linkedTicketTrigger = node.kind === 'trigger.ticket' && ticketScopeOf(node.config) === 'linked'
        const checked = checkTestTrigger(node, p.trigger)
        if (!checked.ok) throw codedError('BAD_REQUEST', checked.problem)
        trigger = checked.trigger
      }
    }
    // W3c: a ticket trigger's test event runs on a worktree that links a ticket, as a real change does
    // (no worktree, or one with no branch checked out: the engine's own refusal says so). W7c: not one for any ticket,
    // which needs no worktree, and whose subject worktree needn't link one
    const on = subject
    if (trigger?.kind === 'ticket' && linkedTicketTrigger && on) {
      const repo = project.repositories.find((r) => r.id === on.repositoryId)
      const branch = repo?.worktrees.find((w) => w.id === on.worktreeId)?.branch
      if (repo && branch && branchTicket(repo, branch) === undefined) throw codedError('BAD_REQUEST', 'this worktree has no linked ticket')
    }
    if (p.stepApproval !== undefined && typeof p.stepApproval !== 'boolean') throw codedError('BAD_REQUEST', 'stepApproval must be true or false')
    const by = ctx.attribution?.actor.kind ?? 'user'
    const startedBy = mcpCaller(ctx, projectId)
    const run = e.start(projectId, workflowId, { subject, inputs: p.inputs, by, ...(trigger ? { trigger } : {}), ...(startedBy ? { startedBy } : {}), ...(typeof p.stepApproval === 'boolean' ? { stepApproval: p.stepApproval } : {}) })
    return { runId: run.id, status: run.status }
  },

  // W3a: the missed-runs prompt's answer for a schedule-triggered workflow
  'workflow.resolveMissed': async (p, ctx) => {
    const projectId = requireString(p.projectId, 'projectId')
    const workflowId = requireString(p.workflowId, 'workflowId')
    if (p.action !== 'runOnce' && p.action !== 'skip') throw codedError('BAD_REQUEST', 'action must be runOnce or skip')
    if (!ctx.workflowSchedule) throw codedError('TOOL_ERROR', 'this server runs no workflows')
    ctx.projects.require(projectId)
    await ctx.workflowSchedule.resolveMissed(projectId, workflowId, p.action)
    return null
  },

  'workflowRun.list': (p, ctx) => {
    const { runs, engine: e } = engine(ctx)
    const projectId = requireString(p.projectId, 'projectId')
    ctx.projects.require(projectId)
    const workflowId = p.workflowId === undefined ? undefined : requireString(p.workflowId, 'workflowId')
    const limit = p.limit === undefined ? DEFAULT_LIST : p.limit
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST) throw codedError('BAD_REQUEST', `limit must be a whole number from 1 to ${MAX_LIST}`)
    return { runs: runs.list(projectId, workflowId).slice(0, limit).map((r) => summaryOf(r, e.blockedOf(r))) }
  },

  'workflowRun.get': (p, ctx) => {
    const { runs, engine: e } = engine(ctx)
    const projectId = requireString(p.projectId, 'projectId')
    const runId = requireString(p.runId, 'runId')
    ctx.projects.require(projectId)
    const run = runs.get(projectId, runId)
    if (!run) throw codedError('NOT_FOUND', `No workflow run with id "${runId}"`)
    // W6b / stack slots: a run waiting in a queue says its place in line; a stack slot wait also the project's usage as
    // the queue last saw it (never stored: runs.get returns a copy)
    const wait = run.wait
    if (run.status === 'waiting' && (wait?.kind === 'primary' || wait?.kind === 'stackSlot')) {
      const position = queuePosition(run, runs.active())
      if (position !== undefined) wait.position = position
      if (wait.kind === 'primary') {
        const blocked = e.blockedOf(run)
        if (blocked) wait.blocked = blocked
      }
      if (wait.kind === 'stackSlot') {
        const usage = e.stackUsage(projectId, wait.server)
        if (usage) Object.assign(wait, { running: usage.running, max: usage.max })
      }
    }
    return { run }
  },

  'workflowRun.cancel': (p, ctx) => {
    const { engine: e } = engine(ctx)
    const projectId = requireString(p.projectId, 'projectId')
    ctx.projects.require(projectId)
    e.cancel(projectId, requireString(p.runId, 'runId'), mcpCaller(ctx, projectId))
    return null
  },

  /**
   * Answers a Request decision (W2b): `step` names the waiting step (a loop's later visit is another
   * step); the first answer wins; the answer records the client kind (a desktop window sends none), or
   * `mcp` and the calling session and reason for an MCP call (W4a)
   */
  'workflowRun.answer': (p, ctx) => {
    const { engine: e } = engine(ctx)
    const projectId = requireString(p.projectId, 'projectId')
    const runId = requireString(p.runId, 'runId')
    const nodeId = requireString(p.nodeId, 'nodeId')
    if (!Number.isInteger(p.step) || p.step < 0) throw codedError('BAD_REQUEST', 'step must be a whole number from 0')
    const key = requireString(p.key, 'key')
    // A key is at most 30 characters (DECIDE_KEY_RE); the engine echoes an unknown one in its error
    if (key.length > MAX_ANSWER_KEY) throw codedError('BAD_REQUEST', `key is longer than ${MAX_ANSWER_KEY} characters`)
    ctx.projects.require(projectId)
    const caller = mcpCaller(ctx, projectId)
    e.answer(projectId, runId, nodeId, p.step, key, caller ? 'mcp' : (ctx.clientKind ?? 'desktop'), caller ? { kind: 'mcp', ...caller } : undefined)
    return null
  },

  // Run handling (PROTOCOL.md "Handling a run"): each returns the run as it is now; `by` is the client kind (a desktop
  // window sends none), or `mcp` with the calling session and reason
  'workflowRun.pause': (p, ctx) => {
    const { e, projectId, runId, by, agent } = handling(p, ctx)
    return { run: e.pause(projectId, runId, by, agent) }
  },
  'workflowRun.resume': (p, ctx) => {
    const { e, projectId, runId, by, agent } = handling(p, ctx)
    return { run: e.resumeRun(projectId, runId, by, agent) }
  },
  'workflowRun.completeStep': (p, ctx) => {
    const { e, projectId, runId, by, agent } = handling(p, ctx)
    const step = stepParam(p.step)
    let port: string | undefined
    if (p.port !== undefined && p.port !== null) {
      port = requireString(p.port, 'port')
      // A way out is a port name or an option key (at most 30 characters); the engine echoes an unknown one in its error
      if (port.length > MAX_ANSWER_KEY) throw codedError('BAD_REQUEST', `port is longer than ${MAX_ANSWER_KEY} characters`)
    }
    return { run: e.completeStep(projectId, runId, step, port, by, agent) }
  },
  'workflowRun.failStep': (p, ctx) => {
    const { e, projectId, runId, by, agent } = handling(p, ctx)
    return { run: e.markStepFailed(projectId, runId, stepParam(p.step), by, agent) }
  },
  'workflowRun.retryStep': (p, ctx) => {
    const { e, projectId, runId, by, agent } = handling(p, ctx)
    return { run: e.retryStep(projectId, runId, stepParam(p.step), by, agent) }
  },
  'workflowRun.runFrom': (p, ctx) => {
    const { e, projectId, runId, by, agent } = handling(p, ctx)
    return { run: e.runFrom(projectId, runId, stepParam(p.step), by, agent) }
  },

  /** What the project's Decide steps can use now (W2a): the client's Decide palette and problems */
  'workflow.decideStatus': (p, ctx) => decideAvailability(ctx, requireString(p.projectId, 'projectId')),

  /** The status names a Set ticket status step can pick (W3b): the inspector's list, or why there is none; read only */
  'workflow.ticketStatuses': (p, ctx) => ticketStatuses(ctx, requireString(p.projectId, 'projectId')),

  /** W7c: the ticket providers on in the project and whether each can search (the any-ticket trigger's provider choice) */
  'workflow.ticketSearchProviders': (p, ctx) => {
    const projectId = requireString(p.projectId, 'projectId')
    ctx.projects.require(projectId)
    return { providers: ticketSearchProviders(ctx, projectId) }
  }
}
