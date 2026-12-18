// The workflow node handlers (PROTOCOL.md, "Workflows"): what each step does, through a
// WorkflowEnv so the engine's tests drive them with fakes. A handler fails by throwing; an error
// with `outputs` keeps them on the step (a command's exit code and output).
import type { Project } from '../../../src/shared/model/types'
import type { HistoryValue } from '../../../src/shared/model/history.ts'
import type { DecisionRecord, NodeKind, PrimaryBlock, QuickButtonWhere, RunPrimary, RunStack, RunSubject, StepRecord, StepServer, TicketStatuses, WaitCondition, WorkflowNode, WorkflowRun } from '../../../src/shared/model/workflows.ts'
import { DECIDE_DEFAULT_THRESHOLD, MAX_PR_COMMENT, MAX_TICKET_ASSIGNEE, PR_COMMENT_HISTORY_CHARS } from '../../../src/shared/model/workflows.ts'
import type { TicketAssigneeTarget } from '../../../src/shared/plugins/server.ts'
import { evalExpr } from '../../../src/shared/workflows/expr.ts'
import { renderShellCommand, renderTemplate } from '../../../src/shared/workflows/template.ts'
import { subjectWorktree } from './values.ts'
import { mainCheckoutOf } from '../../../src/shared/workerRows.ts'
import { resolveDecideProvider, type DecideAvailability } from '../../../src/shared/workflows/validate.ts'
import { createWorktreeSource, decideKeys, idList, isObject, requestOptions, startAgentsRows, workFindingsSeverities } from '../../../src/shared/workflows/registry.ts'
import { FINDING_STEPS, findingValues, findingsNote, findingsToWork } from '../../../src/shared/workflows/findings.ts'
import { globalTabText, quickButtonOf, quickButtonText } from '../../../src/shared/workflows/quickButton.ts'
import { agentSessionsOf } from '../../../src/shared/workflows/runs.ts'
import { JEV_NEEDS_KEY, afterJevFailed, agentPrompt, agentRetryPrompt, decideStateOf, fromJev, jevQuestion, parseAgentReply, type DecideAnswer } from '../../../src/shared/workflows/decide.ts'
import { DEFAULT_AGENT_ID } from '../../../src/shared/plugins/agents.ts'
import type { DecisionReply, DecisionRequest } from '../../../src/shared/plugins/decisions.ts'
import { spokenText } from '../../../src/shared/plugins/speech.ts'
import { childInputs } from '../../../src/shared/workflows/subruns.ts'
import { withTimeout } from './ticketWrites.ts'
import { findingsReaders, type PrRemote, type TicketRead } from '../../../src/shared/workflows/reads.ts'
import { stackSlotFree, stackState, stackUrls, type StackUsage } from '../../../src/shared/stacks.ts'
import type { StackStatus } from '../../../src/shared/types'

/** 2c-1: a session a step started; `server` when it runs on a worker */
export interface StartedSession {
  sessionId: string
  server?: StepServer
}

/** The failure of a step that needs a read on a server whose env has none */
export const CANT_READ = "this server can't read tickets or pull requests"

export interface WorkflowEnv {
  now(): number
  call(projectId: string, method: string, params: Record<string, unknown>, reason: string): Promise<unknown>
  /** W8: where a branch of the repository exists (Create worktree uses one that does); throws when git can't tell */
  branchState(projectId: string, repositoryId: string, branch: string): Promise<'local' | 'remote' | 'none'>
  /**
   * Starts the session (its agent running); `reason` is the run's, for the project history. W6a: `sessionTypeId` starts it as
   * that session type; an absent title or prompt is the type's name or first message (no type: the place's default title, no message).
   * 2c-1: on a worker's worktree, a forwarded session.start, answered with the session's id and its worker. Test fakes may return the
   * id alone; startPrepared normalizes
   */
  startSession(p: { projectId: string; worktreeId: string | null; title?: string; prompt?: string; llm?: unknown; sessionTypeId?: string; context: { kind: 'workflow'; workflowId: string; runId: string; nodeId: string }; reason: string }): string | StartedSession | Promise<string | StartedSession>
  /** 2c-1: whether a worker is linked and connected (absent: no workers, every server is home) */
  workerState?(projectId: string, workerId: string): 'online' | 'offline' | 'gone'
  /** W6a: a ticket's browser link through the project's trackers, or null (a quick button's [ticket_url]); absent: none */
  ticketUrl?(projectId: string, ticketId: string): string | null
  /**
   * W6a: the label of the agent a session runs (a quick button's [agent]): `provider`, a session's own; else the one a new session
   * there (`global`: a Global tab) would get with the step's `llm`. '' when it can't tell; absent: [agent] is empty
   */
  agentLabel?(projectId: string, p: { provider: string } | { global: boolean; llm?: unknown }): string
  /**
   * The session's status and whether an agent runs it now (it has a pty; not after it was stopped, nor
   * since a server restart until it is resumed); `undefined` when it is gone. `decision`: the session's agent asked the
   * user something (request_decision) that is still open (W8)
   */
  sessionStatus(projectId: string, sessionId: string): { status: string; running: boolean; decision?: boolean } | undefined
  /** The ticket id to store for what the user typed (an id or a link); throws when no ticket provider reads it */
  parseTicket(projectId: string, text: string): string
  /** The canonical pull request link to store for a link or number in this repository; throws when no provider reads it */
  pullRequestUrl(projectId: string, repoId: string, text: string): string
  /**
   * Runs `sh -c command` in cwd with `env` added to the environment (a command's values travel there,
   * never in its text). The step owns the command's process group: what it leaves running in the
   * background is killed when `sh` exits (POSIX; on Windows only on timeout or stop), at the timeout, or when `signal` aborts (`stopped` then).
   * `stdin`: written to the command, then closed (absent: no stdin).
   */
  shell(command: string, cwd: string, timeoutMs: number, env: Record<string, string>, signal?: AbortSignal, stdin?: string): Promise<ShellOutcome>
  /**
   * 2c-2a: Run command on a worker's worktree: `worktree.exec` through the hub, with a fresh call id, answered as `shell`
   * is. An abort of `signal` sends `worktree.execCancel` (the answer then says `stopped`). Rejects with the hub's or the
   * worker's refusal; NOT_CONNECTED "<workerName> went offline while the command ran" when the worker drops mid-call.
   * Absent: this server has no workers (the step fails)
   */
  workerShell?(p: { projectId: string; worktreeId: string; workerName: string; command: string; timeoutMs: number; env: Record<string, string>; signal?: AbortSignal; stdin?: string }): Promise<ShellOutcome>
  /** Decide steps' providers (W2a) */
  decide: {
    /** What the project's Decide steps can use now */
    status(projectId: string): DecideAvailability
    /** Asks the project's decision provider (Jev); throws when it has none with a key, or the call fails */
    jev(projectId: string, req: DecisionRequest, signal?: AbortSignal): Promise<DecisionReply>
    /**
     * Asks the agent once (its `decide` hook) with `prompt` on stdin, in `cwd` (null: a temp folder),
     * for at most 2 minutes; the reply text. Throws when it can't decide, is off, fails, times out or is stopped
     */
    agent(projectId: string, agentId: string, prompt: string, cwd: string | null, signal?: AbortSignal): Promise<string>
  }
  /** W6a: says text aloud through the project's speaker (a Speak step); undefined when no plugin on in the project speaks */
  speak?(projectId: string, text: string, source: string, signal?: AbortSignal): Promise<{ played: boolean; windows: number; reason?: string }> | undefined
  /**
   * W6b: whether the repository's main checkout is free for a Promote step: on its default branch, with no uncommitted
   * changes, and nothing changing or blocking it. Never rejects (false when it can't tell). Absent: Promote fails.
   * 2c-2b: `server`, a worker id: that worker's main checkout (worktree.primaryFree through the hub)
   */
  primaryFree?(projectId: string, repositoryId: string, server?: string): Promise<boolean>
  /**
   * Why the main checkout isn't free (primaryFree's look, with its reason), or null when it is. Never rejects (`busy`
   * when it can't tell). The engine's queue looks with it when present (and with primaryFree otherwise), so a waiting
   * run can say what blocks it. 2c-2b: `server`, as primaryFree (a worker too old to say why: `busy`)
   */
  primaryBlock?(projectId: string, repositoryId: string, server?: string): Promise<PrimaryBlock | null>
  /**
   * W6b: promotes the worktree's branch into its repository's main checkout, unattended: as `worktree.promote`, with the
   * teardown items ticked by default, refusing a main checkout off its default branch and hidden changes; recorded as Trek
   * with `reason`. Rejects with the refusal's or failure's message (an aborted `signal` before it starts)
   */
  promote?(projectId: string, worktreeId: string, reason: string, signal?: AbortSignal): Promise<PrimaryPromoted>
  /**
   * W6b: moves the main checkout's branch back into a new worktree (`worktree.demote`), recorded as Trek with `reason`.
   * Rejects with details.reason `primaryMoved` when the main checkout isn't on `branch`. `run`: only the run's own
   * sessions in the main checkout follow the branch (those in `moved`, and those it started); the others stay there.
   * 2c-2b: `run.started`, the run's sessions on a worker (run.workerSessions: they carry no context there);
   * `server`, the worker whose main checkout holds the branch
   */
  demote?(projectId: string, repositoryId: string, branch: string, reason: string, signal?: AbortSignal, run?: { runId: string; moved: readonly string[]; started?: readonly string[] }, server?: StepServer): Promise<PrimaryDemoted>
  /** Ticket writes (W3b), through the ticket provider on in the project that owns the id; a failure rejects with the step error's text */
  tickets: {
    /** The status names a Set ticket status step can pick (`workflow.ticketStatuses`); never rejects for the provider */
    statuses(projectId: string, signal?: AbortSignal): Promise<TicketStatuses>
    /** Sets the ticket's status by name, in the ticket's own team; the status before and after */
    setStatus(projectId: string, ticketId: string, status: string, signal?: AbortSignal): Promise<{ previous: string; status: string; changed: boolean }>
    /** Sets the ticket's assignee (me, nobody or a person by name or email); the names before and after, '' for nobody */
    setAssignee?(projectId: string, ticketId: string, to: TicketAssigneeTarget, signal?: AbortSignal): Promise<{ previous: string; assignee: string; changed: boolean }>
  }
  /** Pull request writes (W3b), through the PR provider on in the project that owns the link */
  prs: {
    /** Posts the comment as the provider's signed-in user; the comment's URL when the provider gives one */
    comment(projectId: string, url: string, body: string, signal?: AbortSignal): Promise<{ url?: string }>
  }
  /**
   * W5: a step's ticket and PR reads (the engine calls them before a step whose expressions need them); absent:
   * this env can't read (a step that needs one fails). Each rejects with the step error's text; a cancel with its reason.
   */
  reads?: {
    ticket(projectId: string, ticketId: string, signal?: AbortSignal): Promise<TicketRead>
    pr(projectId: string, url: string, signal?: AbortSignal): Promise<PrRemote>
  }
  /** Records a worktree history line as Trek with the run's reason (W3b: what a write step changed); never throws */
  recordWorktree(projectId: string, entry: WorktreeEntry, reason: string): void
  /**
   * Stack slots: waits `ms` (Start stack's looks at its stack while it waits for it to run); rejects with the signal's
   * reason when `signal` aborts. Absent: a real timer (realSleep)
   */
  sleep?(ms: number, signal?: AbortSignal): Promise<void>
}

/** What a command run by a step answers (`shell`, `workerShell`) */
export type ShellOutcome = { exitCode: number; stdout: string; stderr: string; timedOut: boolean; stopped?: boolean }

/** A worktree history line a step records (W3b) */
export interface WorktreeEntry {
  repoId: string
  branch: string
  kind: 'ticket.status' | 'ticket.assignee' | 'pr.comment'
  from?: HistoryValue
  to?: HistoryValue
}

/** W6b: what a Promote step's promote did */
export interface PrimaryPromoted {
  /** The main checkout's worktree id: the run's subject from now on */
  mainWorktreeId: string
  branch: string
  /** The sessions that moved (ids unchanged) */
  moved: string[]
  notes: string[]
  /** Ignored files and folders deleted with the worktree */
  ignoredCount: number
}

/** W6b: what a Return (or the automatic return) did */
export interface PrimaryDemoted {
  /** The new worktree's id */
  worktreeId: string
  path: string
  moved: string[]
  notes: string[]
}

/** W7b: Work through findings' place (StepRecord.progress) */
export type StepProgress = NonNullable<StepRecord['progress']>

export type NodeResult =
  | {
      port: string
      outputs?: Record<string, unknown>
      inputs?: Record<string, unknown>
      sessionId?: string
      subject?: RunSubject
      decision?: DecisionRecord
      /** W6b: the main checkout the run holds from now on (Promote), or null: it holds none any more (Return) */
      primary?: RunPrimary | null
      /**
       * W6b, Return: the main checkout already left the held branch, so there was nothing to return. The engine drops the
       * hold, the run follows its branch to the worktree that has it now (or has none), and the step's outputs say so
       */
      holdGone?: true
      progress?: StepProgress
      /** 2c-1: the worker this step's session (or new worktree) is on */
      server?: StepServer
      /** 2c-1: sessions this step started on workers; the engine adds them to run.workerSessions */
      workerSessions?: { sessionId: string; workerId: string; name: string }[]
    }
  | {
      wait: WaitCondition
      outputs?: Record<string, unknown>
      inputs?: Record<string, unknown>
      sessionId?: string
      progress?: StepProgress
      /** 2c-1: the worker this step's session (or new worktree) is on */
      server?: StepServer
      /** 2c-1: sessions this step started on workers; the engine adds them to run.workerSessions */
      workerSessions?: { sessionId: string; workerId: string; name: string }[]
    }
  /**
   * W7b: the step runs again, in its own record (Work through findings' next finding): the engine's next loop calls its
   * handler's `run` on the same record, which keeps `progress`, `outputs`, `inputs` and `sessionId`
   */
  | { again: true; progress: StepProgress; outputs?: Record<string, unknown>; inputs?: Record<string, unknown>; sessionId?: string }

export type WaitEvent =
  | { kind: 'session'; status: 'done' | 'complete' | 'exited' }
  /** W7a: every session of a `sessions` wait has settled */
  | { kind: 'sessions' }
  | { kind: 'time' }
  | { kind: 'timeout' }
  /**
   * Request decision (W2b): someone picked `key`; `by` the client kind (`desktop`, `web`, `phone`), or `mcp`
   * for an agent (W4a), whose session and reason `answeredBy` keeps on the step
   */
  | { kind: 'decision'; key: string; by: string; answeredBy?: StepRecord['answeredBy'] }
  /** Run workflow: the run it started ended (`status`, its `error`), or (`gone`) it is no longer in the store */
  | { kind: 'run'; status: 'succeeded' | 'failed' | 'cancelled' | 'gone'; error?: string }
  /** 2c-2b: the worker the waiting step acts on was detached (a queue wait: Promote, Start stack) */
  | { kind: 'workerGone'; name: string }

/**
 * W6b: a Promote step woken from its primary wait, or (stack slots) a Start stack from its stackSlot wait: its place in
 * line and its deadline, kept as they were
 */
export interface PrimaryTurn {
  queuedAt: number
  timeoutAt: number
}

/** W6b: the engine's queue for each repository's main checkout */
export interface PrimaryQueue {
  /**
   * Takes this run's turn at the repository's main checkout. True when no other run is taking it now and no run
   * waiting for it is ahead (an older `queuedAt`, then a lower run id); `queuedAt` is this run's place (now, on a
   * first try). A turn lasts until the step ends (the engine releases it then), so the run must promote, or wait,
   * within this step. 2c-2b: `server`, the worker whose main checkout it is (absent: home's); each server has its own line
   */
  claim(repositoryId: string, queuedAt: number, server?: string): boolean
  /**
   * The promote begins now: called after the step's last abort check and right before env.promote. The step records
   * `promotingAt` (stored), so a restart from here interrupts it, and a cancel from here keeps the turn until it returns.
   * `provisional`: the hold the promote will give, stored now as the run's `primary`, so a server that stops during the
   * promote gives the branch back on recovery; the engine drops it if the promote throws (nothing was promoted then)
   */
  promoting(provisional: RunPrimary): void
  /**
   * Run handling: Return from primary's demote begins now: called after the step's last abort check and right before
   * env.demote. The step records `demotingAt` (stored), so a hand action can't take the step while the demote runs
   */
  demoting(): void
}

/** Stack slots: the engine's queue for a project's dev stack slots, and the run's stacks it stops when it ends */
export interface StackSlots {
  /**
   * Takes this run's turn at the project's stack slots, as PrimaryQueue.claim: true when no other run is taking it now
   * and no run waiting for a slot is ahead. Held until release(), or until the step ends (the engine releases it then).
   * 2c-2b: `server`, the worker whose slots (absent: home's); each server has its own queue
   */
  claim(queuedAt: number, server?: string): boolean
  /**
   * stack.up begins now: called after the step's last abort check and right before record() and stack.up. The step records
   * `stackStartingAt` (stored), so a cancel from here keeps the turn until the step returns, and a restart from here
   * interrupts the step instead of putting it back in line
   */
  starting(): void
  /** Stores the stack on the run (stored at once), before stack.up: stack.sh down runs for it when the run ends */
  record(stack: RunStack): void
  /** stack.up returned (or threw): the turn at `server`'s slots (absent: home's) is over and the next run in line may look */
  release(server?: string): void
  /** Stop stack: the run no longer stops this worktree's stack when it ends; `server`'s slot queue (absent: home's) looks again */
  forget(worktreeId: string, server?: string): void
  /** 2c-2b: Start stack polls a stack on a worker that is offline now (on) or back (off): the step's offline note */
  offline(on: boolean): void
  /**
   * 2c-2b: a run-end stop of this worktree's stack is left for `server` (waiting for it, or being done now): Start stack
   * waits in line as for a stack still stopping, so it never adopts the stack that stop takes down (runPending wakes it)
   */
  stopLeft(worktreeId: string, server?: string): boolean
}

export interface NodeRunContext {
  project: Project
  run: Pick<WorkflowRun, 'id' | 'workflowId' | 'workflowName' | 'subject'> & Partial<WorkflowRun>
  node: WorkflowNode
  values: Record<string, unknown>
  env: WorkflowEnv
  /** Aborted when the run is cancelled or ends, the engine stops, or the project is deleted */
  signal?: AbortSignal
  /** W6b: the main checkout's queue (Promote); absent in a context that can't take turns (a resume) */
  primary?: PrimaryQueue
  /** Stack slots: the project's stack slot queue and the run's stacks (Start stack, Stop stack); absent in a context that can't take turns (a resume) */
  stacks?: StackSlots
  /** W6b: set when a Promote or Start stack step runs again after its queue wait was woken */
  woken?: PrimaryTurn
  /** W7a: in a resume, the wait the step left (the engine has already taken it off the run): a `sessions` wait's `settled` */
  wait?: WaitCondition
  /** Run workflow: starts another workflow's run as this run's child (WorkflowEngine.startChild); absent in a resume */
  subruns?: { start(workflowId: string, inputs: Record<string, unknown>): Pick<WorkflowRun, 'id' | 'status'> }
}

export interface NodeHandler {
  run(ctx: NodeRunContext): Promise<NodeResult>
  resume?(ctx: NodeRunContext, event: WaitEvent): NodeResult
}

export class StepError extends Error {
  outputs?: Record<string, unknown>
  /** A Decide step's record so far (W2a): kept on the failed step */
  decision?: DecisionRecord
  /** W7b: Work through findings' place when it failed (kept on the failed step) */
  progress?: StepProgress
  constructor(message: string, outputs?: Record<string, unknown>, decision?: DecisionRecord) {
    super(message)
    this.outputs = outputs
    this.decision = decision
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const nonEmpty = (text: string, label: string): string => {
  if (text === '') throw new StepError(`${label} is empty in this run`)
  return text
}
/** A step's whole-minutes setting, or `fallback` (the engine rebuilds a Promote's wait with it) */
export const minutes = (v: unknown, fallback: number): number => (Number.isInteger(v) ? (v as number) : fallback)
/** The reason a run's changes are recorded with (the history's `reason`): the engine's automatic return uses it too */
export const runReason = (run: Pick<WorkflowRun, 'workflowName' | 'id'>): string => `workflow ${run.workflowName} run ${run.id}`
const reasonOf = (ctx: NodeRunContext): string => runReason(ctx.run)
/**
 * W6b: the run had a worktree and lost it (a Return found the main checkout moved and its branch in no worktree): its
 * subject is null, but a step that would act on "no worktree" (a Global tab) must fail instead
 */
const lostWorktree = (run: NodeRunContext['run']): boolean =>
  run.subject === null && (run.steps ?? []).some((s) => s.kind === 'action.promote' && s.status === 'succeeded')

function branchOf(ctx: NodeRunContext): { repoId: string; branch: string; path: string; note?: string; ticket?: string; pr?: string; customTags?: string[] } {
  const found = subjectWorktree(ctx.project, ctx.run.subject)
  if (!found) throw new StepError('this run has no worktree (or its worktree is gone)')
  const branch = found.worktree.branch
  if (!branch) throw new StepError('the worktree has no branch (detached HEAD)')
  const data = Object.hasOwn(found.repo.branchData, branch) ? found.repo.branchData[branch] : undefined
  return {
    repoId: found.repo.id, branch, path: found.worktree.path,
    ...(data?.note ? { note: data.note } : {}),
    // W3b: what the write steps act on (a PR link is stored as its canonical URL)
    ...(data?.ticket ? { ticket: data.ticket } : {}),
    ...(data?.pr ? { pr: data.pr } : {}),
    // W6a: what Custom tags edits
    ...(data?.customTags ? { customTags: data.customTags } : {})
  }
}

const next = async (): Promise<NodeResult> => ({ port: 'next' })

/** A tab title is one line: a value's newlines and tabs become single spaces (other control characters are still refused), at most 80 characters */
const oneLineTitle = (text: string): string => Array.from(text.replace(/\s*[\t\n\r\v\f]\s*/g, ' ').trim()).slice(0, 80).join('')

/**
 * The session a step started earlier in this run (Send prompt, Run quick button where: 'step'). W7a: a Start agents step
 * has one per agent: `agent` (its key) picks it, and is returned to be recorded; a step of another kind ignores `agent`
 */
function sessionOfStep(ctx: NodeRunContext, from: string, agent = ''): { sessionId: string; agent?: string } {
  // Run handling: a set-aside record no longer counts
  const step = ctx.run.steps?.findLast((s) => s.nodeId === from && !s.setAside)
  if (step?.kind === 'action.startAgents') {
    if (agent === '') throw new StepError(`step ${from} started several agents; choose which one this step uses`)
    const sessionId = agentSessionsOf(step.outputs).find((a) => a.key === agent)?.sessionId ?? ''
    if (!sessionId) throw new StepError(`step ${from} started no agent ${agent} in this run`)
    return { sessionId, agent }
  }
  const sessionId = step?.sessionId
  if (!sessionId) throw new StepError(`step ${from} started no session in this run`)
  return { sessionId }
}

/** A session of the project, in a worktree (`at`: its repository and worktree) or the Global panel (`at` null) */
function findSession(project: Project, sessionId: string): { session: Project['globalSessions'][number]; at: RunSubject | null; worktree?: Project['repositories'][number]['worktrees'][number] } | undefined {
  const global = project.globalSessions.find((s) => s.id === sessionId)
  if (global) return { session: global, at: null }
  for (const repo of project.repositories) {
    for (const w of repo.worktrees) {
      const session = w.sessions.find((s) => s.id === sessionId)
      if (session) return { session, at: { repositoryId: repo.id, worktreeId: w.id }, worktree: w }
    }
  }
  return undefined
}

/** A session wait's step result, or the step's next port when it doesn't wait */
function sessionStep(ctx: NodeRunContext, sessionId: string, inputs: Record<string, unknown>, needsBusy: boolean): NodeResult {
  const c = ctx.node.config
  if (c.wait !== true) return { port: 'next', inputs, sessionId, outputs: { sessionId, status: 'started' } }
  const timeoutAt = ctx.env.now() + minutes(c.timeoutMinutes, 60) * 60_000
  return { wait: { kind: 'session', sessionId, timeoutAt, ...(needsBusy ? { needsBusy: true } : {}) }, inputs, sessionId }
}

/** Resumes a step that waited on the session it started or prompted (Start agent, Run quick button) */
const resumeSessionStep = (ctx: NodeRunContext, event: WaitEvent): NodeResult => {
  const mins = minutes(ctx.node.config.timeoutMinutes, 60)
  const sessionId = ctx.run.steps?.findLast((s) => s.nodeId === ctx.node.id)?.sessionId
  if (event.kind === 'timeout') throw new StepError(`the agent did not finish within ${mins} minutes`, { status: 'timeout', ...(sessionId ? { sessionId } : {}) })
  if (!sessionId) throw new StepError('this step started no session')
  return { port: 'next', outputs: { sessionId, status: event.kind === 'session' ? event.status : 'done' } }
}

/**
 * W7a: a Start agents step's outputs: `prev` (what the step has recorded so far; W7b adds keys beside `agents`) with
 * `agents` set to these, key → { sessionId, status }, in order
 */
function agentsOutputs(prev: Record<string, unknown> | undefined, agents: ReadonlyArray<readonly [string, { sessionId: string; status: string }]>): Record<string, unknown> {
  return { ...(prev ?? {}), agents: Object.fromEntries(agents) }
}

/**
 * W7a: a settled agent's status from its session now, read as the engine's single-session wait reads one:
 * - gone, exited, or no agent runs it and it isn't complete: `exited`
 * - complete: `complete`
 * - anything else (done, or busy again): `done`
 */
function endedStatus(found: { status: string; running: boolean } | undefined): string {
  if (!found || found.status === 'exited' || (!found.running && found.status !== 'complete')) return 'exited'
  return found.status === 'complete' ? 'complete' : 'done'
}

/** W8: whether this Start agent / Start agents step's findings are read by a later step (its agents are told to report them) */
function reportsFindings(ctx: NodeRunContext): boolean {
  return FINDING_STEPS.includes(ctx.node.kind) && findingsReaders(ctx.run.snapshot?.nodes ?? []).has(ctx.node.id)
}

/** W6a/W7a: an agent to start (Start agent, or one of Start agents'), as `prepareAgent` makes it ready */
interface PreparedAgent {
  typeId?: string
  prompt?: string
  title?: string
  llm?: unknown
  /** What the session got (the step's inputs): the type's first message and name stand in for an empty prompt and title */
  got: { prompt: string; title: string; sessionTypeId?: string }
}

/**
 * W6a/W7a: makes an agent ready to start: its session type looked up now (it follows edits; one gone throws), its prompt and
 * title rendered. With a type, an empty prompt or title is left out (the type's first message and name); without one, an
 * empty title is `fallbackTitle`
 */
function prepareAgent(ctx: NodeRunContext, a: { sessionTypeId?: unknown; prompt: string; title?: string; llm?: unknown }, fallbackTitle: string): PreparedAgent {
  const typeId = typeof a.sessionTypeId === 'string' && a.sessionTypeId !== '' ? a.sessionTypeId : undefined
  const type = typeId !== undefined ? ctx.project.settings.sessionTypes?.find((t) => t.id === typeId) : undefined
  if (typeId !== undefined && !type) throw new StepError(`the session type ${typeId} isn't in this project any more`)
  const rendered = renderTemplate(a.prompt, ctx.values)
  const own = typeId !== undefined && rendered.trim() === '' ? undefined : rendered
  // W8: a Start agent / Start agents step whose findings a later step uses: its agents are told to report them
  const reports = reportsFindings(ctx)
  const first = own ?? type?.initialMessage
  const prompt = reports ? [first?.trimEnd(), findingsNote(ctx.run.workflowName)].filter((x) => x).join('\n\n') : own
  const titled = a.title ? oneLineTitle(renderTemplate(a.title, ctx.values)) : ''
  const title = titled !== '' ? titled : typeId !== undefined ? undefined : oneLineTitle(fallbackTitle)
  return {
    ...(typeId !== undefined ? { typeId } : {}), ...(prompt !== undefined ? { prompt } : {}), ...(title !== undefined ? { title } : {}),
    ...(a.llm !== undefined ? { llm: a.llm } : {}),
    got: { prompt: prompt ?? type?.initialMessage ?? '', title: title ?? type?.name ?? '', ...(typeId !== undefined ? { sessionTypeId: typeId } : {}) }
  }
}

/** W6a/W7a: starts a prepared agent's session for this step, in `worktreeId` or (null) the Global panel */
async function startPrepared(ctx: NodeRunContext, worktreeId: string | null, a: PreparedAgent): Promise<StartedSession> {
  return started(ctx.env.startSession({
    projectId: ctx.project.id, worktreeId,
    ...(a.title !== undefined ? { title: a.title } : {}), ...(a.prompt !== undefined ? { prompt: a.prompt } : {}),
    ...(a.llm !== undefined ? { llm: a.llm } : {}), ...(a.typeId !== undefined ? { sessionTypeId: a.typeId } : {}),
    context: { kind: 'workflow', workflowId: ctx.run.workflowId, runId: ctx.run.id, nodeId: ctx.node.id },
    reason: reasonOf(ctx)
  }))
}

/** 2c-1: a start's answer as StartedSession (test fakes return the id alone) */
async function started(r: ReturnType<WorkflowEnv['startSession']>): Promise<StartedSession> {
  const v = await r
  return typeof v === 'string' ? { sessionId: v } : v
}

/** 2c-1: the step's `server` and `workerSessions` for sessions it started (nothing when all are on home) */
export function onWorkers(list: readonly StartedSession[]): { server?: StepServer; workerSessions?: { sessionId: string; workerId: string; name: string }[] } {
  const remote = list.filter((x): x is StartedSession & { server: StepServer } => x.server !== undefined)
  if (remote.length === 0) return {}
  return { server: remote[0].server, workerSessions: remote.map((x) => ({ sessionId: x.sessionId, workerId: x.server.id, name: x.server.name })) }
}

/** 2c-1: the step's `server` for a session it prompts in a worktree on a worker */
function onWorktreeServer(wt: { server?: StepServer } | undefined): { server?: StepServer } {
  return wt?.server ? { server: { id: wt.server.id, name: wt.server.name } } : {}
}

/** W7a: "luffy", "luffy and franky", "luffy, franky and nami" */
function keysText(keys: readonly string[]): string {
  if (keys.length === 0) return 'the agents'
  if (keys.length === 1) return keys[0]
  return `${keys.slice(0, -1).join(', ')} and ${keys[keys.length - 1]}`
}

/**
 * Reuse: the session this step last used for an agent (`key`, Start agents) or its one session (Start agent): from its
 * earlier passes in the run, newest first, the first that lists one (a pass that failed may list none, or only some; a
 * set-aside pass is skipped). The engine has already pushed this pass's own record, so that one is left out. Undefined on
 * the first pass
 */
function lastSession(ctx: NodeRunContext, key?: string): string | undefined {
  const steps = ctx.run.steps ?? []
  const own = steps.findLastIndex((s) => s.nodeId === ctx.node.id)
  for (let i = own - 1; i >= 0; i--) {
    const s = steps[i]
    // Run handling: a set-aside pass (a retried record) no longer counts
    if (s.nodeId !== ctx.node.id || s.setAside) continue
    const id = key === undefined ? s.sessionId : agentSessionsOf(s.outputs).find((a) => a.key === key)?.sessionId
    if (id) return id
  }
  return undefined
}

/**
 * Reuse: what a later pass does with a session the step started before: `reuse` it (an agent runs it, it is where this pass
 * would start one, and it has settled: complete, or done or idle with no open decision), refuse it while it is `busy`, or
 * start a `fresh` one (gone, exited, no agent runs it, or it is in another worktree or the Global panel than this pass's:
 * `worktreeId`, null for Global)
 */
function reuseState(ctx: NodeRunContext, sessionId: string, worktreeId: string | null): 'reuse' | 'busy' | 'fresh' {
  const at = findSession(ctx.project, sessionId)
  if (!at || (at.at?.worktreeId ?? null) !== worktreeId) return 'fresh'
  const found = ctx.env.sessionStatus(ctx.project.id, sessionId)
  if (!found || !found.running || found.status === 'exited') return 'fresh'
  const { status, decision } = found
  return status === 'complete' || ((status === 'done' || status === 'idle') && decision !== true) ? 'reuse' : 'busy'
}

/**
 * Reuse: the text a reused session gets: reusePrompt rendered (with the findings note when a later step reads them), else
 * what it got first. Empty (a typed agent with no prompt whose type has no first message, and no reusePrompt) is an error:
 * `who` names the agent in it
 */
function reusedPrompt(ctx: NodeRunContext, first: PreparedAgent, who: string): string {
  const own = renderTemplate(str(ctx.node.config.reusePrompt), ctx.values)
  if (own.trim() === '') {
    if (first.got.prompt.trim() === '') throw new StepError(`${who} has nothing to send on a later pass: set Prompt on later passes`)
    return first.got.prompt
  }
  return reportsFindings(ctx) ? `${own.trimEnd()}\n\n${findingsNote(ctx.run.workflowName)}` : own
}

/**
 * Start agents (W7a, PROTOCOL.md "Start agents"): 2–6 agents, each started as Start agent starts one, all before the step
 * waits. Every agent is made ready first (its type looked up, its prompt and title rendered), so a gone type starts none;
 * a start that throws leaves the ones before it running and fails the step with them on its record. `outputs.agents` is
 * recorded at once (status `started`); with Wait the step waits for all of them (`sessions`) and the statuses are filled in
 * when it resumes. Reuse: on a later pass with `reuse`, an agent whose last session can take a prompt is sent `reusePrompt`
 * (or its own prompt) instead; one whose session ended starts fresh; one still busy fails the step before anything is sent.
 */
const startAgents: NodeHandler = {
  run: async (ctx) => {
    const c = ctx.node.config
    // As Start agent (W6a): where 'global' starts Global tabs even when the run has a worktree; no worktree, Global tabs too
    const global = c.where === 'global'
    const found = global ? undefined : subjectWorktree(ctx.project, ctx.run.subject)
    if (!global && (ctx.run.subject || lostWorktree(ctx.run)) && !found) throw new StepError("this run's worktree is gone")
    const ready = startAgentsRows(c).map((a) => {
      try {
        return { key: a.key, ...prepareAgent(ctx, a, `${ctx.run.workflowName} · ${ctx.node.id} · ${a.key}`) }
      } catch (err) {
        throw new StepError(`couldn't start ${a.key}: ${messageOf(err)}`)
      }
    })
    // Reuse: on a later pass, each agent's session from the last pass takes the prompt if it can; all decided before any is sent
    const worktreeId = found ? found.worktree.id : null
    const plan = ready.map((a) => {
      const prev = c.reuse === true ? lastSession(ctx, a.key) : undefined
      const state = prev ? reuseState(ctx, prev, worktreeId) : 'fresh'
      if (state === 'busy') throw new StepError(`${a.key} is still working on its last pass`)
      return { a, reuse: state === 'reuse' && prev ? { sessionId: prev, text: reusedPrompt(ctx, a, a.key) } : undefined }
    })
    const started: [string, { sessionId: string; status: string }][] = []
    // 2c-1: the sessions this step started fresh (their worker, if any)
    const fresh: StartedSession[] = []
    for (const { a, reuse } of plan) {
      let sessionId: string
      try {
        if (reuse) {
          await ctx.env.call(ctx.project.id, 'session.sendPrompt', { sessionId: reuse.sessionId, text: reuse.text }, reasonOf(ctx))
          sessionId = reuse.sessionId
        } else {
          const s = await startPrepared(ctx, worktreeId, a)
          fresh.push(s)
          sessionId = s.sessionId
        }
      } catch (err) {
        // The agents already handled keep running (as the spec says); the step's record lists them
        throw new StepError(`couldn't ${reuse ? 'prompt' : 'start'} ${a.key}: ${messageOf(err)}`, started.length > 0 ? agentsOutputs(undefined, started) : undefined)
      }
      started.push([a.key, { sessionId, status: 'started' }])
    }
    // What each session got (as Start agent's); reuse: the text a reused one was sent, and which were reused
    const reused = plan.filter((p) => p.reuse).map((p) => p.a.key)
    const inputs = {
      agents: Object.fromEntries(plan.map(({ a, reuse }) => [a.key, reuse ? { ...a.got, prompt: reuse.text } : a.got])),
      ...(global ? { where: 'global' } : {}),
      ...(reused.length > 0 ? { reused } : {})
    }
    const outputs = agentsOutputs(undefined, started)
    // 2c-1: where the agents run (a reused session on a worker: its worktree's worker) and the worker sessions started
    const placed = { ...onWorktreeServer(found?.worktree), ...onWorkers(fresh) }
    if (c.wait !== true) return { port: 'next', inputs, outputs, ...placed }
    const timeoutAt = ctx.env.now() + minutes(c.timeoutMinutes, 60) * 60_000
    // Reuse: a reused session may still read done from its last pass: it settles only once busy with this prompt (or exited)
    const busyNeeded = plan.flatMap((p) => (p.reuse ? [p.reuse.sessionId] : []))
    return { wait: { kind: 'sessions', sessionIds: started.map(([, x]) => x.sessionId), settled: [], ...(busyNeeded.length > 0 ? { busyNeeded } : {}), timeoutAt }, inputs, outputs, ...placed }
  },
  resume: (ctx, event) => {
    const prev = ctx.run.steps?.findLast((s) => s.nodeId === ctx.node.id)?.outputs
    const agents = agentSessionsOf(prev)
    const settled = ctx.wait?.kind === 'sessions' ? ctx.wait.settled : []
    const statusOf = (sessionId: string): string => endedStatus(ctx.env.sessionStatus(ctx.project.id, sessionId))
    if (event.kind === 'timeout') {
      const late = agents.filter((a) => !settled.includes(a.sessionId)).map((a) => a.key)
      const out = agents.map((a) => [a.key, { sessionId: a.sessionId, status: settled.includes(a.sessionId) ? statusOf(a.sessionId) : 'timeout' }] as const)
      const n = minutes(ctx.node.config.timeoutMinutes, 60)
      throw new StepError(`${keysText(late)} didn't finish within ${n} ${n === 1 ? 'minute' : 'minutes'}`, agentsOutputs(prev, out))
    }
    return { port: 'next', outputs: agentsOutputs(prev, agents.map((a) => [a.key, { sessionId: a.sessionId, status: statusOf(a.sessionId) }] as const)) }
  }
}

/**
 * Work through findings (W7b, PROTOCOL.md "Findings"): the findings of `from`'s latest passes with the chosen severities,
 * reported no later than the step's start (findingsToWork), sent one at a time to one fixer: a new tab (`where: new`, the
 * first finding as its first message; the run's worktree, Global without one) or an earlier step's (`where: step`). Each
 * waits for the fixer to settle (busy first, for a prompt into a running tab); then the step runs again for the next
 * (`again`), its place kept as `progress`. A fixer no agent runs any more, or that exits, fails the step at its finding.
 */
const workFindings: NodeHandler = {
  run: async (ctx) => {
    const c = ctx.node.config
    const step = ctx.run.steps?.findLast((s) => s.nodeId === ctx.node.id)
    const run = { steps: ctx.run.steps ?? [], findings: ctx.run.findings }
    // The list is fixed on the first pass, by the findings' ids: a report afterwards (even in the same millisecond) never
    // shifts it. Findings are never removed, so every id is still there on a later pass
    const ids = step?.progress?.ids ?? findingsToWork(run, idList(c.from), workFindingsSeverities(c), step?.startedAt ?? ctx.env.now()).map((f) => f.id)
    const items = ids.map((id) => (run.findings ?? []).find((f) => f.id === id))
    const total = ids.length
    const where = c.where === 'step' ? 'step' : 'new'
    if (total === 0) return { port: 'next', inputs: { where, total }, outputs: { done: 0, total, sessionId: null }, progress: { index: 0, total, ids } }
    const index = Math.min(step?.progress?.index ?? 0, total)
    let sessionId = step?.sessionId ?? null
    const progress: StepProgress = { index, total, ids }
    /** A failure at this finding: its place and what was done are kept on the step */
    const fail = (message: string): StepError => Object.assign(new StepError(message, { done: index, total, sessionId }), { progress })
    if (items.some((f) => !f)) throw fail('a finding this step works through is missing from the run')
    // Not reached by the engine (resume ends the step after the last finding); a record that somehow got here ends it
    if (index >= total) return { port: 'next', outputs: { done: total, total, sessionId }, progress: { index: total, total, ids } }
    const values = { ...ctx.values, finding: findingValues(items[index]!) }
    const timeoutAt = ctx.env.now() + minutes(c.timeoutMinutes, 60) * 60_000
    let agent: string | undefined
    if (where === 'step') {
      try {
        ({ sessionId, agent } = sessionOfStep(ctx, str(c.stepFrom), str(c.agent)))
      } catch (err) {
        throw fail(messageOf(err))
      }
    }
    let inputs: Record<string, unknown> = { where, total, ...(agent !== undefined ? { agent } : {}) }
    if (sessionId === null) {
      // The fixer's tab: as Start agent's (its session type, title and agent), the first finding as its first message
      const found = subjectWorktree(ctx.project, ctx.run.subject)
      if ((ctx.run.subject || lostWorktree(ctx.run)) && !found) throw fail("this run's worktree is gone")
      let fixer: StartedSession
      try {
        const ready = prepareAgent({ ...ctx, values }, { sessionTypeId: c.sessionTypeId, prompt: str(c.prompt), title: str(c.title), ...(c.llm !== undefined ? { llm: c.llm } : {}) }, `${ctx.run.workflowName} · ${ctx.node.id}`)
        fixer = await startPrepared(ctx, found ? found.worktree.id : null, ready)
      } catch (err) {
        throw fail(messageOf(err))
      }
      sessionId = fixer.sessionId
      return { wait: { kind: 'session', sessionId, timeoutAt }, inputs, sessionId, outputs: { done: index, total, sessionId }, progress, ...onWorkers([fixer]) }
    }
    // A tab no agent runs any more (stopped, exited or gone) can't take the next one
    const now = ctx.env.sessionStatus(ctx.project.id, sessionId)
    if (!now || !now.running || now.status === 'exited') throw fail(`the fixer session ended at finding ${index + 1} of ${total}`)
    try {
      const prompt = renderTemplate(str(c.prompt), values)
      await ctx.env.call(ctx.project.id, 'session.sendPrompt', { sessionId, text: prompt }, reasonOf(ctx))
    } catch (err) {
      throw fail(messageOf(err))
    }
    // The step's inputs (where, total, agent) never change between findings
    if (step?.inputs) inputs = step.inputs
    return { wait: { kind: 'session', sessionId, timeoutAt, needsBusy: true }, inputs, sessionId, outputs: { done: index, total, sessionId }, progress }
  },
  resume: (ctx, event) => {
    const step = ctx.run.steps?.findLast((s) => s.nodeId === ctx.node.id)
    const total = step?.progress?.total ?? 0
    const index = step?.progress?.index ?? 0
    // Absent only on a record made before the list was kept by id (W7b, unreleased): the next pass then picks it again
    const ids = step?.progress?.ids
    const sessionId = step?.sessionId ?? null
    const n = minutes(ctx.node.config.timeoutMinutes, 60)
    if (event.kind === 'timeout') throw new StepError(`finding ${index + 1} of ${total} didn't finish within ${n} ${n === 1 ? 'minute' : 'minutes'}`, { done: index, total, sessionId })
    if (event.kind === 'session' && event.status === 'exited') throw new StepError(`the fixer session ended at finding ${index + 1} of ${total}`, { done: index, total, sessionId })
    const done = index + 1
    const progress: StepProgress = { index: done, total, ...(ids ? { ids } : {}) }
    if (done >= total) return { port: 'next', outputs: { done, total, sessionId }, progress }
    return { again: true, outputs: { done, total, sessionId }, progress }
  }
}

/**
 * Run quick button (W6a, PROTOCOL.md): the project's button by id (its current text), its {INPUT} holes filled with the
 * step's rendered templates and its [builtin] holes from the run (quickButtonText), sent as the first message of a new
 * tab in the run's worktree or the Global panel, or as a prompt to an earlier step's tab or (W7c) to the newest open
 * Global tab with the rendered tabTitle.
 */
const runQuickButton: NodeHandler = {
  run: async (ctx) => {
    const c = ctx.node.config
    const where: QuickButtonWhere = c.where === 'global' || c.where === 'step' || c.where === 'globalTab' ? c.where : 'new'
    const buttonId = str(c.buttonId)
    const found = subjectWorktree(ctx.project, ctx.run.subject)
    // The worktree the [worktree]/[branch]/… builtins describe: a tab's own worktree when the text goes to a worktree
    // tab (not the run's, which a later Create worktree may have moved), else the run's while it is there
    let subject: RunSubject | null = found ? (ctx.run.subject ?? null) : null
    let target: { id: string; title: string; agentSessionId?: string; inWorktree: boolean; provider: string } | null = null
    // 2c-1: the worktree row of an earlier step's tab, for the step's `server` when it is a worker's
    let targetRow: { server?: StepServer } | undefined
    // W7a: the agent of a Start agents step whose tab it runs in (recorded)
    let agentKey: string | undefined
    if (where === 'step') {
      const from = str(c.from)
      const picked = sessionOfStep(ctx, from, str(c.agent))
      const sessionId = picked.sessionId
      agentKey = picked.agent
      // Closed, or its worktree removed with it
      const session = findSession(ctx.project, sessionId)
      if (!session) throw new StepError(`step ${from}'s session is gone`)
      if (session.at) subject = session.at
      targetRow = session.worktree
      target = {
        id: sessionId, title: session.session.title, ...(session.session.agentSessionId ? { agentSessionId: session.session.agentSessionId } : {}),
        inWorktree: session.at !== null, provider: session.session.llm.provider
      }
    }
    // W7c: an open Global tab, by its title: the newest one an agent runs
    let tab: string | undefined
    if (where === 'globalTab') {
      tab = renderTemplate(str(c.tabTitle), ctx.values).trim()
      if (tab === '') throw new StepError('the tab title is empty in this run')
      const named = ctx.project.globalSessions.filter((s) => s.status !== 'exited' && s.title.trim() === tab)
      if (named.length === 0) throw new StepError(`no open Global tab named ${tab}`)
      // Started last is listed last (the manager appends); after a server restart a tab has no agent until the user restarts it
      const session = named.filter((s) => ctx.env.sessionStatus(ctx.project.id, s.id)?.running === true).at(-1)
      if (!session) throw new StepError(`the Global tab ${tab} has no agent running: restart it`)
      target = { id: session.id, title: session.title, ...(session.agentSessionId ? { agentSessionId: session.agentSessionId } : {}), inWorktree: false, provider: session.llm.provider }
    }
    // The buttons under the tab the text goes to: an earlier step's tab by where it actually is (the checker can
    // only follow the graph), a new tab by its place
    const button = quickButtonOf(ctx.project.settings, (target ? !target.inWorktree : where === 'global') ? 'global' : 'worktree', buttonId)
    if (!button) throw new StepError(`the quick button ${buttonId} isn't in this project any more`)
    if (where === 'new' && !found) throw new StepError("this run's worktree is gone")
    const inputs = Object.fromEntries(Object.entries(isObject(c.inputs) ? c.inputs : {}).map(([k, v]) => [k, renderTemplate(str(v), ctx.values)]))
    const agent = ctx.env.agentLabel?.(ctx.project.id, target ? { provider: target.provider } : { global: where === 'global', ...(c.llm !== undefined ? { llm: c.llm } : {}) }) ?? ''
    const filled = quickButtonText({
      project: ctx.project, text: button.text, inputs, subject,
      session: target ? { id: target.id, title: target.title, ...(target.agentSessionId ? { agentSessionId: target.agentSessionId } : {}), inWorktree: target.inWorktree } : null,
      agent, ticketUrl: (id) => ctx.env.ticketUrl?.(ctx.project.id, id) ?? null, now: new Date(ctx.env.now())
    })
    // 2c-2a: a Global tab is home's: text about a worker's worktree says whose paths it has
    const intoGlobal = target ? !target.inWorktree : where === 'global'
    const text = intoGlobal && subject ? globalTabText(filled, subjectWorktree(ctx.project, subject)?.worktree) : filled
    if (filled.trim() === '') throw new StepError(`the quick button ${button.label} has no text`)
    const record = { button: button.label, text, where, ...(agentKey !== undefined ? { agent: agentKey } : {}), ...(tab !== undefined ? { tab } : {}) }
    if (target) {
      await ctx.env.call(ctx.project.id, 'session.sendPrompt', { sessionId: target.id, text }, reasonOf(ctx))
      return { ...sessionStep(ctx, target.id, record, true), ...onWorktreeServer(targetRow) }
    }
    // An empty title (or one rendering empty) is the button's label
    const title = (str(c.title) ? oneLineTitle(renderTemplate(str(c.title), ctx.values)) : '') || oneLineTitle(button.label)
    const s = await started(ctx.env.startSession({
      projectId: ctx.project.id, worktreeId: where === 'global' ? null : found!.worktree.id, ...(title ? { title } : {}), prompt: text,
      ...(c.llm !== undefined ? { llm: c.llm } : {}),
      context: { kind: 'workflow', workflowId: ctx.run.workflowId, runId: ctx.run.id, nodeId: ctx.node.id },
      reason: reasonOf(ctx)
    }))
    return { ...sessionStep(ctx, s.sessionId, record, false), ...onWorkers([s]) }
  },
  resume: resumeSessionStep
}

/**
 * Custom tags (W6a, PROTOCOL.md): the subject branch's custom tags with `add` appended (a tag gone from the project is
 * skipped) and `remove` dropped (gone or not), the rest kept in order. Nothing changed: no write.
 */
const customTags: NodeHandler = {
  run: async (ctx) => {
    const { repoId, branch, customTags: before = [] } = branchOf(ctx)
    const known = ctx.project.settings.customTags ?? []
    const add = [...new Set(idList(ctx.node.config.add))].filter((id) => known.some((t) => t.id === id))
    const remove = [...new Set(idList(ctx.node.config.remove))]
    const kept = before.filter((id) => !remove.includes(id))
    const after = [...kept, ...add.filter((id) => !kept.includes(id))]
    const changed = after.length !== before.length || after.some((id, i) => id !== before[i])
    if (changed) await ctx.env.call(ctx.project.id, 'branch.setCustomTags', { repoId, branch, customTags: after.length ? after : null }, reasonOf(ctx))
    const names = (ids: string[]): string[] => ids.map((id) => known.find((t) => t.id === id)?.name ?? id)
    return { port: 'next', inputs: { add: names(add), remove: names(remove) }, outputs: { tags: names(after) } }
  }
}

/** A Request decision's question, as the project topic and notifications carry it */
const MAX_REQUEST_QUESTION = 1000
const cut = (text: string, max: number): string => (Array.from(text).length > max ? `${Array.from(text).slice(0, max - 1).join('')}…` : text)
/** Characters, not UTF-16 units */
const chars = (text: string): number => Array.from(text).length

/**
 * Set ticket status (W3b, PROTOCOL.md "Writes"): the subject worktree's linked ticket gets the named
 * status through its provider. The status is trimmed (the check reads it trimmed; the config keeps it
 * as typed). A change is a `ticket.status` history line; setting the status it already has records
 * nothing. Never retried: a failure fails the step once and On error decides.
 */
const setTicketStatus: NodeHandler = {
  run: async (ctx) => {
    const { repoId, branch, ticket } = branchOf(ctx)
    if (!ticket) throw new StepError('this worktree has no linked ticket')
    const status = nonEmpty(str(ctx.node.config.status).trim(), 'Status')
    const r = await ctx.env.tickets.setStatus(ctx.project.id, ticket, status, ctx.signal)
    if (r.changed) {
      ctx.env.recordWorktree(ctx.project.id, { repoId, branch, kind: 'ticket.status', ...(r.previous ? { from: { text: r.previous } } : {}), to: { text: r.status } }, reasonOf(ctx))
    }
    return { port: 'next', inputs: { ticket, status }, outputs: { status: r.status, previous: r.previous, changed: r.changed } }
  }
}

/**
 * Set ticket assignee: the subject worktree's linked ticket gets assigned to the provider's own user (`me`), nobody, or
 * a person by name or email (a template, rendered and trimmed when the step runs). A change is a `ticket.assignee`
 * history line; assigning whoever it already has records nothing. Never retried, as Set ticket status.
 */
const setTicketAssignee: NodeHandler = {
  run: async (ctx) => {
    const { repoId, branch, ticket } = branchOf(ctx)
    if (!ticket) throw new StepError('this worktree has no linked ticket')
    const set = ctx.env.tickets.setAssignee
    if (!set) throw new StepError("this server can't set assignees")
    const kind = str(ctx.node.config.assignee)
    let to: TicketAssigneeTarget
    if (kind === 'me' || kind === 'nobody') to = { to: kind }
    else if (kind === 'person') {
      const person = nonEmpty(renderTemplate(str(ctx.node.config.person), ctx.values).trim(), 'Person')
      if (chars(person) > MAX_TICKET_ASSIGNEE) throw new StepError(`Person is longer than ${MAX_TICKET_ASSIGNEE} characters in this run`)
      to = { to: 'person', person }
    } else throw new StepError('Assign to must be me, nobody or person')
    const r = await set(ctx.project.id, ticket, to, ctx.signal)
    if (r.changed) {
      ctx.env.recordWorktree(
        ctx.project.id,
        { repoId, branch, kind: 'ticket.assignee', ...(r.previous ? { from: { text: r.previous } } : {}), ...(r.assignee ? { to: { text: r.assignee } } : {}) },
        reasonOf(ctx)
      )
    }
    const inputs = to.to === 'person' ? { ticket, assignee: 'person', person: to.person } : { ticket, assignee: to.to }
    return { port: 'next', inputs, outputs: { assignee: r.assignee, previous: r.previous, changed: r.changed } }
  }
}

/** W6a: how long a Speak step waits for its speech (synthesis included); over the voice plugin's own 30 s request timeout, so the provider's wins */
export const SPEAK_TIMEOUT_MS = 35_000

/**
 * Speak (W6a): renders the text, collapses its whitespace, cuts it to MAX_SPOKEN_CHARS and says it through the
 * project's speaker (the voice plugin), as `Workflow: <name>`. Nobody listening still succeeds (played false).
 * A cancel stays the engine's cancel, never "Couldn't speak". `timeoutMs`: SPEAK_TIMEOUT_MS (tests pass a short one).
 */
export const speakHandler = (timeoutMs = SPEAK_TIMEOUT_MS): NodeHandler => ({
  run: async (ctx) => {
    const text = spokenText(renderTemplate(str(ctx.node.config.text), ctx.values))
    if (text === '') throw new StepError('nothing to say')
    let speaks = true
    let r: { played: boolean; windows: number } | null
    try {
      r = await withTimeout((signal) => {
        const pending = ctx.env.speak?.(ctx.project.id, text, `Workflow: ${ctx.run.workflowName}`, signal)
        if (!pending) speaks = false
        return pending ?? Promise.resolve(null)
      }, timeoutMs, ctx.signal)
    } catch (err) {
      if (ctx.signal?.aborted) throw err // a cancel stays a cancel
      if ((err as { code?: unknown } | null)?.code === 'NOT_CONFIGURED') throw new StepError("Voice isn't set up on this server")
      throw new StepError(`Couldn't speak: ${messageOf(err)}`)
    }
    if (!speaks || !r) throw new StepError('No plugin can speak in this project')
    return { port: 'next', inputs: { text }, outputs: { played: r.played === true, windows: typeof r.windows === 'number' ? r.windows : 0 } }
  }
})

/**
 * Comment on PR (W3b, PROTOCOL.md "Writes"): renders the body and posts it on the subject worktree's
 * linked pull request through its provider. The step keeps the body's length, never the body; the
 * `pr.comment` history line keeps its first PR_COMMENT_HISTORY_CHARS characters on one line.
 */
const commentOnPr: NodeHandler = {
  run: async (ctx) => {
    const { repoId, branch, pr } = branchOf(ctx)
    if (!pr) throw new StepError('this worktree has no linked pull request')
    const body = renderTemplate(str(ctx.node.config.body), ctx.values).trim()
    if (body === '') throw new StepError('the comment is empty')
    const bodyLength = chars(body)
    if (bodyLength > MAX_PR_COMMENT) throw new StepError(`the comment is longer than ${MAX_PR_COMMENT} characters`)
    const r = await ctx.env.prs.comment(ctx.project.id, pr, body, ctx.signal)
    const line = Array.from(body.replace(/\s+/g, ' ')).slice(0, PR_COMMENT_HISTORY_CHARS).join('').trimEnd()
    ctx.env.recordWorktree(ctx.project.id, { repoId, branch, kind: 'pr.comment', to: { text: line } }, reasonOf(ctx))
    return { port: 'next', inputs: { pr, bodyLength }, outputs: { url: r.url ?? '' } }
  }
}

/**
 * A Request decision step (W2b, PROTOCOL.md "The Request decision step"): renders the question and
 * waits for someone to pick an option (workflowRun.answer), or for its time limit when it has one.
 * It leaves by the option's key, or by `timeout`.
 */
const requestDecision: NodeHandler = {
  run: async (ctx) => {
    const c = ctx.node.config
    const question = cut(nonEmpty(renderTemplate(str(c.question), ctx.values).trim(), 'Question'), MAX_REQUEST_QUESTION)
    const options = requestOptions(c).map((o) => ({ key: o.key, label: o.label.trim() }))
    // Only whole minutes (as the step's check allows) set a time limit, so timeoutAt is always finite
    const limit = c.timeoutMinutes
    const timeoutAt = Number.isInteger(limit) && (limit as number) > 0 ? ctx.env.now() + (limit as number) * 60_000 : undefined
    return { wait: { kind: 'decision', question, options, ...(timeoutAt !== undefined ? { timeoutAt } : {}) }, inputs: { question } }
  },
  resume: (_ctx, event) => {
    if (event.kind === 'decision') return { port: event.key, outputs: { answer: event.key, answeredBy: event.by } }
    if (event.kind === 'timeout') return { port: 'timeout', outputs: { answer: 'timeout', answeredBy: '' } }
    throw new StepError('the request was resumed without an answer')
  }
}

/**
 * Promote (W6b, PROTOCOL.md "Promote and Return from primary"): when this run's turn comes (its claim) and the main
 * checkout is free (on its default branch, clean), the run's branch is promoted there in-process; otherwise the step
 * waits (`primary`), and the engine runs it again, with `ctx.woken`, when it is first in line and the checkout is free.
 * Afterwards the run's subject is the main checkout and the run holds it (`primary`). 2c-2b: a worker's row promotes
 * into that worker's own main checkout, in that checkout's own line (`server` on the wait, the hold and the step)
 */
const promoteStep: NodeHandler = {
  run: async (ctx) => {
    const found = subjectWorktree(ctx.project, ctx.run.subject)
    if (!found) throw new StepError("this run's worktree is gone")
    if (found.worktree.isMain) throw new StepError("this run's worktree is already the main checkout")
    const branch = found.worktree.branch
    if (!branch) throw new StepError('the worktree has no branch (detached HEAD)')
    if (!ctx.env.primaryFree || !ctx.env.promote || !ctx.primary) throw new StepError("this server can't promote from a workflow")
    // A run holds one main checkout at a time (a second hold would lose the first: never given back)
    if (ctx.run.primary) throw new StepError('this run already has a main checkout; return it first')
    const server = found.worktree.server ? { id: found.worktree.server.id, name: found.worktree.server.name } : undefined
    // 2c-2b: a worker known to be down fails at the step's start; a step woken from its queue was in line and keeps its place
    const problem = ctx.woken ? undefined : workerProblem(ctx.env, ctx.project.id, server)
    if (problem) throw new StepError(problem)
    const main = mainCheckoutOf(found.repo.worktrees, server?.id)
    if (!main) throw new StepError(server ? `${server.name}'s main checkout is missing` : "the repository's main checkout is missing")
    const repositoryId = found.repo.id
    const at = server ? { server } : {}
    // Its place in line is the step's own start, so recovery can rebuild the wait from the step record
    const step = ctx.run.steps?.at(-1)
    const queuedAt = ctx.woken?.queuedAt ?? (step?.nodeId === ctx.node.id ? step.startedAt : undefined) ?? ctx.env.now()
    const timeoutAt = ctx.woken?.timeoutAt ?? queuedAt + minutes(ctx.node.config.timeoutMinutes, 60) * 60_000
    const wait: NodeResult = { wait: { kind: 'primary', repositoryId, queuedAt, timeoutAt, ...(server ? { server: server.id } : {}) }, inputs: { branch }, ...at }
    if (!ctx.primary.claim(repositoryId, queuedAt, server?.id)) return wait
    // A look that fails is "not free": the step waits (the queue's own looks log the failure)
    const free = await ctx.env.primaryFree(ctx.project.id, repositoryId, server?.id).catch(() => false)
    if (!free) return wait
    // Cancelled while it looked: nothing was promoted. Nothing may come between this check and the promote's start
    ctx.signal?.throwIfAborted()
    ctx.primary.promoting({ repositoryId, branch, mainWorktreeId: main.id, at: ctx.env.now(), promoting: true, ...at })
    const r = await ctx.env.promote(ctx.project.id, found.worktree.id, reasonOf(ctx), ctx.signal)
    const ignored = r.ignoredCount === 1 ? 'deleted 1 ignored file or folder with the worktree' : `deleted ${r.ignoredCount} ignored files and folders with the worktree`
    return {
      port: 'next',
      inputs: { branch },
      outputs: { branch: r.branch, notes: r.ignoredCount > 0 ? [...r.notes, ignored] : r.notes },
      subject: { repositoryId, worktreeId: r.mainWorktreeId },
      primary: { repositoryId, branch: r.branch, mainWorktreeId: r.mainWorktreeId, at: ctx.env.now(), moved: r.moved, ...at },
      ...at
    }
  },
  // The engine wakes a waiting Promote by running it again (above); only its time limit (or, 2c-2b, its worker's detach) resumes it
  resume: (ctx, event) => {
    if (event.kind === 'workerGone') throw new StepError(`${event.name} is no longer attached to this project`)
    if (event.kind === 'timeout') {
      const n = minutes(ctx.node.config.timeoutMinutes, 60)
      throw new StepError(`the main checkout wasn't free within ${n} ${n === 1 ? 'minute' : 'minutes'}`)
    }
    throw new StepError('the promote was resumed without its turn')
  }
}

export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** W6b: what giving a main checkout back did */
export type GiveBack =
  | { kind: 'returned'; worktreeId: string; path: string; moved: string[]; notes: string[] }
  /** The main checkout wasn't on the run's branch any more: nothing to give back */
  | { kind: 'moved' }
  /** `code`: the error's (NOT_CONNECTED: the worker holding the main checkout dropped) */
  | { kind: 'failed'; message: string; code?: string }

/**
 * W6b: demotes the run's branch out of the main checkout it holds (Return, and the engine's automatic return); only the
 * run's own sessions follow it (those its Promote moved, and those it started). Never rejects. 2c-2b: a worker's main
 * checkout (held.server) is demoted on that worker; the sessions the run started there (run.workerSessions) follow too
 */
export async function giveBack(env: WorkflowEnv, run: { id: string; projectId: string; workerSessions?: Record<string, unknown> }, held: RunPrimary, reason: string, signal?: AbortSignal): Promise<GiveBack> {
  if (!env.demote) return { kind: 'failed', message: "this server can't return from a workflow" }
  try {
    const started = held.server ? Object.keys(run.workerSessions ?? {}) : undefined
    const mine = { runId: run.id, moved: held.moved ?? [], ...(started ? { started } : {}) }
    return { kind: 'returned', ...(await env.demote(run.projectId, held.repositoryId, held.branch, reason, signal, mine, held.server)) }
  } catch (err) {
    if ((err as { details?: { reason?: unknown } } | null)?.details?.reason === 'primaryMoved') return { kind: 'moved' }
    // Anything else, an AbortError included (the env checks the signal only before the demote starts, so an abort
    // means nothing was moved): the branch is still in the main checkout, so the hold stays and the automatic
    // return tries again when the run ends
    const code = (err as { code?: unknown } | null)?.code
    return { kind: 'failed', message: messageOf(err), ...(typeof code === 'string' ? { code } : {}) }
  }
}

/** W6b: what a Return or automatic return says when the main checkout already left the branch: where the branch is now */
export function nothingToReturn(branch: string, at: { path: string } | undefined): string {
  return at ? `${branch} is already back in a worktree (${at.path}); nothing to return` : `the main checkout isn't on ${branch} any more; nothing to return`
}

/**
 * Return from primary (W6b): the branch the run holds the main checkout for goes back into a new worktree (the main
 * checkout back on its default branch); the run's subject is that worktree and it holds nothing. A main checkout no
 * longer on the branch has nothing to return: the step succeeds, drops the hold and follows the branch to the worktree
 * that has it (or none); a demote that failed keeps it (the automatic return tries again).
 * It acts on the hold, not on the subject's worktree.
 */
const returnFromPrimary: NodeHandler = {
  run: async (ctx) => {
    const held = ctx.run.primary
    if (!held) throw new StepError("this run doesn't have the main checkout")
    // 2c-2b: the main checkout it holds is a worker's: that worker must be there to give it back
    const problem = workerProblem(ctx.env, ctx.project.id, held.server)
    if (problem) throw new StepError(problem)
    const at = held.server ? { server: held.server } : {}
    ctx.signal?.throwIfAborted()
    const run = { id: ctx.run.id, projectId: ctx.project.id, ...(ctx.run.workerSessions ? { workerSessions: ctx.run.workerSessions } : {}) }
    ctx.primary?.demoting()
    const r = await giveBack(ctx.env, run, held, reasonOf(ctx), ctx.signal)
    // The main checkout already left the branch (the user returned it from a window, say): what Return is for is done,
    // so the step succeeds; the engine drops the hold and the run follows its branch
    if (r.kind === 'moved') return { port: 'next', inputs: { branch: held.branch }, holdGone: true, ...at }
    if (r.kind === 'failed') throw new StepError(r.message)
    return {
      port: 'next',
      inputs: { branch: held.branch },
      outputs: { worktreeId: r.worktreeId, notes: r.notes },
      subject: { repositoryId: held.repositoryId, worktreeId: r.worktreeId },
      primary: null,
      ...at
    }
  }
}

/** Stack slots: how often Start stack looks at its stack while it waits for it to run */
export const STACK_POLL_MS = 3_000

/**
 * Stack slots: waits `ms` on a real timer; rejects with the signal's reason when `signal` aborts (before or during the
 * wait). The real env's `sleep`, and Start stack's when its env has none
 */
export const realSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }, ms)
    const stop = (): void => {
      clearTimeout(t)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', stop, { once: true })
  })

/** Stack slots: the worktree's stack.status, through the env (its checks and the Windows refusal apply) */
async function stackStatusOf(ctx: NodeRunContext, worktreeId: string): Promise<StackStatus> {
  return (await ctx.env.call(ctx.project.id, 'stack.status', { worktreeId }, reasonOf(ctx))) as StackStatus
}

/** Stack slots: Start stack's outputs for a status (an empty URL when the stack has no port yet); `started`: this step started it */
function stackOutputs(s: StackStatus, started: boolean): Record<string, unknown> {
  const url = (label: string): string => stackUrls(s).find((u) => u.label === label)?.url ?? ''
  return { slug: s.slug ?? '', port: s.port ?? null, appUrl: url('App'), apiUrl: url('API'), state: stackState(s), started }
}

/**
 * Stack slots: looks at once, then every STACK_POLL_MS, until the stack runs; fails when it stops first (stack.sh up
 * ended) or after `limit` minutes. The step's signal stops the wait. 2c-2b: `server`, the worker the stack is on: a look
 * that fails while it is offline keeps polling (the step's offline note); a detach fails the step
 */
async function untilRunning(ctx: NodeRunContext, worktreeId: string, limit: number, started: boolean, server?: StepServer): Promise<StackStatus> {
  const deadline = ctx.env.now() + limit * 60_000
  const sleep = ctx.env.sleep ?? realSleep
  for (;;) {
    let s: StackStatus | undefined
    try {
      s = await stackStatusOf(ctx, worktreeId)
    } catch (err) {
      // 2c-2b: a worker that went offline: the stack may still be coming up there; keep looking, with the note
      const problem = workerProblem(ctx.env, ctx.project.id, server)
      if (!server || !problem) throw err
      if (ctx.env.workerState?.(ctx.project.id, server.id) === 'gone') throw new StepError(problem)
      ctx.stacks?.offline(true)
    }
    if (s) {
      // Only a worker's stack can have shown the note
      if (server) ctx.stacks?.offline(false)
      const state = stackState(s)
      if (state === 'running') return s
      if (state === 'stopped' || state === 'stopping') {
        throw new StepError("the stack stopped before it was running: see its log (the worktree's Stack tab, or read_stack_log)", stackOutputs(s, started))
      }
    }
    if (ctx.env.now() >= deadline) {
      const message = `the stack wasn't running within ${limit} ${limit === 1 ? 'minute' : 'minutes'}`
      throw s ? new StepError(message, stackOutputs(s, started)) : new StepError(message)
    }
    await sleep(STACK_POLL_MS, ctx.signal)
  }
}

/** Stack slots: the run's worktree, its branch (for the run's note) and its worker (2c-2b: absent on home), for the stack steps */
function stackWorktree(ctx: NodeRunContext): { worktreeId: string; branch: string; server?: StepServer } {
  const found = subjectWorktree(ctx.project, ctx.run.subject)
  if (!found) throw new StepError("this run's worktree is gone")
  const server = found.worktree.server ? { id: found.worktree.server.id, name: found.worktree.server.name } : undefined
  // 2c-2b: a worker known to be down gets nothing sent at the step's start; a step woken from its queue was in line, and
  // keeps its place (its calls fail while the worker is down)
  const problem = ctx.woken ? undefined : workerProblem(ctx.env, ctx.project.id, server)
  if (problem) throw new StepError(problem)
  return { worktreeId: found.worktree.id, branch: found.worktree.branch ?? found.worktree.name, ...(server ? { server } : {}) }
}

/**
 * Start stack (stack slots, PROTOCOL.md "Stack slots"): a stopped stack starts when this run's turn comes (its claim) and
 * the project has a free slot (stack.usage); otherwise the step waits (`stackSlot`) and the engine runs it again, with
 * `ctx.woken`, when it is first in line and a slot is free. The stack is recorded on the run before stack.up (unless Keep
 * running), so a run that ends, however it ends, stops it. A stack already starting or running succeeds at once (started
 * false, nothing recorded: the run didn't start it); one still stopping waits in line until it has stopped.
 */
const startStack: NodeHandler = {
  run: async (ctx) => {
    const c = ctx.node.config
    const { worktreeId, branch, server } = stackWorktree(ctx)
    // 2c-2b: the step's record names the worker (StepRecord.server), waiting or done
    const at = server ? { server } : {}
    const status = await stackStatusOf(ctx, worktreeId)
    if (!status.available) throw new StepError('the worktree has no docker/stack/stack.sh')
    // 2c-2b: a stack whose left run-end stop isn't done yet is as good as stopping (it is about to be taken down)
    const state = ctx.stacks?.stopLeft(worktreeId, server?.id) ? 'stopping' : stackState(status)
    const starter = c.starter === true
    const inputs = { worktreeId, starter }
    // A stack still stopping starts once it has stopped
    const started = state === 'stopped' || state === 'stopping'
    if (started) {
      if (!ctx.stacks) throw new StepError("this server can't start dev stacks from a workflow")
      // Its place in line is the step's own start, as Promote's
      const step = ctx.run.steps?.at(-1)
      const queuedAt = ctx.woken?.queuedAt ?? (step?.nodeId === ctx.node.id ? step.startedAt : undefined) ?? ctx.env.now()
      const timeoutAt = ctx.woken?.timeoutAt ?? queuedAt + minutes(c.timeoutMinutes, 60) * 60_000
      const wait: NodeResult = { wait: { kind: 'stackSlot', queuedAt, timeoutAt, ...(server ? { server: server.id } : {}) }, inputs, ...at }
      // Still stopping: the step waits in line without taking a turn; its stop ending (the run-end stop's look, or the
      // poll) runs it again
      if (state === 'stopping') return wait
      if (!ctx.stacks.claim(queuedAt, server?.id)) return wait
      // A look that fails is "no slot": the step waits (the queue's own looks log the failure). 2c-2b: the worker's own
      // stacks, against home's limit
      const usage = (await ctx.env.call(ctx.project.id, 'stack.usage', server ? { server: server.id } : {}, reasonOf(ctx)).catch(() => null)) as StackUsage | null
      if (!usage || !stackSlotFree(usage)) return wait
      // Cancelled while it looked: nothing was started. Nothing may come between this check and the stack.up's start
      ctx.signal?.throwIfAborted()
      ctx.stacks.starting()
      if (c.keepRunning !== true) ctx.stacks.record({ worktreeId, branch, at: ctx.env.now(), ...at })
      try {
        await ctx.env.call(ctx.project.id, 'stack.up', { worktreeId, starter }, reasonOf(ctx))
      } finally {
        // The stack counts as starting now: the next run in line may look
        ctx.stacks.release(server?.id)
      }
    }
    const final = c.waitUntilRunning === false ? await stackStatusOf(ctx, worktreeId) : await untilRunning(ctx, worktreeId, minutes(c.runningTimeoutMinutes, 30), started, server)
    // Not waiting until it runs: a stack this step started that is stopped already (stack.sh up exited at once) failed
    if (started && stackState(final) === 'stopped') {
      throw new StepError("the stack stopped before it was running: see its log (the worktree's Stack tab, or read_stack_log)", stackOutputs(final, started))
    }
    return { port: 'next', inputs, outputs: stackOutputs(final, started), ...at }
  },
  // The engine wakes a waiting Start stack by running it again (above); only its time limit (or, 2c-2b, its worker's detach) resumes it
  resume: (ctx, event) => {
    if (event.kind === 'workerGone') throw new StepError(`${event.name} is no longer attached to this project`)
    if (event.kind === 'timeout') {
      const n = minutes(ctx.node.config.timeoutMinutes, 60)
      throw new StepError(`no dev stack slot was free within ${n} ${n === 1 ? 'minute' : 'minutes'}`)
    }
    throw new StepError('the stack step was resumed without its turn')
  }
}

/**
 * Stop stack (stack slots): stack.sh down for the run's worktree (its database stays); its slot is free and the run won't
 * stop it again. A stack already stopping succeeds without stack.down (wasRunning true)
 */
const stopStack: NodeHandler = {
  run: async (ctx) => {
    const { worktreeId, server } = stackWorktree(ctx)
    const status = await stackStatusOf(ctx, worktreeId)
    if (!status.available) throw new StepError('the worktree has no docker/stack/stack.sh')
    const state = stackState(status)
    const wasRunning = state !== 'stopped'
    // A stack already stopping is as good as stopped (stack.down would refuse it)
    if (state === 'starting' || state === 'running') {
      const code = await ctx.env.call(ctx.project.id, 'stack.down', { worktreeId }, reasonOf(ctx))
      if (code !== 0) throw new StepError(`stack.sh down exited with code ${String(code)}: see the stack's log`, { wasRunning })
    }
    ctx.stacks?.forget(worktreeId, server?.id)
    return { port: 'next', inputs: { worktreeId }, outputs: { wasRunning }, ...(server ? { server } : {}) }
  }
}

/**
 * A Decide step (W2a, PROTOCOL.md "The Decide step"): renders the question and context, builds the
 * state, asks Jev or the agent (auto: Jev while it has a key, falling back to the agent once when
 * the call fails), and leaves by the answer's port, or by `low_confidence` when the confidence is
 * under the threshold and that port is wired. A failure keeps the decision record so far on the step.
 */
async function decide(ctx: NodeRunContext): Promise<NodeResult> {
  const c = ctx.node.config
  const keys = decideKeys(c)
  const question = nonEmpty(renderTemplate(str(c.question), ctx.values).trim(), 'Question')
  const context = str(c.context) ? renderTemplate(str(c.context), ctx.values).trim() : ''
  const paths = Array.isArray(c.state) ? c.state.filter((p): p is string => typeof p === 'string') : []
  const state = decideStateOf(paths, ctx.values, context)
  const inputs = { question, ...(context ? { context } : {}) }
  const threshold = typeof c.threshold === 'number' && Number.isFinite(c.threshold) ? c.threshold : DECIDE_DEFAULT_THRESHOLD
  const wired = (port: string): boolean => ctx.run.snapshot?.edges.some((e) => e.from.node === ctx.node.id && e.from.port === port) ?? false
  const status = ctx.env.decide.status(ctx.project.id)
  const pick = resolveDecideProvider(c, status)

  const leave = (answer: DecideAnswer, provider: 'jev' | 'agent', record: (lowConfidence: boolean) => DecisionRecord): NodeResult => {
    const low = answer.confidence < threshold
    return {
      port: low && wired('low_confidence') ? 'low_confidence' : answer.answer,
      inputs,
      outputs: { answer: answer.answer, confidence: answer.confidence, reason: answer.reason, provider },
      decision: record(low)
    }
  }

  const askAgent = async (agentId: string, fellBack?: DecisionRecord['fellBack']): Promise<NodeResult> => {
    const record = (lowConfidence: boolean): DecisionRecord => ({ provider: 'agent', agent: agentId, ...(fellBack ? { fellBack } : {}), lowConfidence, state })
    // After Auto fell back, the step's error also says why Jev was not used
    const why = (message: string): string => (fellBack ? afterJevFailed(message, fellBack.error) : message)
    if (!status.agents.includes(agentId)) throw new StepError(why(`${agentId} can't answer decisions`), undefined, record(false))
    // 2c-2a: a worker's worktree is on another machine: the agent runs on home (its agents and login) in a temp folder,
    // as with no worktree. Its tools are off (`--tools ''`), so the folder only matters as the process's cwd
    const at = subjectWorktree(ctx.project, ctx.run.subject)?.worktree
    const cwd = at && !at.server ? at.path : null
    const prompt = agentPrompt(c, question, state)
    let reply: ReturnType<typeof parseAgentReply>
    try {
      reply = parseAgentReply(await ctx.env.decide.agent(ctx.project.id, agentId, prompt, cwd, ctx.signal), keys)
      // One more ask, saying what was wrong; never after a stop
      if (!reply.ok && !ctx.signal?.aborted) reply = parseAgentReply(await ctx.env.decide.agent(ctx.project.id, agentId, agentRetryPrompt(prompt, reply.problem), cwd, ctx.signal), keys)
    } catch (err) {
      throw new StepError(why(messageOf(err)), undefined, record(false))
    }
    if (!reply.ok) {
      if (wired('low_confidence')) return { port: 'low_confidence', inputs, outputs: { answer: null, confidence: 0, reason: reply.problem, provider: 'agent' }, decision: record(true) }
      throw new StepError(why(`the agent gave no valid answer: ${reply.problem}`), undefined, record(false))
    }
    return leave(reply.answer, 'agent', record)
  }

  if (pick.provider === 'agent') return askAgent(pick.agent ?? DEFAULT_AGENT_ID)
  const jevRecord = { provider: 'jev', lowConfidence: false, state } as const satisfies DecisionRecord
  if (!status.jev) throw new StepError(JEV_NEEDS_KEY, undefined, jevRecord)
  let answer: DecideAnswer
  let usage: { inputTokens: number; outputTokens: number }
  try {
    const reply = await ctx.env.decide.jev(ctx.project.id, { state, question: jevQuestion(c, question) }, ctx.signal)
    answer = fromJev(c, reply.answer)
    usage = reply.usage
  } catch (err) {
    // A stopped run never asks again; only auto falls back, once
    if (ctx.signal?.aborted || pick.agent === null) throw new StepError(`Jev: ${messageOf(err)}`, undefined, jevRecord)
    return askAgent(pick.agent, { from: 'jev', error: messageOf(err) })
  }
  return leave(answer, 'jev', (low) => ({ provider: 'jev', ...(answer.probabilities ? { probabilities: answer.probabilities } : {}), usage, lowConfidence: low, state }))
}

/** Why a Run workflow step with Wait refuses to start while its run holds a main checkout (the child's Promote would wait on its parent) */
export const RUN_WORKFLOW_HELD = "Return from primary first: the workflow it starts can't promote while this run holds the main checkout"

/**
 * Run workflow (PROTOCOL.md "Run workflow"): the target is read when the step runs (a gone one fails it), its inputs
 * rendered and read by their types, and the engine starts its run on this run's worktree (its concurrency, chain guard
 * and checks apply; a refusal fails the step). Without wait: next at once (started, or queued). With wait: a `run` wait
 * the engine settles when the child ends; a time limit that runs out fails the step (timedOut)
 */
const runWorkflow: NodeHandler = {
  run: async (ctx) => {
    const c = ctx.node.config
    const workflowId = str(c.workflowId)
    const target = (ctx.project.workflows ?? []).find((w) => w.id === workflowId)
    if (!target) throw new StepError("the workflow it starts isn't in this project any more")
    if (c.wait === true && ctx.run.primary) throw new StepError(RUN_WORKFLOW_HELD)
    if (!ctx.subruns) throw new StepError("this step can't start a workflow here")
    let inputs: Record<string, unknown>
    try {
      inputs = childInputs(target.inputs, c.inputs, (t) => renderTemplate(t, ctx.values))
    } catch (err) {
      throw new StepError(messageOf(err))
    }
    let child: Pick<WorkflowRun, 'id' | 'status'>
    try {
      child = ctx.subruns.start(workflowId, inputs)
    } catch (err) {
      throw new StepError(`couldn't start ${target.name}: ${messageOf(err)}`)
    }
    const stepInputs = { workflowId, workflowName: target.name, inputs }
    const outputs = { runId: child.id, status: child.status === 'queued' ? 'queued' : 'started', error: null }
    if (c.wait !== true) return { port: 'next', inputs: stepInputs, outputs }
    const timeoutAt = ctx.env.now() + minutes(c.timeoutMinutes, 60) * 60_000
    return { wait: { kind: 'run', runId: child.id, timeoutAt }, inputs: stepInputs, outputs }
  },
  resume: (ctx, event) => {
    const prev = ctx.run.steps?.findLast((s) => s.nodeId === ctx.node.id)?.outputs
    const runId = typeof prev?.runId === 'string' ? prev.runId : null
    if (event.kind === 'timeout') {
      const n = minutes(ctx.node.config.timeoutMinutes, 60)
      throw new StepError(`the workflow run didn't finish within ${n} ${n === 1 ? 'minute' : 'minutes'}`, { runId, status: 'timedOut', error: null })
    }
    if (event.kind !== 'run') throw new StepError('internal error: Run workflow resumed by something else')
    if (event.status === 'gone') throw new StepError('the workflow run it started is gone', { runId, status: 'failed', error: null })
    return { port: 'next', outputs: { runId, status: event.status, error: event.error ?? null } }
  }
}

/** A Create worktree step's folder: the branch's last part; a bare number (pr/8) or none keeps the whole branch, / as - */
export function worktreeFolderName(branch: string): string {
  const leaf = branch.split('/').filter(Boolean).at(-1) ?? ''
  return leaf === '' || /^\d+$/.test(leaf) ? branch.replace(/\/+/g, '-') : leaf
}

/**
 * Close sessions: closes every session the `from` steps used in this run, across all their passes (a record's `sessionId`,
 * and Start agents' agents), each once, in record order. Only sessions this run started are closed (their context names
 * the run): one an earlier step only used (a Global tab the user opened, sent a quick button or a finding) is left open.
 * One no longer in the project is skipped (as is one the close itself finds gone: NOT_FOUND); a busy one is closed too. A
 * close that fails otherwise fails the step, `closed` counting those before it
 */
const closeSessions: NodeHandler = {
  run: async (ctx) => {
    const from = idList(ctx.node.config.from)
    const ids: string[] = []
    for (const s of ctx.run.steps ?? []) {
      if (!from.includes(s.nodeId)) continue
      for (const id of [s.sessionId, ...agentSessionsOf(s.outputs).map((a) => a.sessionId)]) if (id && !ids.includes(id)) ids.push(id)
    }
    let closed = 0
    for (const id of ids) {
      const found = findSession(ctx.project, id)
      const context = found?.session.context
      // A worker's session has no context here: the run's own record (workerSessions) says it started it
      const mine = (context?.kind === 'workflow' && context.runId === ctx.run.id) || ctx.run.workerSessions?.[id] !== undefined
      if (!found || !mine) continue
      try {
        await ctx.env.call(ctx.project.id, 'session.close', { sessionId: id }, reasonOf(ctx))
      } catch (err) {
        // Closed meanwhile (by the user, or its agent exited and it was removed): nothing left to close
        if ((err as { code?: unknown } | null)?.code === 'NOT_FOUND') continue
        throw new StepError(`couldn't close ${found.session.title || id}: ${messageOf(err)}`, { closed })
      }
      closed++
    }
    return { port: 'next', inputs: { from }, outputs: { closed } }
  }
}

/** 2c-1: a server id from worktree.create's answer as a step's server (the project's workers list names it); home: undefined */
function workerNamed(ctx: NodeRunContext, id: string): StepServer | undefined {
  if (id === 'home') return undefined
  const w = (ctx.project.workers ?? []).find((x) => x.id === id)
  return { id, name: w?.name ?? id }
}

/**
 * 2c-2b: why a step that acts on a worker can't start now: "<name> is offline", "<name> is no longer attached to this
 * project", or undefined (home's row, or the worker is online; an env without workerState can't tell: undefined)
 */
export function workerProblem(env: WorkflowEnv, projectId: string, server: StepServer | undefined): string | undefined {
  if (!server) return undefined
  const state = env.workerState?.(projectId, server.id)
  if (state === 'offline') return `${server.name} is offline`
  if (state === 'gone') return `${server.name} is no longer attached to this project`
  return undefined
}

/**
 * 2c-2a: Run command on a worker's worktree runs there (env.workerShell). A worker known to be down gets nothing sent;
 * any failure of the call is the step's, with its message
 */
async function shellOnWorker(ctx: NodeRunContext, worktreeId: string, server: StepServer, command: string, timeoutMs: number, env: Record<string, string>): Promise<ShellOutcome> {
  if (!ctx.env.workerShell) throw new StepError(`this server can't run commands on ${server.name}`)
  const problem = workerProblem(ctx.env, ctx.project.id, server)
  if (problem) throw new StepError(problem)
  try {
    return await ctx.env.workerShell({ projectId: ctx.project.id, worktreeId, workerName: server.name, command, timeoutMs, env, ...(ctx.signal ? { signal: ctx.signal } : {}) })
  } catch (err) {
    throw new StepError(messageOf(err))
  }
}

export const NODE_HANDLERS: Record<NodeKind, NodeHandler> = {
  'trigger.manual': { run: next },
  // W3a: an event trigger only starts the run; its event's fields are the run's trigger values
  'trigger.schedule': { run: next },
  'trigger.pr': { run: next },
  'trigger.task': { run: next },
  'trigger.ticket': { run: next },
  'logic.end': { run: async () => ({ port: '' }) },
  'logic.if': {
    run: async (ctx) => ({ port: evalExpr(str(ctx.node.config.condition), ctx.values) === true ? 'true' : 'false' })
  },
  'logic.wait': {
    run: async (ctx) => ({ wait: { kind: 'time', at: ctx.env.now() + minutes(ctx.node.config.minutes, 1) * 60_000 } })
  },
  // W8 (PROTOCOL.md "Create worktree"): a branch a worktree is on is used as it is; a local or remote branch is checked
  // out; only a branch nobody has is created. source 'pr': the PR's head branch (pr/<n> when the provider gives none), then
  // the PR is linked to it
  'action.createWorktree': {
    run: async (ctx) => {
      const c = ctx.node.config
      const repositoryId = str(c.repositoryId)
      // 2c-1: where a new worktree goes. Empty is home (saved steps unchanged); Needs labels with no server (or home) is auto
      const requires = Array.isArray(c.requires) && c.requires.length > 0 ? (c.requires as string[]) : undefined
      const server = str(c.server) === '' || str(c.server) === 'home' ? (requires ? 'auto' : 'home') : str(c.server)
      const target = server === 'home' ? {} : { server, ...(requires ? { requires } : {}) }
      // A repository gone from the project: worktree.create says so. 2c-1: the combined view, so worker rows count too
      const worktrees = ctx.project.repositories.find((r) => r.id === repositoryId)?.worktrees ?? []
      const onBranch = (branch: string) => worktrees.find((w) => !w.missing && w.branch === branch)
      // git still has the branch checked out in a worktree Trek marks missing: worktree.create would fail with git's raw message
      const checkMissing = (branch: string): void => {
        const gone = worktrees.find((w) => w.missing && w.branch === branch)
        if (gone) throw new StepError(`${branch} is checked out in a worktree that is missing (${gone.path}): restore it or remove it in Trek first`)
      }
      const reason = reasonOf(ctx)
      // The folder is named for the branch's last part (feature/eng-3150-tester → eng-3150-tester). 2c-1: the answer's server
      // is the id of the server it went to ('home' when absent)
      const create = async (params: { branch: string } & Record<string, unknown>): Promise<{ worktreeId: string; server: string }> => {
        const r = (await ctx.env.call(ctx.project.id, 'worktree.create', { repoId: repositoryId, ...params, ...target, name: worktreeFolderName(params.branch) }, reason)) as { worktreeId: string; server?: string }
        return { worktreeId: r.worktreeId, server: r.server ?? 'home' }
      }
      const done = (worktreeId: string, branch: string, created: boolean, used: string, pr: string | null, input: Record<string, unknown>, at: string, where: StepServer | undefined): NodeResult => ({
        port: 'next', inputs: { repositoryId, ...input, used, ...(server !== 'home' ? { server } : {}) },
        outputs: { worktreeId, branch, created, pr, server: at }, subject: { repositoryId, worktreeId }, ...(where ? { server: where } : {})
      })
      if (createWorktreeSource(c) === 'pr') {
        const text = nonEmpty(renderTemplate(str(c.pr), ctx.values).trim(), 'Pull request')
        // 2c-1: pr.resolve and branch.setPr stay on home on any target: they are branch data, keyed by repository and branch
        // 2c-2a: the create goes to the target; home's hub resolves the PR's ref for a worker (fromPrRef)
        const pr = (await ctx.env.call(ctx.project.id, 'pr.resolve', { repoId: repositoryId, input: text }, reason)) as { url: string; number: number; headBranch: string | null }
        const branch = pr.headBranch ?? `pr/${pr.number}`
        const found = onBranch(branch)
        if (!found) checkMissing(branch)
        const made = found ? { worktreeId: found.id, server: found.server?.id ?? 'home' } : await create({ branch, createBranch: false, fromPr: pr.number, prUrl: pr.url })
        // If linking fails (or the server stops) after the worktree was made, the run fails without making it the subject;
        // a re-run reuses it (created false)
        await ctx.env.call(ctx.project.id, 'branch.setPr', { repoId: repositoryId, branch, pr: pr.url }, reason)
        return done(made.worktreeId, branch, !found, found ? 'worktree' : 'pr', pr.url, { pr: text }, made.server, found ? onWorktreeServer(found).server : workerNamed(ctx, made.server))
      }
      const branch = nonEmpty(renderTemplate(str(c.branch), ctx.values).trim(), 'Branch')
      const found = onBranch(branch)
      if (found) return done(found.id, branch, false, 'worktree', null, { branch }, found.server?.id ?? 'home', onWorktreeServer(found).server)
      checkMissing(branch)
      if (server !== 'home') {
        // 2c-1: the owning server knows the branch (worktree.create fetches there); home's git is not asked. The existing
        // branch first, then a new one when that server has no such branch
        let made: { worktreeId: string; server: string }
        let used = 'existing'
        try {
          made = await create({ branch, createBranch: false })
        } catch (err) {
          if ((err as { code?: string }).code !== 'GIT_ERROR' || !/no branch named /.test(messageOf(err))) throw err
          made = await create({ branch, createBranch: true })
          used = 'new'
        }
        return done(made.worktreeId, branch, true, used, null, { branch }, made.server, workerNamed(ctx, made.server))
      }
      const state = await ctx.env.branchState(ctx.project.id, repositoryId, branch)
      const made = await create({ branch, createBranch: state === 'none' })
      return done(made.worktreeId, branch, true, state === 'none' ? 'new' : state, null, { branch }, made.server, workerNamed(ctx, made.server))
    }
  },
  'action.startAgent': {
    run: async (ctx) => {
      const c = ctx.node.config
      // W6a: the session type and stand-ins (prepareAgent)
      const agent = prepareAgent(ctx, { sessionTypeId: c.sessionTypeId, prompt: str(c.prompt), title: str(c.title), ...(c.llm !== undefined ? { llm: c.llm } : {}) }, `${ctx.run.workflowName} · ${ctx.node.id}`)
      // W6a: where 'global' starts a Global tab even when the run has a worktree
      const global = c.where === 'global'
      const found = global ? undefined : subjectWorktree(ctx.project, ctx.run.subject)
      if (!global && (ctx.run.subject || lostWorktree(ctx.run)) && !found) throw new StepError("this run's worktree is gone")
      // Reuse: on a later pass, the session the last pass started takes the prompt if it can (one that ended: a fresh one)
      const prev = c.reuse === true ? lastSession(ctx) : undefined
      const state = prev ? reuseState(ctx, prev, found ? found.worktree.id : null) : 'fresh'
      if (state === 'busy') throw new StepError('the agent is still working on its last pass')
      if (state === 'reuse' && prev) {
        const text = reusedPrompt(ctx, agent, 'the agent')
        try {
          await ctx.env.call(ctx.project.id, 'session.sendPrompt', { sessionId: prev, text }, reasonOf(ctx))
        } catch (err) {
          throw new StepError(`couldn't prompt the agent: ${messageOf(err)}`)
        }
        return { ...sessionStep(ctx, prev, { ...agent.got, prompt: text, ...(global ? { where: 'global' } : {}), reused: true }, true), ...onWorktreeServer(found?.worktree) }
      }
      const s = await startPrepared(ctx, found ? found.worktree.id : null, agent)
      // What the session got: the type's first message and name stand in for an empty prompt and title (as the manager does)
      const inputs = { ...agent.got, ...(global ? { where: 'global' } : {}) }
      return { ...sessionStep(ctx, s.sessionId, inputs, false), ...onWorkers([s]) }
    },
    resume: resumeSessionStep
  },
  // W7a
  'action.startAgents': startAgents,
  // W7b
  'action.workFindings': workFindings,
  // Close sessions
  'action.closeSessions': closeSessions,
  'action.sendPrompt': {
    run: async (ctx) => {
      const c = ctx.node.config
      const { sessionId, agent } = sessionOfStep(ctx, str(c.from), str(c.agent))
      const prompt = renderTemplate(str(c.prompt), ctx.values)
      // W7a: the agent of a Start agents step it prompted
      const inputs = { prompt, ...(agent !== undefined ? { agent } : {}) }
      await ctx.env.call(ctx.project.id, 'session.sendPrompt', { sessionId, text: prompt }, reasonOf(ctx))
      if (c.wait !== true) return { port: 'next', inputs, sessionId, outputs: { status: 'started' } }
      return { wait: { kind: 'session', sessionId, timeoutAt: ctx.env.now() + minutes(c.timeoutMinutes, 60) * 60_000, needsBusy: true }, inputs, sessionId }
    },
    resume: (ctx, event) => {
      const mins = minutes(ctx.node.config.timeoutMinutes, 60)
      if (event.kind === 'timeout') throw new StepError(`the agent did not finish within ${mins} minutes`, { status: 'timeout' })
      return { port: 'next', outputs: { status: event.kind === 'session' ? event.status : 'done' } }
    }
  },
  // The step owns the command's process group: background jobs (`cmd &`) are killed when sh exits (POSIX; on Windows only on timeout or stop), so
  // nothing outlives the step; a long-running server belongs in the worktree's stack, not a step.
  // Values reach the command as data (environment variables), never as shell text. Where the command itself evaluates its
  // arguments, that is the author's choice: an integer variable (`declare -i`) or an interpreter argument (`sh -c`, `python -c`) or a command that hands them to another shell (`ssh host …`, `su -c`, `xargs sh -c`, `find -exec sh -c`) evaluates them.
  'action.shell': {
    run: async (ctx) => {
      const found = subjectWorktree(ctx.project, ctx.run.subject)
      if (!found) throw new StepError('this run has no worktree (or its worktree is gone)')
      // Values are passed as environment variables and only placed where the shell treats them as plain text; holes in contexts where the shell could evaluate them are refused (renderShellCommand)
      const { command, env } = renderShellCommand(str(ctx.node.config.command), ctx.values)
      const mins = minutes(ctx.node.config.timeoutMinutes, 10)
      // 2c-2a: a worker's worktree: the command runs on that worker, in its path there; rendered here, on home
      const server = found.worktree.server
      const r = server
        ? await shellOnWorker(ctx, found.worktree.id, server, command, mins * 60_000, env)
        : await ctx.env.shell(command, found.worktree.path, mins * 60_000, env, ctx.signal)
      const outputs = { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
      if (r.stopped) throw new StepError('the command was stopped', outputs)
      if (r.timedOut) throw new StepError(`the command did not finish within ${mins} minutes`, outputs)
      if (r.exitCode !== 0) throw new StepError(`the command exited with ${r.exitCode}`, outputs)
      return { port: 'next', inputs: { command }, outputs, ...onWorktreeServer(found.worktree) }
    }
  },
  'action.setTag': {
    run: async (ctx) => {
      const { repoId, branch } = branchOf(ctx)
      const tag = typeof ctx.node.config.tag === 'string' ? ctx.node.config.tag : null
      await ctx.env.call(ctx.project.id, 'branch.setTag', { repoId, branch, tag }, reasonOf(ctx))
      return { port: 'next', inputs: { tag } }
    }
  },
  'action.setNote': {
    run: async (ctx) => {
      const { repoId, branch, note: before } = branchOf(ctx)
      const text = renderTemplate(str(ctx.node.config.note), ctx.values)
      const note = ctx.node.config.mode === 'append' && before ? `${before}\n\n${text}` : text
      await ctx.env.call(ctx.project.id, 'branch.setNote', { repoId, branch, note, ...(ctx.node.config.mode === 'append' ? { expected: before ?? null } : {}) }, reasonOf(ctx))
      return { port: 'next', inputs: { note } }
    }
  },
  'action.setTicket': {
    run: async (ctx) => {
      const { repoId, branch } = branchOf(ctx)
      const ticket = ctx.env.parseTicket(ctx.project.id, nonEmpty(renderTemplate(str(ctx.node.config.ticket), ctx.values).trim(), 'Ticket'))
      await ctx.env.call(ctx.project.id, 'branch.setTicket', { repoId, branch, ticket }, reasonOf(ctx))
      return { port: 'next', inputs: { ticket } }
    }
  },
  'action.linkPr': {
    run: async (ctx) => {
      const { repoId, branch } = branchOf(ctx)
      const url = ctx.env.pullRequestUrl(ctx.project.id, repoId, nonEmpty(renderTemplate(str(ctx.node.config.url), ctx.values).trim(), 'Pull request link'))
      await ctx.env.call(ctx.project.id, 'branch.setPr', { repoId, branch, pr: url }, reasonOf(ctx))
      if (ctx.node.config.watch === true) await ctx.env.call(ctx.project.id, 'branch.setPrWatch', { repoId, branch, watch: true }, reasonOf(ctx))
      return { port: 'next', inputs: { url, watch: ctx.node.config.watch === true } }
    }
  },
  // Read ticket: the ticket the template names, read now through its provider (no worktree, no run cache: a loop sees it
  // anew); the read's failure is the step's, a cancel stays a cancel
  'action.readTicket': {
    run: async (ctx) => {
      const ticket = ctx.env.parseTicket(ctx.project.id, nonEmpty(renderTemplate(str(ctx.node.config.ticket), ctx.values).trim(), 'Ticket'))
      const read = ctx.env.reads?.ticket
      if (!read) throw new StepError(CANT_READ)
      const details = await read(ctx.project.id, ticket, ctx.signal)
      return { port: 'next', inputs: { ticket }, outputs: { ...details, id: ticket } }
    }
  },
  'action.setTicketStatus': setTicketStatus,
  'action.setTicketAssignee': setTicketAssignee,
  'action.commentOnPr': commentOnPr,
  'action.quickButton': runQuickButton,
  'action.customTags': customTags,
  'action.speak': speakHandler(),
  'action.promote': promoteStep,
  'action.runWorkflow': runWorkflow,
  'action.returnFromPrimary': returnFromPrimary,
  'action.startStack': startStack,
  'action.stopStack': stopStack,
  'decide.ask': { run: decide },
  'decide.request': requestDecision
}
