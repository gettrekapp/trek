// Type-level checks for the window backend, run by `npm run typecheck`. Never executed or imported.
import type { CreateWorktreeRequest, SessionTarget, TicketSearchProvidersAnswer, TicketStatusesAnswer, WindowBackend } from './backend'
import type { BackendFeatures } from './backendFeatures'
import type { ServerLabels } from '../../shared/serverLabels'
import type { AgentModel } from '../../shared/plugins/agents'
import type { AgentUsageEntry } from '../../shared/protocolV2'
import type { RunStatus, TicketSearchProvider, WorkflowProblem, WorkflowRun, WorkflowRunSummary } from '../../shared/model/workflows'
import type { DecideAvailability } from '../../shared/workflows/validate'
import type { TicketStatusChoice } from '../../shared/plugins/tickets'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
function assertType<T extends true>(): T | void {}
type Returns<F extends (...args: never[]) => unknown, R> = Equal<ReturnType<F>, R>

export function checks(backend: WindowBackend): void {
  assertType<Equal<WindowBackend['kind'], 'idle' | 'v2'>>()
  assertType<Equal<WindowBackend['features'], BackendFeatures>>()
  // A session goes to a row or an instance by its id (a v2 id or a legacy instance id); never by path.
  const byInstance: SessionTarget = { worktreeId: '__primary__:r1' }
  const byRow: SessionTarget = { worktreeId: 'w1' }
  // Not found is null, for both kinds of start.
  assertType<Returns<typeof backend.sessions.start, Promise<string | null>>>()
  assertType<Returns<typeof backend.sessions.startGlobal, Promise<string | null>>>()
  void backend.sessions.start(byInstance)
  void backend.sessions.start(byRow)
  // @ts-expect-error a path is not a session target any more (two servers' rows can share one)
  void backend.sessions.start({ path: '/r/one-feat' })
  // Every mutator returns a promise, so a v2 backend can reject with the server's error.
  const { sessions, worktrees, branch } = backend
  assertType<Returns<typeof sessions.close, Promise<void>>>()
  assertType<Returns<typeof sessions.rename, Promise<void>>>()
  assertType<Returns<typeof sessions.sendPrompt, Promise<void>>>()
  assertType<Returns<typeof sessions.enqueue, Promise<void>>>()
  assertType<Returns<typeof sessions.setQueue, Promise<void>>>()
  assertType<Returns<typeof sessions.dequeue, Promise<void>>>()
  // A rename may carry the title it started from, for a compare-and-set.
  assertType<Equal<Parameters<typeof sessions.rename>[2], string | undefined>>()
  assertType<Returns<typeof sessions.markComplete, Promise<void>>>()
  assertType<Returns<typeof sessions.seen, Promise<void>>>()
  assertType<Returns<typeof worktrees.setOrder, Promise<void>>>()
  assertType<Returns<typeof worktrees.writeOrder, Promise<void>>>()
  assertType<Returns<typeof branch.setTag, Promise<void>>>()
  assertType<Returns<typeof branch.setCustomTag, Promise<void>>>()
  assertType<Returns<typeof branch.setNote, Promise<void>>>()
  assertType<Returns<typeof branch.setTicket, Promise<void>>>()
  assertType<Returns<typeof branch.setPullRequest, Promise<void>>>()
  // A component's own failures go through its backend: a dialog, or an inline line (null: show none).
  assertType<Returns<typeof backend.errors.report, void>>()
  assertType<Returns<typeof backend.errors.promptFailed, void>>()
  assertType<Returns<typeof backend.errors.inline, string | null>>()
  // A note edit may carry the text it started from, for a compare-and-set.
  assertType<Equal<Parameters<typeof branch.setNote>[3], string | null | undefined>>()
  void branch.setNote('r1', 'feat', 'new', 'old')
  void branch.setNote('r1', 'feat', 'new', null)
  void branch.setNote('r1', 'feat', 'new')
  const fromPr: CreateWorktreeRequest = { repoId: 'r1', branch: 'feat', createBranch: false, fromPr: 7 }
  // A server window also learns the new worktree's v2 id, and the worker it went to (worker servers).
  assertType<Returns<typeof worktrees.create, Promise<{ path: string; worktreeId?: string; server?: string }>>>()
  void worktrees.create(fromPr)
  void worktrees.create({ repoId: 'r1', branch: 'feat', createBranch: true, server: 'auto' })
  assertType<Returns<typeof backend.workers.setAccepting, Promise<void>>>()
  assertType<Returns<typeof backend.workers.detach, Promise<void>>>()
  assertType<Returns<typeof backend.servers.setTags, Promise<ServerLabels>>>()
  assertType<Returns<typeof backend.git.diff, Promise<Record<string, string>>>>()
  // An agent's models come back as the server lists them (plugins A2).
  assertType<Returns<typeof backend.agents.models, Promise<AgentModel[]>>>()
  assertType<Returns<typeof backend.agents.usage, Promise<AgentUsageEntry[]>>>()
  // Workflows: every call returns a promise; a run names the window's row by its worktree id (null: none); a save may name the version it replaces.
  const { workflows } = backend
  assertType<Returns<typeof workflows.save, Promise<{ id: string; version: number; problems: WorkflowProblem[] }>>>()
  assertType<Equal<NonNullable<Parameters<typeof workflows.save>[1]>['expectedVersion'], number | undefined>>()
  assertType<Returns<typeof workflows.remove, Promise<void>>>()
  assertType<Returns<typeof workflows.run, Promise<{ runId: string; status: RunStatus }>>>()
  assertType<Equal<Parameters<typeof workflows.run>[1]['worktreeId'], string | null | undefined>>()
  assertType<Returns<typeof workflows.runs.list, Promise<WorkflowRunSummary[]>>>()
  assertType<Returns<typeof workflows.runs.get, Promise<WorkflowRun>>>()
  assertType<Returns<typeof workflows.runs.cancel, Promise<void>>>()
  assertType<Returns<typeof workflows.runs.answer, Promise<void>>>()
  assertType<Equal<Parameters<typeof workflows.runs.answer>, [runId: string, nodeId: string, step: number, key: string]>>()
  // Run handling: each resolves the run as it is now (the window holds its controls until its copy catches up); a port only for Mark complete
  assertType<Returns<typeof workflows.runs.pause, Promise<WorkflowRun>>>()
  assertType<Returns<typeof workflows.runs.resume, Promise<WorkflowRun>>>()
  assertType<Returns<typeof workflows.runs.completeStep, Promise<WorkflowRun>>>()
  assertType<Equal<Parameters<typeof workflows.runs.completeStep>, [runId: string, step: number, port?: string]>>()
  assertType<Returns<typeof workflows.runs.failStep, Promise<WorkflowRun>>>()
  assertType<Returns<typeof workflows.runs.retryStep, Promise<WorkflowRun>>>()
  assertType<Returns<typeof workflows.runs.runFrom, Promise<WorkflowRun>>>()
  assertType<Returns<typeof workflows.decideStatus, Promise<DecideAvailability>>>()
  // W3a: a run may carry a test event; a scheduled workflow's missed runs are answered; a task may start with a workflow (no session).
  assertType<Equal<NonNullable<Parameters<typeof workflows.run>[1]['trigger']>, Record<string, unknown>>>()
  assertType<Returns<typeof workflows.resolveMissed, Promise<void>>>()
  assertType<Equal<Parameters<typeof workflows.resolveMissed>, [workflowId: string, action: 'runOnce' | 'skip']>>()
  assertType<Equal<Parameters<typeof backend.tasks.start>, [taskId: string, repositoryId: string, workflowId?: string]>>()
  assertType<Equal<Awaited<ReturnType<typeof backend.tasks.start>>['sessionId'], string | undefined>>()
  assertType<Equal<Awaited<ReturnType<typeof backend.tasks.start>>['runId'], string | undefined>>()
  // W3b: the statuses a Set ticket status step may pick, or why there are none.
  assertType<Returns<typeof workflows.ticketStatuses, Promise<TicketStatusesAnswer>>>()
  assertType<Equal<TicketStatusesAnswer, { provider: string; statuses: TicketStatusChoice[] } | { unsupported: string }>>()
  // W7c: the ticket providers an any-ticket trigger may pick, or why there are none.
  assertType<Returns<typeof workflows.ticketSearchProviders, Promise<TicketSearchProvidersAnswer>>>()
  assertType<Equal<TicketSearchProvidersAnswer, { providers: TicketSearchProvider[] } | { unsupported: string }>>()
}
