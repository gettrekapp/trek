// The workflow run engine (PROTOCOL.md, "Workflows"): walks a run's graph snapshot one node at a
// time, persisting the run after every change. Waiting steps (an agent, a delay) park the run;
// session events and timers resume it. One loop per run; runs are independent. Nothing a handler
// or the store throws escapes: a step fails, or the run fails with an internal error.
import type { Project } from '../../../src/shared/model/types'
import type { Finding, FindingInput, NodeKind, PendingWorkflowDecision, PrimaryBlock, RunBy, RunCaller, RunParent, RunPrimary, RunStack, RunSubject, RunTrigger, RunTriggerFields, StepRecord, StepServer, WaitCondition, WorkflowNode, WorkflowRun, WorkflowRunSummary } from '../../../src/shared/model/workflows.ts'
import { MAX_RUN_CHAIN, MAX_RUN_FINDINGS, MAX_RUN_INPUT_TEXT, MAX_RUN_NOTE, MAX_RUN_NOTES, MAX_RUN_STEPS, MAX_TRIGGER_PROBLEM } from '../../../src/shared/model/workflows.ts'
import { NODE_DEFS, portsOf, ticketScopeOf, triggerNeedsWorktree } from '../../../src/shared/workflows/registry.ts'
import { validateWorkflow } from '../../../src/shared/workflows/validate.ts'
import { codedError } from '../errors.ts'
import type { HistoryStore } from '../history/store.ts'
import type { ProjectState } from '../projects/state.ts'
import { findWorkflow } from './model.ts'
import { CANT_READ, NODE_HANDLERS, giveBack, messageOf, minutes, nothingToReturn, runReason, type NodeHandler, type NodeResult, type NodeRunContext, type PrimaryTurn, type StackSlots, type WaitEvent, type WorkflowEnv } from './nodes.ts'
import { isActive, type WorkflowRunStore } from './runStore.ts'
import { linkedOf, runValues, subjectWorktree, type RemoteValues } from './values.ts'
import { remoteReads } from '../../../src/shared/workflows/reads.ts'
import { agentSessionsOf, shownRunStatus } from '../../../src/shared/workflows/runs.ts'
import { recordWorkflowRun } from './history.ts'
import type { PrRemote, TicketRead } from '../../../src/shared/workflows/reads.ts'
import { GATE_REST, GATE_STOP, gateWait, isGated, isGateWait } from '../../../src/shared/workflows/stepGate.ts'
import { stackSlotFree, stackState, type StackUsage } from '../../../src/shared/stacks.ts'
import type { StackStatus } from '../../../src/shared/types'

export interface EngineTimers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

export interface EngineDeps {
  projects: ProjectState
  runs: WorkflowRunStore
  env: WorkflowEnv
  /** Default NODE_HANDLERS; tests pass fakes */
  handlers?: Record<NodeKind, NodeHandler>
  history?: HistoryStore
  log?: (message: string) => void
  /** Run ids; default the project state's */
  newId?: () => string
  /** Timers for Wait and timeouts; tests pass a fake */
  timers?: EngineTimers
  /** A project's pendingDecisions changed (the attention topic lists them); server.ts republishes attention */
  onDecisionsChange?: () => void
  /**
   * 2c-1: the project as the engine and its steps read it: home's rows plus worker rows (WorkerHub.decoratedFor).
   * Absent: the saved project. Writes always go to `projects`
   */
  view?: (projectId: string) => Project
}

export interface StartRequest {
  subject: RunSubject | null
  inputs: unknown
  /** Who started it: a hand run's caller, or the event's source (W3a) */
  by: RunBy
  /**
   * The event's fields (W3a): absent for a hand run of Run by hand; an event's (the trigger router's)
   * or a hand run's test event for the other triggers. Its kind must be the workflow's trigger's.
   * Only its kind is checked here: callers pass `checkTestTrigger`'s output (a hand run) or the router's
   * `startOf` (an event), never a client's fields as they came. The run stores a copy.
   */
  trigger?: RunTriggerFields
  /** W4a: the MCP call that started it (its session and reason); the run keeps a copy */
  startedBy?: RunCaller
  /** Approve each step for this run; absent = the workflow's settings.stepApproval */
  stepApproval?: boolean
  /** Run workflow: the run and step that started it (`by` is then `workflow`); the run keeps a copy */
  startedByRun?: RunParent
}

type SessionEnd = 'done' | 'complete' | 'exited'
const SETTLED: ReadonlySet<string> = new Set<SessionEnd>(['done', 'complete', 'exited'])
/** Statuses that show a session took up a prompt: a needsBusy wait resumes only on a settle after one */
const BUSY: ReadonlySet<string> = new Set(['working', 'attention'])
/**
 * W8: whether a status settles a wait: exited; complete (the user marked the work finished), even with a decision open;
 * done only with no open decision (an agent waiting on the user isn't finished)
 */
const settles = (status: string, decision: boolean): boolean => status === 'exited' || status === 'complete' || (status === 'done' && !decision)
/**
 * W7a: whether a `sessions` wait counts this session as settled: gone, exited, no agent runs it (stopped, or not resumed
 * since a restart), or settled (see `settles`). W8: one in `busyNeeded` (its decision answered: a new turn to come)
 * only when gone, exited or no agent runs it
 */
const sessionEnded = (found: { status: string; running: boolean; decision?: boolean } | undefined, busyNeeded = false): boolean =>
  !found || found.status === 'exited' || !found.running || (!busyNeeded && settles(found.status, found.decision === true))
const MAX_TIMER_MS = 2 ** 31 - 1
/** W5: a run reuses its ticket or PR read for this long */
export const READ_CACHE_MS = 30_000
/**
 * W6b: how often runs waiting in a queue look again: for a main checkout (besides worktree changes), or, stack slots, for
 * a free dev stack slot (besides the run-end stops and Stop stack steps that free one)
 */
export const QUEUE_POLL_MS = 10_000
const bad = (m: string): Error => codedError('BAD_REQUEST', m)

const realTimers: EngineTimers = {
  set: (fn, ms) => setTimeout(fn, Math.min(Math.max(0, ms), MAX_TIMER_MS)),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

/**
 * 2c-2b: run-end work a worker was offline for (spec §4): tried once when it is back, dropped with a note when it is
 * detached; in memory only (a home restart loses it)
 */
type PendingWork =
  | { kind: 'stop'; runId: string; stack: RunStack & { server: StepServer } }
  | { kind: 'return'; runId: string; held: RunPrimary & { server: StepServer }; workerSessions?: WorkflowRun['workerSessions'] }

export class WorkflowEngine {
  private readonly deps: EngineDeps
  private readonly handlers: Record<NodeKind, NodeHandler>
  private readonly timers: EngineTimers
  private readonly log: (m: string) => void
  private readonly newId: () => string
  /** runId → its armed timer */
  private readonly armed = new Map<string, unknown>()
  /** runId → callers of settled() */
  private readonly waiters = new Map<string, ((r: WorkflowRun) => void)[]>()
  /** runIds with a loop going */
  private readonly moving = new Set<string>()
  /** runIds resumed while their loop was still winding down: kicked again when it has */
  private readonly again = new Set<string>()
  /** runId → the step running now, aborted when the run ends, the engine stops or its project goes (a shell step's command is killed) */
  private readonly stepping = new Map<string, { projectId: string; controller: AbortController }>()
  /** runId → its last ticket and PR reads (W5): reused for READ_CACHE_MS, dropped when the run ends */
  private readonly readCache = new Map<string, ReadCache>()
  /**
   * W6b: a queue's key (`projectId\nrepositoryId\n<server>`, a server's main checkout, 2c-2b; stack slots: `projectId\n#stacks\n<server>`, a
   * server's dev stack slots in the project, 2c-2b) → the run taking a turn at it now (claimed it in this step; released when the step ends, or, a
   * Start stack's, once its stack.up returns)
   */
  private readonly taking = new Map<string, string>()
  /** W6b: keys whose waiting runs are being looked at now, and keys to look at again once that is done */
  private readonly checking = new Set<string>()
  private readonly recheck = new Set<string>()
  /** W6b: runIds woken from a queue wait (primary; stack slots: stackSlot): their next loop runs that Promote or Start stack step again, in its own record */
  private readonly woken = new Map<string, PrimaryTurn & { projectId: string }>()
  /** W7b: runIds whose last step runs again in its own record (a Work through findings step's next finding) */
  private readonly continuing = new Set<string>()
  /** Approve each step: runIds whose gate was answered Run step / Run the rest: their next loop runs the waiting record */
  private readonly approved = new Set<string>()
  /** W6b: keys whose last queue look failed (logged once until a look works) */
  private readonly freeFailed = new Set<string>()
  /** W6b: the poll's timer while any run waits in a queue (a main checkout's, or stack slots) */
  private poll: unknown
  /** W6b: runId → the kind of the step whose handler runs now (a Promote or Return may still change the subject or hold) */
  private readonly inFlight = new Map<string, NodeKind>()
  /** W6b: runId → its automatic return while it runs (settled() and notify wait for it) */
  private readonly returning = new Map<string, Promise<void>>()
  /** Stack slots: runId → its run-end stop of the stacks it started, while it runs (settled() and notify wait for it) */
  private readonly stoppingStacks = new Map<string, Promise<void>>()
  /** Stack slots: projectId → the last stack.usage a queue look got (workflowRun.get shows it) */
  private readonly usage = new Map<string, StackUsage>()
  /** Main checkout queues: key → why that main checkout wasn't free at the queue's last look (the run summaries show it) */
  private readonly blocked = new Map<string, PrimaryBlock>()
  /** Run workflow: ended run id → its project, for runs whose waiting parents are woken once they are settled (their hold given back), not in end() */
  private readonly parentsDeferred = new Map<string, string>()
  /** 2c-2b: `projectId\nworkerId` → the run-end stops and returns left for that worker while it was offline */
  private readonly pending = new Map<string, PendingWork[]>()
  /** 2c-2b: the pending work being done now (a detach meanwhile leaves its note to it) */
  private readonly pendingActive = new Set<PendingWork>()
  /** 2c-2b: `projectId\nworkerId` whose pending work is being done now */
  private readonly pendingRunning = new Set<string>()
  /**
   * Run handling: each run's loop generation. A hand action on a step detaches the loop moving it (detach): the old
   * loop's late result, error and cleanup are dropped, and the action kicks a new loop
   */
  private readonly loops = new Map<string, number>()
  /**
   * Run handling: a pause or resume made while a loop may hold an older copy of the run. save() applies it to every
   * copy it saves (the paused value, or null: resumed) until the run ends
   */
  private readonly pauses = new Map<string, NonNullable<WorkflowRun['paused']> | null>()
  /**
   * Run handling: the notes hand actions added to each active run (each text once). save() adds back any a loop's older
   * copy lacks, as `pauses` does for the pause; they go when the run ends
   */
  private readonly handNotes = new Map<string, string[]>()
  /**
   * Run handling: runIds whose Start stack's stack.up runs now (from starting() until its release()): it can't be stopped
   * half-way, so hand actions wait, and a cancel keeps its stack slot turn until it returns (end)
   */
  private readonly stackUp = new Set<string>()
  /** Run handling: the last loop generation handed out (engine-wide, so a cleared `loops` entry never matches a stale loop) */
  private gen = 0
  private stopped = false

  constructor(deps: EngineDeps) {
    this.deps = deps
    this.handlers = deps.handlers ?? NODE_HANDLERS
    this.timers = deps.timers ?? realTimers
    this.log = deps.log ?? ((m) => console.error(m))
    this.newId = deps.newId ?? deps.projects.newId
  }

  /** The engine's clock (its env's): what workflow saves stamp, so tests see one time */
  now(): number {
    return this.deps.env.now()
  }

  /** 2c-1: the combined view (home + worker rows); NOT_FOUND for an unknown project, as projects.require */
  view(projectId: string): Project {
    const saved = this.deps.projects.require(projectId)
    return this.deps.view ? this.deps.view(projectId) : saved
  }

  /**
   * 2c-1: the workflow context of a session an active run started on a worker (what `session.context` says for a home
   * session); undefined for any other session. MCP's report_finding and the own-run guards read it
   */
  workerSessionContext(projectId: string, sessionId: string): { workflowId: string; runId: string; nodeId: string } | undefined {
    for (const run of this.deps.runs.active()) {
      if (run.projectId !== projectId) continue
      const entry = run.workerSessions?.[sessionId]
      if (entry) return { workflowId: run.workflowId, runId: run.id, nodeId: entry.nodeId }
    }
    return undefined
  }

  /** 2c-1: the worker an active run started this session on; undefined for any other session (home's, or no run's) */
  workerSessionOwner(projectId: string, sessionId: string): string | undefined {
    for (const run of this.deps.runs.active()) {
      if (run.projectId === projectId && run.workerSessions?.[sessionId]) return run.workerSessions[sessionId].workerId
    }
    return undefined
  }

  /**
   * Stack slots: a server's dev stacks in the project as its queue last saw them, or undefined before any look (2c-2b:
   * `server`, a worker id; absent: home)
   */
  stackUsage(projectId: string, server?: string): StackUsage | undefined {
    return this.usage.get(stackKey(projectId, server))
  }

  /**
   * While `run` waits for a main checkout: why that checkout wasn't free at its queue's last look (env.primaryBlock), or
   * undefined (free, not looked at yet, or not waiting there)
   */
  blockedOf(run: Pick<WorkflowRun, 'projectId' | 'status' | 'wait'>): PrimaryBlock | undefined {
    const wait = run.wait
    return run.status === 'waiting' && wait?.kind === 'primary' ? this.blocked.get(waitKey(run.projectId, wait)) : undefined
  }

  /** The run's summary, with its block (blockedOf) */
  private summary(run: WorkflowRun): WorkflowRunSummary {
    return summaryOf(run, this.blockedOf(run))
  }

  /**
   * Validates and starts a run; returns once it has started (not finished). BAD_REQUEST / CONFLICT / NOT_FOUND.
   * `req.trigger` must be of the workflow's trigger kind (absent: Run by hand's).
   */
  start(projectId: string, workflowId: string, req: StartRequest): WorkflowRun {
    if (this.stopped) throw codedError('TOOL_ERROR', 'the workflow engine is stopped')
    // Workflows live on home (the saved project); the subject may be a worker row (the view)
    const w = findWorkflow(this.deps.projects.require(projectId).workflows ?? [], workflowId)
    const problems = validateWorkflow(w).filter((p) => p.severity === 'error')
    if (problems.length) throw bad(`the workflow has problems: ${problems[0].message}`)
    if (!w.enabled) throw bad('the workflow is disabled')
    const trigger = w.nodes.find((n) => NODE_DEFS[n.kind].group === 'trigger')
    if (!trigger) throw bad('the workflow has no trigger')
    const fields: RunTriggerFields = req.trigger ?? { kind: 'manual', test: false }
    if (`trigger.${fields.kind}` !== trigger.kind) {
      throw bad(fields.kind === 'manual' ? "this workflow's trigger needs a test event" : `this workflow's trigger is "${NODE_DEFS[trigger.kind].label}"`)
    }
    // W7c: a ticket trigger's events are of its scope (the router never mixes them; a hand test event is checked the same)
    if (fields.kind === 'ticket') {
      const anyScope = ticketScopeOf(trigger.config) === 'any'
      if (anyScope !== (fields.scope === 'any')) throw bad(`this workflow's ticket trigger is for ${anyScope ? 'any ticket' : 'linked tickets'}`)
    }
    if (req.subject === null && triggerNeedsWorktree(trigger)) throw bad('choose a worktree')
    if (req.subject) {
      const found = subjectWorktree(this.view(projectId), req.subject)
      if (!found) throw codedError('NOT_FOUND', `No worktree with id "${req.subject.worktreeId}"`)
      // Its values (worktree.*) and the branch steps need a branch: a detached HEAD has none
      if (!found.worktree.branch) throw bad('the worktree has no branch checked out')
      // 2c-1: a worker's row runs only while its worker is online (its steps go through the worker's link)
      const server = found.worktree.server
      if (server && this.deps.env.workerState?.(projectId, server.id) !== 'online') throw codedError('NOT_CONNECTED', `${server.name} is offline`)
    }
    const inputs = checkRunInputs(w.inputs, req.inputs)
    const now = this.deps.env.now()
    const run: WorkflowRun = {
      id: this.newId(), projectId, workflowId, workflowName: w.name, workflowVersion: w.version,
      snapshot: structuredClone({ inputs: w.inputs, nodes: w.nodes, edges: w.edges }),
      subject: req.subject, concurrencyKey: concurrencyKeyOf(req.subject, fields), inputs, trigger: { ...structuredClone(fields), by: req.by } as RunTrigger, status: 'running', steps: [], startedAt: now, updatedAt: now,
      ...(req.startedBy ? { startedBy: structuredClone(req.startedBy) } : {}),
      ...((req.stepApproval ?? w.settings.stepApproval === true) ? { stepApproval: true as const } : {}),
      ...(req.startedByRun ? { startedByRun: structuredClone(req.startedByRun) } : {})
    }
    const busy = this.deps.runs.active().some((r) => r.projectId === projectId && r.workflowId === workflowId && keyOf(r) === run.concurrencyKey)
    if (busy && w.settings.concurrency === 'skip') {
      const on = fields.kind === 'ticket' && fields.scope === 'any' ? `for ${fields.ticket.id}` : `on this ${req.subject ? 'worktree' : 'project'}`
      throw codedError('CONFLICT', `${w.name} is already running ${on}`)
    }
    if (busy && w.settings.concurrency === 'queue') run.status = 'queued'
    this.save(run)
    if (run.status === 'running') this.kick(run)
    return structuredClone(run)
  }

  /**
   * Run workflow: starts `workflowId` as `parent`'s child, on the parent's worktree (start()'s checks, concurrency and
   * queue apply). Refuses a workflow already on the parent's chain (A → B → A) and a chain of MAX_RUN_CHAIN runs
   */
  private startChild(parent: WorkflowRun, node: WorkflowNode, workflowId: string, inputs: Record<string, unknown>): WorkflowRun {
    const workflows = this.deps.projects.require(parent.projectId).workflows ?? []
    const nameOf = (id: string): string => workflows.find((w) => w.id === id)?.name ?? id
    const chain = runChain(parent, (id) => this.deps.runs.get(parent.projectId, id))
    if (chain.includes(workflowId)) {
      throw bad(`${nameOf(workflowId)} is already running in this chain of workflows (${[...chain].reverse().map(nameOf).join(' → ')}): a workflow can't start itself`)
    }
    if (chain.length >= MAX_RUN_CHAIN) throw bad(`too many workflows started one another (at most ${MAX_RUN_CHAIN} in a chain)`)
    return this.start(parent.projectId, workflowId, {
      subject: parent.subject ? { ...parent.subject } : null, inputs, by: 'workflow',
      startedByRun: { runId: parent.id, nodeId: node.id, workflowId: parent.workflowId, workflowName: parent.workflowName }
    })
  }

  /**
   * Resolves when the run next stops moving (waiting, queued or ended, and any automatic return and stop of its dev
   * stacks done); at once, with the stored run, when no loop is moving it (a running run before recover() or after
   * stop() included)
   */
  settled(projectId: string, runId: string): Promise<WorkflowRun> {
    const run = this.deps.runs.get(projectId, runId)
    if (!run) return Promise.reject(codedError('NOT_FOUND', `No workflow run with id "${runId}"`))
    // W6b: an ended run giving its main checkout back settles once that is done; stack slots: one stopping its stacks too
    if (!this.moving.has(runId) && !this.returning.has(runId) && !this.stoppingStacks.has(runId)) return Promise.resolve(run)
    return new Promise((resolve) => this.waiters.set(runId, [...(this.waiters.get(runId) ?? []), resolve]))
  }

  /** `by`: the MCP call that cancels it (W4a), kept as the run's cancelledBy */
  cancel(projectId: string, runId: string, by?: RunCaller): WorkflowRun {
    const run = this.deps.runs.get(projectId, runId)
    if (!run) throw codedError('NOT_FOUND', `No workflow run with id "${runId}"`)
    if (!isActive(run)) throw bad(`the run already ${run.status}`)
    if (by) run.cancelledBy = structuredClone(by)
    const step = run.steps.at(-1)
    if (step && (step.status === 'running' || step.status === 'waiting')) Object.assign(step, { status: 'cancelled', endedAt: this.deps.env.now() })
    const wait = run.wait
    this.end(run, 'cancelled')
    // Run workflow: a child this run waits on is part of its work, so it is cancelled too (one started without wait is not)
    if (wait?.kind === 'run') this.cancelChild(projectId, wait.runId, run.workflowName)
    return structuredClone(run)
  }

  /** Run workflow: cancels the child run a cancelled parent waited on, with a note saying why. Never throws */
  private cancelChild(projectId: string, childId: string, parentName: string): void {
    try {
      const child = this.deps.runs.get(projectId, childId)
      if (!child || !isActive(child)) return
      addRunNote(child, `Cancelled with its ${parentName} run`)
      this.save(child)
      this.cancel(projectId, childId)
    } catch (err) {
      this.log(`[workflows] run ${childId}: could not cancel it with its parent: ${messageOf(err)}`)
    }
  }

  /**
   * W3a, the trigger router's: an event could not start a run of the workflow (off, invalid, skipped, its
   * worktree gone…). Kept as the workflow's lastTriggerProblem, the latest only; no version bump, no
   * notification, no history. An unknown workflow or project is left alone (logged).
   */
  noteTriggerProblem(projectId: string, workflowId: string, text: string): void {
    this.setTriggerProblem(projectId, workflowId, { at: this.deps.env.now(), text: text.slice(0, MAX_TRIGGER_PROBLEM) })
  }

  /** W3a, the trigger router's: an event started a run, so the workflow's lastTriggerProblem goes */
  clearTriggerProblem(projectId: string, workflowId: string): void {
    this.setTriggerProblem(projectId, workflowId, undefined)
  }

  private setTriggerProblem(projectId: string, workflowId: string, problem: { at: number; text: string } | undefined): void {
    try {
      this.deps.projects.apply(projectId, (d: Project) => {
        const w = d.workflows?.find((x) => x.id === workflowId)
        if (!w) return
        if (problem) w.lastTriggerProblem = problem
        else delete w.lastTriggerProblem
      })
    } catch (err) {
      this.log(`[workflows] ${projectId}/${workflowId}: could not record the trigger problem: ${messageOf(err)}`)
    }
  }

  /**
   * Answers a Request decision (`workflowRun.answer`): the run must be waiting for a decision at
   * `nodeId`, on the step at index `step` (a loop's later visit to the node is a new step, so a late
   * click meant for an earlier visit is refused). The run leaves waiting before this returns, so a
   * second answer gets CONFLICT (the first wins). `by` is who answered: the client kind, or `mcp` for an
   * agent (W4a), whose session and reason `answeredBy` keeps on the step.
   */
  answer(projectId: string, runId: string, nodeId: string, step: number, key: string, by: string, answeredBy?: StepRecord['answeredBy']): void {
    if (this.stopped) throw codedError('TOOL_ERROR', 'the workflow engine is stopped')
    const run = this.deps.runs.get(projectId, runId)
    if (!run) throw codedError('NOT_FOUND', `No workflow run with id "${runId}"`)
    if (!isActive(run)) throw codedError('CONFLICT', `the run already ${run.status}`)
    const wait = run.wait
    const waiting = run.steps.at(-1)
    if (run.status !== 'waiting' || wait?.kind !== 'decision' || step !== run.steps.length - 1 || waiting?.status !== 'waiting' || waiting.nodeId !== nodeId) {
      throw codedError('CONFLICT', 'already answered')
    }
    if (!wait.options.some((o) => o.key === key)) throw bad(`${key} isn't one of the options`)
    this.resume(run, { kind: 'decision', key, by, ...(answeredBy ? { answeredBy: structuredClone(answeredBy) } : {}) })
  }

  /**
   * Run handling: pauses a running or waiting run. Its current step goes on; the run holds before its next step (a
   * `paused` wait) until resumeRun(). `by`: the client kind or `mcp`; `agent`: the MCP caller
   */
  pause(projectId: string, runId: string, by: string, agent?: RunCaller): WorkflowRun {
    const run = this.handledRun(projectId, runId)
    if (run.status === 'queued') throw codedError('CONFLICT', "a queued run hasn't started: cancel it instead")
    if (!isActive(run)) throw codedError('CONFLICT', `the run already ${run.status}`)
    if (this.isPaused(run)) throw codedError('CONFLICT', 'the run is already paused')
    const paused = actedBy(by, this.deps.env.now(), agent)
    this.pauses.set(run.id, paused)
    this.addHandNote(run, 'Paused', by, agent)
    this.save(run)
    return structuredClone(run)
  }

  /** Run handling: resumes a paused run: one held before its next step goes on now; one not held yet just isn't paused any more */
  resumeRun(projectId: string, runId: string, by: string, agent?: RunCaller): WorkflowRun {
    const run = this.handledRun(projectId, runId)
    if (!isActive(run) || !this.isPaused(run)) throw codedError('CONFLICT', "the run isn't paused")
    this.pauses.set(run.id, null)
    this.addHandNote(run, 'Resumed', by, agent)
    if (run.status === 'waiting' && run.wait?.kind === 'paused') {
      delete run.wait
      run.status = 'running'
      this.save(run)
      this.kick(run)
    } else {
      this.save(run)
    }
    return structuredClone(run)
  }

  /**
   * Run handling: Mark complete. The run's current step (`step`, its index: the last record, running or waiting) ends
   * succeeded by `port` (required when the node has more than one way out, `error` aside), with the outputs it has
   * (none: {}). What it was doing stops: its handler is aborted and its late result dropped, its wait goes (a Request
   * decision unanswered, an approval gate's step never runs, a child run keeps running), and the run leaves any queue.
   * The run then goes on. Refused while a Promote or Start stack is mid-change
   */
  completeStep(projectId: string, runId: string, step: number, port: string | undefined, by: string, agent?: RunCaller): WorkflowRun {
    const { run, record, node } = this.currentStep(projectId, runId, step)
    const ports = portsOf(node).filter((p) => p !== 'error')
    if (ports.length === 0) throw bad('this step has no way out to go on by')
    const chosen = port ?? (ports.length === 1 ? ports[0] : undefined)
    if (chosen === undefined) throw bad(`choose how the step goes on: ${ports.join(', ')}`)
    if (!ports.includes(chosen)) throw bad(`${chosen} isn't one of the step's ways out: ${ports.join(', ')}`)
    const now = this.deps.env.now()
    this.addHandNote(run, `Marked ${node.id} complete${ports.length > 1 ? ` (by ${chosen})` : ''}`, by, agent)
    const wait = this.takeStep(run, node)
    Object.assign(record, { status: 'succeeded', port: chosen, endedAt: now, outputs: record.outputs ?? {}, manual: { action: 'complete', ...actedBy(by, now, agent) } })
    this.save(run)
    this.leftWait(run, wait)
    this.kick(run)
    return structuredClone(run)
  }

  /**
   * Run handling: Fail step. The current step stops (as completeStep's) and fails "marked failed by you" (`by` mcp: "by an
   * agent"); its node's On error applies: the run fails, or goes on by its first way out or its error port
   */
  markStepFailed(projectId: string, runId: string, step: number, by: string, agent?: RunCaller): WorkflowRun {
    const { run, record, node } = this.currentStep(projectId, runId, step)
    const now = this.deps.env.now()
    this.addHandNote(run, `Marked ${node.id} failed`, by, agent)
    const wait = this.takeStep(run, node)
    record.manual = { action: 'fail', ...actedBy(by, now, agent) }
    // On error fail: failStep ends the run (end saves, notifies and releases); otherwise it saves the run with its port
    this.failStep(run, node, record, new Error(by === 'mcp' ? 'marked failed by an agent' : 'marked failed by you'))
    this.leftWait(run, wait)
    if (run.status === 'running') this.kick(run)
    return structuredClone(run)
  }

  /**
   * Run handling: Retry step. The current step stops (as completeStep's); its record ends cancelled and set aside, and
   * the step runs again from the beginning in a new record (an approval gate first, with Approve each step). Sessions it
   * started stay open; a child run keeps going
   */
  retryStep(projectId: string, runId: string, step: number, by: string, agent?: RunCaller): WorkflowRun {
    const { run, record, node } = this.currentStep(projectId, runId, step)
    const now = this.deps.env.now()
    this.addHandNote(run, `Retried ${node.id}`, by, agent)
    const wait = this.takeStep(run, node)
    Object.assign(record, { status: 'cancelled', endedAt: now, setAside: true, manual: { action: 'retry', ...actedBy(by, now, agent) } })
    run.startAt = { nodeId: node.id }
    this.save(run)
    this.leftWait(run, wait)
    this.kick(run)
    return structuredClone(run)
  }

  /**
   * Run handling: Run from here. A failed or cancelled run goes on again, in place, from record `step` (one that isn't
   * set aside): the run takes the workflow as saved now (its snapshot, version and name), that record and every later
   * one are set aside, and the run makes a new record for that step's node. Its inputs, subject, findings and earlier
   * records stay. Refuses a run still going (or still stopping its last step, giving back its main checkout or stopping
   * its dev stacks), a workflow that is off or has problems, a node no longer in it, a worktree gone or without a branch
   * (or on an offline worker), another active run of the workflow on the same key when its concurrency isn't parallel,
   * and a run at its step limit
   */
  runFrom(projectId: string, runId: string, step: number, by: string, agent?: RunCaller): WorkflowRun {
    const run = this.handledRun(projectId, runId)
    if (isActive(run)) throw codedError('CONFLICT', 'the run is still going')
    if (run.status !== 'failed' && run.status !== 'cancelled') throw codedError('CONFLICT', 'only a failed or cancelled run can run again')
    // A cancel mid-step: a Promote, Return, Start or Stop stack still running may yet change the run's hold or stacks
    // (afterEndedMidStep), so it is waited for. Any other loop still moving the run (a handler ignoring its abort, or one
    // that ended the run and hasn't returned yet) is detached: its late result is dropped
    if (this.holdInFlight(run.id) || this.stackInFlight(run.id)) throw codedError('CONFLICT', 'the run is still stopping its last step: try again in a moment')
    const leftWork = [...this.pending.values()].some((list) => list.some((w) => w.runId === run.id))
    if (this.returning.has(run.id) || this.stoppingStacks.has(run.id) || run.primary !== undefined || (run.stacks?.length ?? 0) > 0 || leftWork) {
      throw codedError('CONFLICT', 'the run is still giving back its main checkout or stopping its dev stacks: try again in a moment')
    }
    const record = run.steps[step]
    if (!Number.isInteger(step) || !record || record.setAside) throw bad('choose a step the run reached that is not set aside')
    if (run.steps.length >= MAX_RUN_STEPS) throw bad(`the run has reached its step limit (${MAX_RUN_STEPS})`)
    const w = findWorkflow(this.deps.projects.require(projectId).workflows ?? [], run.workflowId)
    if (!w.enabled) throw bad('the workflow is off: turn it on first')
    const problems = validateWorkflow(w).filter((p) => p.severity === 'error')
    if (problems.length) throw bad(`the workflow has problems: ${problems[0].message}`)
    const node = w.nodes.find((n) => n.id === record.nodeId)
    if (!node) throw bad(`${record.nodeId} is no longer in the workflow`)
    if (run.subject) {
      const found = subjectWorktree(this.view(projectId), run.subject)
      if (!found) throw codedError('NOT_FOUND', "the run's worktree is gone")
      if (!found.worktree.branch) throw bad('the worktree has no branch checked out')
      const server = found.worktree.server
      if (server && this.deps.env.workerState?.(projectId, server.id) !== 'online') throw codedError('NOT_CONNECTED', `${server.name} is offline`)
    }
    if (w.settings.concurrency !== 'parallel') {
      const busy = this.deps.runs.active().some((r) => r.projectId === projectId && r.workflowId === w.id && keyOf(r) === keyOf(run))
      if (busy) throw codedError('CONFLICT', `another ${w.name} run is active ${keyOf(run) !== null ? 'on this worktree' : 'in this project'}`)
    }
    if (this.moving.has(run.id)) this.detach(run.id)
    const now = this.deps.env.now()
    run.snapshot = structuredClone({ inputs: w.inputs, nodes: w.nodes, edges: w.edges })
    run.workflowVersion = w.version
    run.workflowName = w.name
    for (const s of run.steps.slice(step)) s.setAside = true
    record.manual = { action: 'runFrom', ...actedBy(by, now, agent) }
    delete run.error
    delete run.endedAt
    delete run.cancelledBy
    delete run.wait
    run.startAt = { nodeId: node.id }
    this.addHandNote(run, `Ran again from ${node.id} (${NODE_DEFS[node.kind].label}) on version ${w.version}`, by, agent)
    run.status = 'running'
    this.save(run)
    this.kick(run)
    return structuredClone(run)
  }

  /**
   * Run handling: the run's current step for a hand action. Refuses a run that isn't going, one held by a pause, a step
   * index that isn't its last running or waiting record, and a Promote or Start stack whose change is in flight
   */
  private currentStep(projectId: string, runId: string, step: number): { run: WorkflowRun; record: StepRecord; node: WorkflowNode } {
    const run = this.handledRun(projectId, runId)
    if (run.status === 'queued') throw codedError('CONFLICT', "a queued run hasn't started: cancel it instead")
    if (!isActive(run)) throw codedError('CONFLICT', `the run already ${run.status}`)
    if (run.wait?.kind === 'paused') throw codedError('CONFLICT', 'the run is paused before its next step: resume it first')
    const record = run.steps[step]
    if (!Number.isInteger(step) || step !== run.steps.length - 1 || !record || (record.status !== 'running' && record.status !== 'waiting')) {
      throw codedError('CONFLICT', 'that step is no longer the one the run is on')
    }
    const stepping = this.stepping.has(run.id)
    if (stepping && record.promotingAt !== undefined) throw codedError('CONFLICT', "the step is moving a branch into the main checkout and can't be stopped half-way: wait for it")
    if (stepping && record.demotingAt !== undefined) throw codedError('CONFLICT', "the step is moving the branch out of the main checkout and can't be stopped half-way: wait for it")
    if (stepping && this.stackUp.has(run.id)) throw codedError('CONFLICT', "the step is starting a dev stack and can't be stopped half-way: wait for it")
    const node = this.nodeOf(run, record.nodeId)
    if (!node) throw codedError('TOOL_ERROR', 'internal error: the step is missing from the run')
    return { run, record, node }
  }

  /**
   * Run handling: takes the current step from whatever moves it: its loop is detached (handler aborted, late result
   * dropped) and its wait cleared. The run is `running` again. Returns the wait it had, for leftWait once saved
   */
  private takeStep(run: WorkflowRun, node: WorkflowNode): WaitCondition | undefined {
    const wait = run.wait
    this.detach(run.id)
    this.releaseTakes(run.id)
    delete run.wait
    run.status = 'running'
    const record = run.steps.at(-1)
    if (record) delete record.offline
    // W5: a ticket step taken by hand may have changed the ticket (apply's invalidation is skipped): the next step reads again
    if (node.kind === 'action.setTicketStatus' || node.kind === 'action.setTicketAssignee') delete this.readCache.get(run.id)?.ticket
    // Run workflow: the child is its own run; it keeps going and the parent no longer waits on it
    if (wait?.kind === 'run') addRunNote(run, `Left the run ${wait.runId} going: ${node.id} no longer waits on it`)
    return wait
  }

  /** Run handling, after the run is saved: a run that left a queue (a main checkout's, stack slots) lets the next in line look */
  private leftWait(run: WorkflowRun, wait: WaitCondition | undefined): void {
    if (isQueueWait(wait)) void this.checkKey(waitKey(run.projectId, wait))
  }

  /** Run handling: notes what a hand action did and who did it ("Paused by you"), kept by save() against a loop's older copy */
  private addHandNote(run: WorkflowRun, text: string, by: string, agent: RunCaller | undefined): void {
    addRunNote(run, `${text} ${handByText(by, agent)}`)
    const note = run.notes?.at(-1)
    if (note === undefined) return
    const kept = this.handNotes.get(run.id) ?? []
    if (!kept.includes(note)) this.handNotes.set(run.id, [...kept, note])
  }

  /** Run handling: the stored run a hand action acts on */
  private handledRun(projectId: string, runId: string): WorkflowRun {
    if (this.stopped) throw codedError('TOOL_ERROR', 'the workflow engine is stopped')
    const run = this.deps.runs.get(projectId, runId)
    if (!run) throw codedError('NOT_FOUND', `No workflow run with id "${runId}"`)
    return run
  }

  /** Run handling: paused now: a pause or resume made since the run was read wins over its copy's */
  private isPaused(run: WorkflowRun): boolean {
    const p = this.pauses.get(run.id)
    return p === undefined ? run.paused !== undefined : p !== null
  }

  /**
   * W7b: records a finding an agent of the run reported (report_finding). `nodeId` is the step that started the reporting
   * session (its context), `sessionId` the session. The finding belongs to that step's last record listing the session
   * (its pass); its `agent` is a Start agents key, else the record's tab title, else the node id. Refuses an ended or
   * missing run, a Work through findings fixer, a session no record of the step lists (a server stopped while starting
   * it), and a run at MAX_RUN_FINDINGS; never throws for those
   */
  reportFinding(projectId: string, runId: string, nodeId: string, sessionId: string, input: FindingInput): { ok: true; id: string } | { ok: false; message: string } {
    const run = this.deps.runs.get(projectId, runId)
    if (!run || !isActive(run)) return { ok: false, message: 'the run that started this session has ended' }
    // A fixer reports nothing: its findings would feed the list it works through
    if (run.snapshot.nodes.find((n) => n.id === nodeId)?.kind === 'action.workFindings') {
      return { ok: false, message: "a Work through findings fixer can't report findings; only the agents of Start agent and Start agents steps can" }
    }
    const lists = (s: StepRecord): boolean => s.nodeId === nodeId && (s.sessionId === sessionId || agentSessionsOf(s.outputs).some((a) => a.sessionId === sessionId))
    // Run handling: a set-aside pass (Retry step, Run from here) no longer counts, nor do its findings
    const pass = run.steps.findLastIndex((s) => lists(s) && !s.setAside)
    if (pass < 0 && run.steps.some(lists)) return { ok: false, message: "this session's pass was set aside: its findings no longer count" }
    if (pass < 0) return { ok: false, message: "this session's step has no record in its run (the server may have stopped while starting it)" }
    const findings = run.findings ?? []
    if (findings.length >= MAX_RUN_FINDINGS) return { ok: false, message: `this run already has ${MAX_RUN_FINDINGS} findings` }
    const step = run.steps[pass]
    const key = agentSessionsOf(step.outputs).find((a) => a.sessionId === sessionId)?.key
    const title = typeof step.inputs?.title === 'string' && step.inputs.title.trim() !== '' ? step.inputs.title.trim() : nodeId
    const id = `f${findings.length + 1}`
    // Known fields only, whatever else the caller's input holds; the engine's own fields after the input's
    const finding: Finding = {
      id, nodeId, pass, sessionId, agent: key ?? title, severity: input.severity, title: input.title,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.file !== undefined ? { file: input.file } : {}),
      ...(input.line !== undefined ? { line: input.line } : {}),
      at: this.deps.env.now()
    }
    run.findings = [...findings, finding]
    this.save(run)
    return { ok: true, id }
  }

  /** A session's status changed (from the activity feed) */
  onSessionStatus(projectId: string, sessionId: string, status: string): void {
    if (this.stopped) return
    for (const run of this.deps.runs.active()) {
      const wait = run.wait
      // W7a: one of a Start agents step's sessions settled
      if (run.projectId === projectId && run.status === 'waiting' && wait?.kind === 'sessions') {
        // W8: a session whose answered decision started a new turn settles only once busy again (or exited)
        // Complete (the user marked the session finished) settles it whatever its answer's turn
        const pending = wait.busyNeeded?.includes(sessionId) === true
        if (pending && (BUSY.has(status) || status === 'exited' || status === 'complete')) {
          this.unneedBusy(wait, sessionId)
          this.save(run)
        }
        if (status === 'exited' || status === 'complete' || (!pending && settles(status, this.deciding(projectId, sessionId)))) this.settle(run, [sessionId])
        continue
      }
      if (run.projectId !== projectId || run.status !== 'waiting' || wait?.kind !== 'session' || wait.sessionId !== sessionId) continue
      if (BUSY.has(status) && wait.needsBusy && !wait.busySeen) {
        wait.busySeen = true
        this.save(run)
      } else if (status === 'exited' || status === 'complete' || ((!wait.needsBusy || wait.busySeen) && settles(status, this.deciding(projectId, sessionId)))) {
        // An exited session never takes up the prompt: it resumes even before it was busy. Complete comes only from the
        // user marking the session finished (input and prompts move a complete session to working first): it always resumes
        this.resume(run, { kind: 'session', status: status as SessionEnd })
      }
    }
  }

  /**
   * W8: a session's open decision cleared (`session.decision` answered or dismissed; a stopped agent's is cleared too,
   * but `session.stopped` ends its waits). Answered: the answer starts a new turn, so the session's waits need it busy
   * again before it settles (a `session` wait's needsBusy, a `sessions` wait's busyNeeded); the status may already be
   * busy, as `session.status` comes first when input moves attention to working. Dismissed: a session done, idle (its turn
   * ended and it was viewed, or went quiet) or complete has settled now (idle as done; complete even with an answer's turn
   * pending); one gone, exited or that no agent runs, as exited; one busy settles later
   */
  onSessionDecision(projectId: string, sessionId: string, state: 'answered' | 'dismissed'): void {
    if (this.stopped) return
    // 2c-1: an offline worker's sessions read as not running (the overlay drops their pty): not an exit, keep waiting
    if (this.offlineWorkerOf(projectId, sessionId)) return
    const found = this.deps.env.sessionStatus(projectId, sessionId)
    if (!found || found.status === 'exited' || !found.running) return this.onSessionStatus(projectId, sessionId, 'exited')
    const busy = BUSY.has(found.status)
    // Dismissed: idle means the agent's turn ended and the session was viewed (or went quiet), so dismissing settles it as
    // done. A newer decision asked meanwhile holds done; complete settles anyway, whatever an answer's pending turn
    const end: SessionEnd | undefined = state !== 'dismissed' ? undefined
      : found.status === 'complete' ? 'complete'
      : (found.status === 'done' || found.status === 'idle') && found.decision !== true ? 'done'
      : undefined
    for (const run of this.deps.runs.active()) {
      const wait = run.wait
      if (run.projectId !== projectId || run.status !== 'waiting' || !wait) continue
      if (wait.kind === 'session' && wait.sessionId === sessionId) {
        if (state === 'answered') {
          wait.needsBusy = true
          wait.busySeen = busy
          this.save(run)
        } else if (end === 'complete' || (end && (!wait.needsBusy || wait.busySeen))) this.resume(run, { kind: 'session', status: end })
      } else if (wait.kind === 'sessions' && wait.sessionIds.includes(sessionId) && !wait.settled.includes(sessionId)) {
        if (state === 'answered') {
          if (!busy && !wait.busyNeeded?.includes(sessionId)) {
            wait.busyNeeded = [...(wait.busyNeeded ?? []), sessionId]
            this.save(run)
          }
        } else if (end === 'complete') {
          if (wait.busyNeeded?.includes(sessionId)) this.unneedBusy(wait, sessionId)
          this.settle(run, [sessionId])
        } else if (end && !wait.busyNeeded?.includes(sessionId)) this.settle(run, [sessionId])
      }
    }
  }

  /** W8: takes the session out of the `sessions` wait's busyNeeded (dropping the field once empty) */
  private unneedBusy(wait: Extract<WaitCondition, { kind: 'sessions' }>, sessionId: string): void {
    const rest = (wait.busyNeeded ?? []).filter((id) => id !== sessionId)
    if (rest.length > 0) wait.busyNeeded = rest
    else delete wait.busyNeeded
  }

  /** W8: the session's agent has an open decision (request_decision), so its step isn't finished */
  private deciding(projectId: string, sessionId: string): boolean {
    return this.deps.env.sessionStatus(projectId, sessionId)?.decision === true
  }

  /**
   * W7a: sessions of the run's `sessions` wait settled. Stored at once (a restart keeps them settled); once all have, the
   * step resumes. Sessions the wait doesn't have, or has already, change nothing
   */
  private settle(run: WorkflowRun, ids: readonly string[]): void {
    const wait = run.wait
    if (wait?.kind !== 'sessions') return
    const fresh = ids.filter((id, i) => wait.sessionIds.includes(id) && !wait.settled.includes(id) && ids.indexOf(id) === i)
    if (fresh.length === 0) return
    wait.settled = [...wait.settled, ...fresh]
    // Saved before resume: resume re-reads the run from the store
    this.save(run)
    if (wait.sessionIds.every((id) => wait.settled.includes(id))) this.resume(run, { kind: 'sessions' })
  }

  /**
   * W6b: a worktree of the repository changed (its HEAD moved, one was added or removed): the runs waiting for its main
   * checkout look again. Never rejects.
   */
  onWorktreeChange(projectId: string, repositoryId: string): Promise<void> {
    return this.checkKey(primaryKey(projectId, repositoryId))
  }

  /**
   * Stack slots: a dev stack of the project started or stopped outside a workflow (stack.up, stack.down, stack.destroy),
   * a worktree went, or the project's maxRunningStacks changed: the runs waiting for a stack slot look again. Never rejects.
   * 2c-2b: home's queue and every worker's queue a run of the project waits in (the limit is the same for every server)
   */
  onStackChange(projectId: string): Promise<void> {
    const keys = new Set([stackKey(projectId)])
    for (const r of this.deps.runs.active()) {
      const k = r.projectId === projectId && r.wait?.kind === 'stackSlot' ? queueKeyOf(r) : undefined
      if (k) keys.add(k)
    }
    return Promise.all([...keys].map((k) => this.checkKey(k))).then(() => undefined)
  }

  /**
   * On server start: rebuilds the projects' run summaries from the store, then re-arms waiting runs,
   * resumes or fails running ones and starts queued ones. Runs this engine already moves or has
   * armed (started by a client before recover() was called) are left alone.
   */
  recover(): void {
    this.rebuildSummaries()
    for (const listed of this.deps.runs.active()) {
      // Re-read: an earlier run's recovery may have moved this one (a child that ended woke its waiting parent)
      const run = this.deps.runs.get(listed.projectId, listed.id)
      if (!run || !isActive(run) || this.moving.has(run.id) || this.armed.has(run.id)) continue
      try {
        if (run.status === 'waiting' && run.wait) this.armRecovered(run)
        else if (run.status === 'waiting') this.interrupt(run)
        // W6b: not while a run of its key that ended still holds a main checkout (its return starts it); stack slots: nor
        // while one still lists stacks or stops them (their stop starts it)
        else if (run.status === 'queued') {
          if (!this.endedHolder(run.projectId, run.workflowId, keyOf(run))) this.startQueued(run.projectId, run.workflowId, keyOf(run))
        }
        else this.recoverRunning(run)
      } catch (err) {
        this.internalError(run, err)
      }
    }
    // W6b: after the active runs (a run interrupted above that holds a main checkout is already giving it back)
    this.recoverHolds()
  }

  /** Each project's workflowRuns and each workflow's lastRun as the store has them (a set-aside runs file or a crash leaves no phantom runs) */
  private rebuildSummaries(): void {
    for (const { id: projectId } of this.deps.projects.all()) {
      try {
        const runs = this.deps.runs.list(projectId)
        const active = runs.filter(isActive).sort((a, b) => a.startedAt - b.startedAt)
        const summaries = active.map((r) => this.summary(r))
        const pending = pendingDecisionsOf(active)
        let changed = false
        this.deps.projects.apply(projectId, (d: Project) => {
          for (const w of d.workflows ?? []) {
            const newest = runs.filter((r) => r.workflowId === w.id).reduce<WorkflowRun | undefined>((best, r) => (!best || isNewer(r, best) ? r : best), undefined)
            if (newest) w.lastRun = this.summary(newest)
            else delete w.lastRun
          }
          if (summaries.length) d.workflowRuns = summaries
          else delete d.workflowRuns
          changed = setPending(d, pending)
        })
        if (changed) this.deps.onDecisionsChange?.()
      } catch (err) {
        this.log(`[workflows] project ${projectId}: could not rebuild its run summaries: ${messageOf(err)}`)
      }
    }
  }

  /**
   * W6b: whether an ended run of the workflow's key still holds a main checkout or is giving it back; stack slots: or
   * still lists stacks or is stopping them (its return or stop starts the next queued run)
   */
  private endedHolder(projectId: string, workflowId: string, key: string | null): boolean {
    return this.deps.runs
      .list(projectId, workflowId)
      .some((r) => !isActive(r) && keyOf(r) === key && (r.primary !== undefined || this.returning.has(r.id) || (r.stacks?.length ?? 0) > 0 || this.stoppingStacks.has(r.id)))
  }

  /**
   * W6b, recover()'s last part: runs that ended holding a main checkout or stacks (the server stopped during their return
   * or their stop) give the checkout back and, stack slots, stop the stacks
   */
  private recoverHolds(): void {
    for (const { id: projectId } of this.deps.projects.all()) {
      let stored: WorkflowRun[]
      try {
        stored = this.deps.runs.list(projectId)
      } catch (err) {
        this.log(`[workflows] project ${projectId}: could not read its runs: ${messageOf(err)}`)
        continue
      }
      for (const r of stored) {
        if (isActive(r)) continue
        if (r.primary) this.autoReturn(r)
        if (r.stacks?.length) this.stopStacks(r)
      }
    }
  }

  stop(): void {
    this.stopped = true
    for (const h of this.armed.values()) this.timers.clear(h)
    this.armed.clear()
    if (this.poll !== undefined) this.timers.clear(this.poll)
    this.poll = undefined
    for (const runId of [...this.stepping.keys()]) this.abortStep(runId)
    // 2c-2b: in memory only (spec §4: a home restart loses it)
    this.pending.clear()
  }

  /** The project was deleted (its runs go with it): steps still running are stopped and timers dropped */
  forgetProject(projectId: string): void {
    for (const [runId, s] of [...this.stepping]) if (s.projectId === projectId) this.abortStep(runId)
    for (const run of this.deps.runs.active()) {
      if (run.projectId !== projectId) continue
      this.disarm(run.id)
      this.continuing.delete(run.id)
      this.approved.delete(run.id)
      this.pauses.delete(run.id)
      this.handNotes.delete(run.id)
      // Run handling: a loop still moving the run drops its generation when it returns (kick)
      if (!this.moving.has(run.id)) this.loops.delete(run.id)
    }
    for (const [runId, c] of [...this.readCache]) if (c.projectId === projectId) this.readCache.delete(runId)
    for (const [key] of [...this.taking]) if (key.startsWith(`${projectId}\n`)) this.taking.delete(key)
    for (const [runId, w] of [...this.woken]) if (w.projectId === projectId) this.woken.delete(runId)
    for (const [runId, p] of [...this.parentsDeferred]) if (p === projectId) this.parentsDeferred.delete(runId)
    for (const key of [...this.freeFailed]) if (key.startsWith(`${projectId}\n`)) this.freeFailed.delete(key)
    for (const key of [...this.usage.keys()]) if (key.startsWith(`${projectId}\n`)) this.usage.delete(key)
    for (const key of [...this.blocked.keys()]) if (key.startsWith(`${projectId}\n`)) this.blocked.delete(key)
    // 2c-2b: its left run-end work goes too (one being done now finishes; runPending finds nothing after it)
    for (const key of [...this.pending.keys()]) if (key.startsWith(`${projectId}\n`)) this.pending.delete(key)
  }

  private abortStep(runId: string): void {
    const s = this.stepping.get(runId)
    if (!s) return
    this.stepping.delete(runId)
    s.controller.abort()
  }

  // ——— the loop ———

  private kick(run: WorkflowRun): void {
    if (this.moving.has(run.id)) {
      this.again.add(run.id)
      return
    }
    this.moving.add(run.id)
    const gen = ++this.gen
    this.loops.set(run.id, gen)
    this.advance(run, gen)
      .catch((err) => {
        if (this.loops.get(run.id) === gen) this.internalError(run, err)
      })
      .finally(() => {
        // Run handling: a detached loop leaves the run to the loop that replaced it
        if (this.loops.get(run.id) !== gen) return
        this.moving.delete(run.id)
        // Run handling: an ended run's generation goes with its loop (gens are engine-wide, so a stale loop never matches a later one)
        const stored = this.deps.runs.get(run.projectId, run.id)
        if (!stored || !isActive(stored)) this.loops.delete(run.id)
        if (this.again.delete(run.id)) {
          const fresh = this.deps.runs.get(run.projectId, run.id)
          if (fresh?.status === 'running' && !this.stopped) return this.kick(fresh)
        }
        this.notify(run)
      })
      .catch((err) => this.log(`[workflows] run ${run.id}: ${messageOf(err)}`))
  }

  /**
   * Run handling: the loop moving the run (if any) no longer does. Its handler is aborted and its late result dropped.
   * Its timer, flags and in-flight mark go too. The caller saves the run and kicks it
   */
  private detach(runId: string): void {
    this.loops.set(runId, ++this.gen)
    this.moving.delete(runId)
    this.again.delete(runId)
    this.abortStep(runId)
    this.inFlight.delete(runId)
    this.disarm(runId)
    this.woken.delete(runId)
    this.continuing.delete(runId)
    this.approved.delete(runId)
  }

  /** Something other than a step failed: the run fails rather than hangs */
  private internalError(run: WorkflowRun, err: unknown): void {
    try {
      this.log(`[workflows] run ${run.id} stopped on an internal error: ${messageOf(err)}`)
      const current = this.deps.runs.get(run.projectId, run.id)
      if (current && isActive(current)) this.end(current, 'failed', `internal error: ${messageOf(err)}`)
    } catch (again) {
      this.log(`[workflows] run ${run.id}: ${messageOf(again)}`)
    }
  }

  private nodeOf(run: WorkflowRun, id: string): WorkflowNode | undefined {
    return run.snapshot.nodes.find((n) => n.id === id)
  }

  /**
   * The node the run's next record is for: `startAt` (Retry step, Run from here), else the node after the last live
   * (not set aside) record, else the trigger
   */
  private nextNode(run: WorkflowRun): WorkflowNode | undefined {
    if (run.startAt) return this.nodeOf(run, run.startAt.nodeId)
    const last = run.steps.findLast((s) => !s.setAside)
    if (!last) return run.snapshot.nodes.find((n) => NODE_DEFS[n.kind].group === 'trigger')
    const e = run.snapshot.edges.find((x) => x.from.node === last.nodeId && x.from.port === last.port)
    return e && this.nodeOf(run, e.to.node)
  }

  /** Whether the stored run is still this loop's to move (cancel may have ended it meanwhile) */
  private stillRunning(run: WorkflowRun): boolean {
    return this.deps.runs.get(run.projectId, run.id)?.status === 'running'
  }

  private async advance(run: WorkflowRun, gen: number): Promise<void> {
    const mine = (): boolean => this.loops.get(run.id) === gen
    while (run.status === 'running' && !this.stopped) {
      try {
        // W6b: a Promote step woken from its primary wait (stack slots: a Start stack from its stackSlot wait) runs again, in its own record
        const turn = this.woken.get(run.id)
        this.woken.delete(run.id)
        const woken: PrimaryTurn | undefined = turn && { queuedAt: turn.queuedAt, timeoutAt: turn.timeoutAt }
        // W7b: a Work through findings step runs again for its next finding, in its own record
        const going = this.continuing.delete(run.id)
        // Approve each step: an approved gate runs its waiting record (the gate set it running)
        const approved = this.approved.delete(run.id)
        const last = run.steps.at(-1)
        let node: WorkflowNode | undefined
        let step: StepRecord
        if (woken || going || approved) {
          node = last && this.nodeOf(run, last.nodeId)
          if (!last || !node) return this.end(run, 'failed', 'internal error: the waiting step is missing')
          step = last
        } else {
          // Run handling: a paused run holds before its next record (a woken, continuing or approved record belongs to the current step)
          if (this.isPaused(run)) {
            run.status = 'waiting'
            run.wait = { kind: 'paused' }
            this.save(run)
            return
          }
          node = this.nextNode(run)
          const from = run.steps.findLast((s) => !s.setAside)
          if (!node) return this.end(run, 'failed', run.startAt ? `${run.startAt.nodeId} is no longer in the workflow` : `${from?.nodeId}: nothing is connected to ${from?.port}`)
          if (run.steps.length >= MAX_RUN_STEPS) return this.end(run, 'failed', `step limit reached (${MAX_RUN_STEPS})`)
          // Approve each step: a new record of a gated kind waits for its approval before it runs
          const gate = run.stepApproval === true && isGated(node.kind)
          step = { nodeId: node.id, kind: node.kind, status: gate ? 'waiting' : 'running', startedAt: this.deps.env.now() }
          // 2c-2b: a queue step (Promote, Start stack) on a worker's row names the worker from its start, so recovery puts it
          // back in that worker's line before the worker's rows are in the view again
          if (QUEUE_KINDS.has(node.kind)) {
            const server = subjectWorktree(this.view(run.projectId), run.subject)?.worktree.server
            if (server) step.server = { id: server.id, name: server.name }
          }
          run.steps.push(step)
          // Run handling: startAt is used once, in the save that adds its record
          delete run.startAt
          if (gate) {
            run.status = 'waiting'
            run.wait = gateWait(node.id, NODE_DEFS[node.kind].label)
            this.save(run)
            this.arm(run)
            return
          }
          this.save(run)
        }
        let result: NodeResult
        const controller = new AbortController()
        this.stepping.set(run.id, { projectId: run.projectId, controller })
        try {
          // W5: a failed read fails the step, as its handler would (On error applies). A step that reads
          // nothing doesn't wait here, so it moves on as it did before W5
          const need = remoteReads(node)
          const remote = need.ticket || need.pr ? await this.remoteFor(run, need, step, controller.signal) : {}
          // Cancelled or stopped while reading (a read that ignores its signal): the step's handler never runs
          controller.signal.throwIfAborted()
          // W7b: findings reported meanwhile (before this step, or during its ticket/PR read) went to the stored run
          // (reportFinding), not this copy: the step reads them
          const findings = this.deps.runs.findings(run.projectId, run.id)
          if (findings) run.findings = findings
          this.inFlight.set(run.id, node.kind)
          try {
            result = await this.handlers[node.kind].run(this.contextFor(run, node, controller.signal, remote, woken, mine))
          } finally {
            if (mine()) this.inFlight.delete(run.id)
          }
        } catch (err) {
          // Run handling: a hand action took the step from this loop; the action already wrote what happened
          if (!mine()) return
          // Stopped (shutdown) mid-step: the abort is what failed it, so it stays running in the store for recovery to
          // interrupt. W6b: an ended run (a cancel mid-step) keeps what the step did to its hold, and gives a hold back
          if (this.stopped || !this.stillRunning(run)) return this.afterEndedMidStep(run, node, step, { error: err })
          // W6b: a promote that threw promoted nothing: its provisional hold goes
          if (promoteBegan(node, step)) delete run.primary
          this.failStep(run, node, step, err)
          continue
        } finally {
          if (this.stepping.get(run.id)?.controller === controller) this.stepping.delete(run.id)
          // Run handling: a stack.up that threw past release() (or a handler that never released) is over with its step
          if (mine()) this.stackUp.delete(run.id)
        }
        // A step that finished after a stop is kept (a wait is stored, and armed by recover()). W6b: a step that finished
        // after its run ended (a cancel mid-promote or mid-demote) keeps what it did to the subject and hold, and a hold
        // the run still has is given back
        if (!mine()) return
        if (!this.stillRunning(run)) return this.afterEndedMidStep(run, node, step, { result })
        this.apply(run, node, step, result)
      } finally {
        // W6b: a turn at a queue (a main checkout, stack slots) lasts one step at most: promoted, failed or waiting again, it is released here
        // (the continue and return paths above included)
        if (mine()) this.releaseTakes(run.id, run)
      }
    }
  }

  /**
   * The whole run, and the project as it is now (a worktree a step created is there for the next);
   * `remote`: what the step read of its ticket and PR (W5). A resumed step passes none: no resume
   * handler renders the run's values (its texts were rendered when the step started). W6b: a running step
   * may claim a main checkout's turn (a resume can't: it passes no signal); `woken`, a Promote woken from its wait.
   * Stack slots: a running step may also claim a stack slot's turn and change the run's stacks; `woken`, a Start stack woken.
   * Run handling: `mine`, whether the loop running the step still moves the run. Once a hand action detached it, `run` is
   * a stale copy: the callbacks write nothing (no save, no queue turn, no child run), and those whose work must not go on
   * throw instead (a promote or stack.up never begins)
   */
  private contextFor(run: WorkflowRun, node: WorkflowNode, signal?: AbortSignal, remote: RemoteValues = {}, woken?: PrimaryTurn, mine: () => boolean = () => true): NodeRunContext {
    const project = this.view(run.projectId)
    const held = (): void => {
      if (!mine()) throw new Error(TAKEN_BY_HAND)
    }
    return {
      project, run, node, values: runValues(project, run, remote), env: this.deps.env,
      ...(signal
        ? {
            signal,
            primary: {
              claim: (repositoryId: string, queuedAt: number, server?: string) => (held(), this.claim(run, primaryKey(run.projectId, repositoryId, server), queuedAt)),
              promoting: (provisional: RunPrimary) => (held(), this.promoting(run, provisional)),
              demoting: () => (held(), this.demoting(run))
            },
            stacks: this.stackSlotsFor(run, mine),
            subruns: { start: (workflowId: string, inputs: Record<string, unknown>) => (held(), this.startChild(run, node, workflowId, inputs)) }
          }
        : {}),
      ...(woken ? { woken } : {})
    }
  }

  /**
   * W5: reads what the step's expressions need (`need`: remoteReads of its node) of its linked ticket
   * and PR, both at once; a read of the same ticket or PR by this run within READ_CACHE_MS is reused.
   * A root that isn't linked is not read (it stays null). Records on the step when each read it used
   * was made, a read that worked included when the other failed; then throws the first failure (the
   * ticket's before the PR's), or CANT_READ without env.reads. A root relinked while it was read fails
   * the step ("the ticket changed while it was being read"); that read is neither cached nor recorded.
   */
  private async remoteFor(run: WorkflowRun, need: { ticket: boolean; pr: boolean }, step: StepRecord, signal: AbortSignal): Promise<RemoteValues> {
    const linked = linkedOf(this.view(run.projectId), run.subject)
    const ticketId = need.ticket ? linked.ticket : null
    const prUrl = need.pr ? linked.pr : null
    if (!ticketId && !prUrl) return {}
    const reads = this.deps.env.reads
    let cache = this.readCache.get(run.id)
    if (!cache) this.readCache.set(run.id, (cache = { projectId: run.projectId }))
    const kept = cache
    const take = async <T>(hit: Cached<T> | undefined, key: string, read: (r: NonNullable<WorkflowEnv['reads']>) => Promise<T>): Promise<Cached<T>> => {
      if (hit && hit.key === key && this.deps.env.now() - hit.at < READ_CACHE_MS) return hit
      if (!reads) throw new Error(CANT_READ)
      const value = await read(reads)
      return { key, at: this.deps.env.now(), value }
    }
    const [ticket, pr] = await Promise.allSettled([
      ticketId ? take(kept.ticket, ticketId, (r) => r.ticket(run.projectId, ticketId, signal)) : undefined,
      prUrl ? take(kept.pr, prUrl, (r) => r.pr(run.projectId, prUrl, signal)) : undefined
    ])
    // Relinked while it was read: that read is not used, cached or recorded, and the step fails
    const now = linkedOf(this.view(run.projectId), run.subject)
    const changed: string[] = []
    if (ticketId && now.ticket !== ticketId) changed.push('the ticket changed while it was being read')
    if (prUrl && now.pr !== prUrl) changed.push('the pull request changed while it was being read')
    const out: RemoteValues = {}
    const at: NonNullable<StepRecord['reads']> = {}
    if (ticket.status === 'fulfilled' && ticket.value && now.ticket === ticketId) {
      kept.ticket = ticket.value
      out.ticket = { id: ticket.value.key, details: ticket.value.value }
      at.ticket = ticket.value.at
    }
    if (pr.status === 'fulfilled' && pr.value && now.pr === prUrl) {
      kept.pr = pr.value
      out.pr = { url: pr.value.key, details: pr.value.value }
      at.pr = pr.value.at
    }
    if (Object.keys(at).length > 0) step.reads = at
    for (const r of [ticket, pr]) if (r.status === 'rejected') throw r.reason
    if (changed.length > 0) throw new Error(changed[0])
    return out
  }

  private apply(run: WorkflowRun, node: WorkflowNode, step: StepRecord, result: NodeResult): void {
    if (result.inputs) step.inputs = result.inputs
    if (result.sessionId) step.sessionId = result.sessionId
    if (result.outputs) step.outputs = result.outputs
    if ('decision' in result && result.decision) step.decision = result.decision
    if (result.progress) step.progress = result.progress
    // 2c-1: where the step ran, and the worker sessions the run now holds (saved with the run)
    if ('server' in result && result.server) step.server = result.server
    if ('workerSessions' in result && result.workerSessions?.length) {
      run.workerSessions = {
        ...run.workerSessions,
        ...Object.fromEntries(result.workerSessions.map((w) => [w.sessionId, { nodeId: node.id, workerId: w.workerId, name: w.name }]))
      }
    }
    if ('again' in result) {
      // W7b: the same record runs again in the run's next loop (the resume that returned it kicks the run; a loop that is
      // still moving runs again through kick's `again`)
      step.status = 'running'
      run.status = 'running'
      this.continuing.add(run.id)
      this.save(run)
      return
    }
    if ('wait' in result) {
      step.status = 'waiting'
      run.status = 'waiting'
      run.wait = result.wait
      this.save(run)
      this.arm(run)
      return
    }
    Object.assign(step, { status: 'succeeded', port: result.port, endedAt: this.deps.env.now() })
    const held = run.primary
    if (result.holdGone && held) {
      // W6b: a Return with nothing to return (the main checkout left the branch): the run follows its branch
      const at = this.dropHold(run, held)
      step.outputs = { worktreeId: at?.id ?? null, notes: [nothingToReturn(held.branch, at)] }
    } else {
      const from = run.subject?.worktreeId
      if (result.subject) run.subject = result.subject
      // W6b: the runs queued behind it on that worktree follow it (a Promote or Return removed the worktree)
      if (HOLD_KINDS.has(node.kind)) this.followSubject(run, from)
      // W6b: Promote takes the main checkout, Return gives it back (the next run in line may take it then)
      if (result.primary === null) delete run.primary
      else if (result.primary) run.primary = result.primary
    }
    // W5: the run changed its ticket's status (or assignee), so its ticket read is stale: the next step reads again
    if (node.kind === 'action.setTicketStatus' || node.kind === 'action.setTicketAssignee') delete this.readCache.get(run.id)?.ticket
    if (node.kind === 'logic.end') {
      const failed = node.config.outcome === 'failed'
      return this.end(run, failed ? 'failed' : 'succeeded', failed ? `${node.id}: ended as failed` : undefined)
    }
    this.save(run)
    if (held && !run.primary) void this.checkKey(primaryKey(run.projectId, held.repositoryId, held.server?.id))
  }

  private failStep(run: WorkflowRun, node: WorkflowNode, step: StepRecord, err: unknown): void {
    const message = messageOf(err)
    const outputs = (err as { outputs?: Record<string, unknown> } | null)?.outputs
    const decision = (err as { decision?: StepRecord['decision'] } | null)?.decision
    // W7b: Work through findings' place when it failed
    const progress = (err as { progress?: StepRecord['progress'] } | null)?.progress
    Object.assign(step, { status: 'failed', error: message, endedAt: this.deps.env.now(), ...(outputs ? { outputs } : {}), ...(decision ? { decision } : {}), ...(progress ? { progress } : {}) })
    const onError = node.onError ?? 'fail'
    if (onError === 'fail') this.end(run, 'failed', `${node.id}: ${message}`)
    else {
      step.port = onError === 'route' ? 'error' : portsOf(node)[0]
      this.save(run)
    }
  }

  /**
   * W6b: the run no longer holds its main checkout (it is on another branch now). The run no longer points at the main
   * checkout (the next run in line may promote into it): it follows its branch to the worktree that has it now (e.g.
   * returned from a window), or has no worktree (later worktree steps fail). The caller saves.
   */
  private dropHold(run: WorkflowRun, held: RunPrimary): { id: string; path: string } | undefined {
    const from = run.subject?.worktreeId
    delete run.primary
    let at: { id: string; path: string } | undefined
    try {
      // 2c-2b: the combined view: the branch may be on a worker's row
      const repo = this.view(run.projectId).repositories.find((r) => r.id === held.repositoryId)
      // on the held main checkout's own server only: another server's worktree on the same branch is another checkout
      at = repo?.worktrees.find((w) => !w.isMain && !w.missing && w.branch === held.branch && w.server?.id === held.server?.id)
    } catch {
      // The project is gone: no worktree to follow
    }
    run.subject = at ? { repositoryId: held.repositoryId, worktreeId: at.id } : null
    this.followSubject(run, from)
    return at
  }

  /**
   * W6b: the run's subject moved from worktree `from` (a Promote, Return, automatic return or dropped hold): the runs of
   * its workflow queued behind it (same concurrency key) on that worktree follow it, since worktree ids aren't reused and
   * the old one is gone. Their concurrency key stays. A run left with no worktree leaves them as they are.
   */
  private followSubject(run: WorkflowRun, from: string | undefined): void {
    const to = run.subject
    if (!from || !to || to.worktreeId === from) return
    const key = keyOf(run)
    for (const q of this.deps.runs.active()) {
      if (q.projectId !== run.projectId || q.workflowId !== run.workflowId || q.status !== 'queued' || keyOf(q) !== key || q.subject?.worktreeId !== from) continue
      q.subject = { ...to }
      this.save(q)
    }
  }

  // ——— waiting ———

  /**
   * Arms the run's timer and, for a session wait, resumes at once if the session has already settled
   * (for a needsBusy wait, only once it has been busy since the wait began), has exited (no agent runs
   * it: after a restart too) or is gone; a session already busy counts as busy seen. W7a: for a `sessions` wait, every
   * session not yet settled that has already settled, exited or is gone counts as settled at once (and resumes it when
   * that was the last). W8: settled is `settles`' (done only with no open decision); a `sessions` wait's busyNeeded
   * session busy now leaves busyNeeded, one still in it counts only when gone, exited or no agent runs it.
   */
  private arm(run: WorkflowRun): void {
    const wait = run.wait
    // After stop() the run stays waiting in the store; recover() arms it on the next start
    if (!wait || this.stopped) return
    // Run handling: a pause has no timer and nothing to look at; resumeRun() moves it on
    if (wait.kind === 'paused') return
    const at = wait.kind === 'time' ? wait.at : wait.timeoutAt
    const event: WaitEvent = wait.kind === 'time' ? { kind: 'time' } : { kind: 'timeout' }
    this.disarm(run.id)
    // A Request decision without a time limit has no timer: it waits for its answer (or a cancel) alone
    if (at !== undefined) this.armed.set(run.id, this.timers.set(() => this.resume(run, event), Math.max(0, at - this.deps.env.now())))
    this.checkSessionWait(run)
    if (wait.kind === 'run') {
      // Run workflow: a child that ended before the wait began, or while the server was down, settles it now
      // (one still holding a main checkout or stopping its stacks settles it once that is done: startQueuedAfter wakes the parents)
      const child = this.deps.runs.get(run.projectId, wait.runId)
      if (!child) this.resume(run, { kind: 'run', status: 'gone' })
      else if (childSettled(child) && !child.stacks?.length && !this.returning.has(child.id) && !this.stoppingStacks.has(child.id)) this.childEnded(run, child)
    }
    if (isQueueWait(wait)) {
      // W6b: its timer is its time limit (above); its turn comes from the poll and nudges (worktree changes; stack slots:
      // run-end stops and Stop stack steps)
      this.schedulePoll()
      void this.checkKey(waitKey(run.projectId, wait))
    }
  }

  /**
   * The session checks of arm (2c-1: also run by onWorkerState when a worker is back): a `session` or `sessions` wait
   * whose sessions already ended, settled or are gone resumes now; a session on an offline worker keeps waiting
   */
  private checkSessionWait(run: WorkflowRun): void {
    const wait = run.wait
    if (!wait) return
    if (wait.kind === 'session') {
      // 2c-1: a session on an offline worker keeps waiting (its step shows the note); onWorkerState checks again
      if (this.offlineWorkerOf(run.projectId, wait.sessionId)) return this.markOffline(run, true)
      this.markOffline(run, false)
      const found = this.deps.env.sessionStatus(run.projectId, wait.sessionId)
      const status = found?.status
      // Gone, exited, or no agent runs it (stopped, or not resumed since a restart): it has ended, as
      // `session.stopped` says while the server is up. A complete session no agent runs keeps
      // `complete`, unless the wait needs it to take up a prompt it never will.
      const ended = !found || status === 'exited' || (!found.running && (status !== 'complete' || (wait.needsBusy === true && !wait.busySeen)))
      if (ended || status === undefined) this.resume(run, { kind: 'session', status: 'exited' })
      else if ((!wait.needsBusy || wait.busySeen) && settles(status, found.decision === true)) this.resume(run, { kind: 'session', status: status as SessionEnd })
      else if (BUSY.has(status) && wait.needsBusy && !wait.busySeen) {
        // Already busy with the prompt (its working event may have come before the wait began)
        wait.busySeen = true
        this.save(run)
      }
    }
    if (wait.kind === 'sessions') {
      // 2c-1: sessions on an offline worker keep waiting (the step shows the note); onWorkerState checks again
      const down = wait.sessionIds.filter((id) => !wait.settled.includes(id) && this.offlineWorkerOf(run.projectId, id) !== undefined)
      this.markOffline(run, down.length > 0)
      // W7a: sessions that settled before the wait began or while the server was down, or that are gone or no agent runs,
      // count now; those already settled stay so (after a restart too)
      // W8: one whose answered decision needs a new turn and is busy now has started it
      const started = (wait.busyNeeded ?? []).filter((id) => BUSY.has(this.deps.env.sessionStatus(run.projectId, id)?.status ?? ''))
      for (const id of started) this.unneedBusy(wait, id)
      if (started.length > 0) this.save(run)
      const ended = wait.sessionIds.filter((id) => !wait.settled.includes(id) && !down.includes(id) && sessionEnded(this.deps.env.sessionStatus(run.projectId, id), wait.busyNeeded?.includes(id)))
      if (ended.length > 0) this.settle(run, ended)
    }
  }

  /** 2c-1: the worker a session of an active run belongs to, when that worker is offline now */
  private offlineWorkerOf(projectId: string, sessionId: string): string | undefined {
    for (const run of this.deps.runs.active()) {
      if (run.projectId !== projectId) continue
      const entry = run.workerSessions?.[sessionId]
      if (entry && this.deps.env.workerState?.(projectId, entry.workerId) === 'offline') return entry.workerId
    }
    return undefined
  }

  /** 2c-1: the waiting step's offline note (StepRecord.offline), saved when it changes */
  private markOffline(run: WorkflowRun, offline: boolean): void {
    const step = run.steps.at(-1)
    if (!step || (step.offline === true) === offline) return
    if (offline) step.offline = true
    else delete step.offline
    this.save(run)
  }

  /**
   * 2c-1: a worker went offline or came back (WorkerSessionWatch, after the reconnect's session events). Waits on its
   * sessions: the offline note on, or off and checked again (a session that ended while it was away, or is gone, resumes)
   */
  onWorkerState(projectId: string, workerId: string, offline: boolean): void {
    if (this.stopped) return
    const look = new Set<string>()
    for (const run of this.deps.runs.active()) {
      if (run.projectId !== projectId || run.status !== 'waiting') continue
      const wait = run.wait
      if (isQueueWait(wait) && wait.server === workerId) {
        // 2c-2b: a Promote or Start stack in line for a worker's main checkout or slots: the note, then a look once back
        this.markOffline(run, offline)
        if (!offline) look.add(waitKey(run.projectId, wait))
        continue
      }
      if (!wait || (wait.kind !== 'session' && wait.kind !== 'sessions')) continue
      const ids = wait.kind === 'session' ? [wait.sessionId] : wait.sessionIds
      if (!ids.some((id) => run.workerSessions?.[id]?.workerId === workerId)) continue
      if (offline) this.markOffline(run, true)
      else {
        this.markOffline(run, false)
        this.checkSessionWait(run)
      }
    }
    // 2c-2b: a main checkout with a left return, or stack slots with a left stop, look once that is done (runPending), not before
    for (const key of look) if (!this.heldByPending(key)) void this.checkKey(key)
    if (!offline) void this.runPending(projectId, workerId)
  }

  /** 2c-2b: a worker's rows changed (WorkerSessionWatch worker.rows): runs waiting for its main checkout look again */
  onWorkerRows(projectId: string, workerId: string): void {
    if (this.stopped) return
    const keys = new Set<string>()
    for (const run of this.deps.runs.active()) {
      const wait = run.wait
      if (run.projectId === projectId && run.status === 'waiting' && wait?.kind === 'primary' && wait.server === workerId) keys.add(waitKey(projectId, wait))
    }
    for (const key of keys) void this.checkKey(key)
  }

  /**
   * 2c-2b: a worker was detached (WorkerSessionWatch worker.detached): a run in line for its main checkout or stack
   * slots can't get them; its step fails, naming the worker (Promote's and Start stack's records name it from their start)
   */
  onWorkerDetached(projectId: string, workerId: string): void {
    if (this.stopped) return
    for (const run of this.deps.runs.active()) {
      const wait = run.wait
      if (run.projectId !== projectId || run.status !== 'waiting' || !isQueueWait(wait) || wait.server !== workerId) continue
      const name = run.steps.at(-1)?.server?.name ?? workerId
      this.resume(run, { kind: 'workerGone', name })
    }
    // 2c-2b: its left run-end work can't be done any more (one being done now says itself how it went)
    const key = `${projectId}\n${workerId}`
    const left = (this.pending.get(key) ?? []).filter((w) => !this.pendingActive.has(w))
    if (this.pendingRunning.has(key)) this.pending.set(key, (this.pending.get(key) ?? []).filter((w) => this.pendingActive.has(w)))
    else this.pending.delete(key)
    for (const work of left) {
      const gone = (name: string): string => `${name} is no longer attached to this project`
      this.noteOn(
        projectId,
        work.runId,
        work.kind === 'stop'
          ? `Couldn't stop the dev stack of ${work.stack.branch}: ${gone(work.stack.server.name)}`
          : `Couldn't return ${work.held.branch} from ${work.held.server.name}'s main checkout: ${gone(work.held.server.name)}`
      )
    }
  }

  /** 2c-2b, tests: how much run-end work waits for the worker */
  pendingOn(projectId: string, workerId: string): number {
    return this.pending.get(`${projectId}\n${workerId}`)?.length ?? 0
  }

  private addPending(projectId: string, workerId: string, work: PendingWork): void {
    const key = `${projectId}\n${workerId}`
    this.pending.set(key, [...(this.pending.get(key) ?? []), work])
  }

  /**
   * 2c-2b: a run-end call to a worker failed because the worker dropped during it (NOT_CONNECTED, and not detached): the
   * work is left for its return. A worker already back meanwhile does it now (runPending checks it is online)
   */
  private leaveForReturn(projectId: string, workerId: string, code: unknown): boolean {
    if (code !== 'NOT_CONNECTED' || this.deps.env.workerState?.(projectId, workerId) === 'gone') return false
    queueMicrotask(() => void this.runPending(projectId, workerId))
    return true
  }

  /**
   * 2c-2b: whether `key`, a worker's main checkout or stack slots, has left run-end work, waiting or being done: a
   * return for that main checkout, or a stop of one of the worker's stacks. Its line waits for it, so a Promote never
   * goes in before the branch left there is given back, and a Start stack never adopts (or counts a slot by) a stack
   * that is about to be taken down
   */
  private heldByPending(key: string): boolean {
    const [projectId, repositoryId, server] = key.split('\n')
    if (!server || server === 'home') return false
    const left = this.pending.get(`${projectId}\n${server}`) ?? []
    if (repositoryId === '#stacks') return left.some((w) => w.kind === 'stop')
    return left.some((w) => w.kind === 'return' && w.held.repositoryId === repositoryId)
  }

  /** A note on the run, if it is still stored (a run deleted meanwhile: the work was still done) */
  private noteOn(projectId: string, runId: string, note: string, edit?: (run: WorkflowRun) => void): void {
    const run = this.deps.runs.get(projectId, runId)
    if (!run) return
    edit?.(run)
    addRunNote(run, note)
    this.save(run)
  }

  /**
   * 2c-2b: the worker is back: its left stops and returns are tried now, once each, one at a time, each with its note.
   * A worker that goes offline again meanwhile keeps the rest for its next return. Never rejects
   */
  private async runPending(projectId: string, workerId: string): Promise<void> {
    const key = `${projectId}\n${workerId}`
    if (this.stopped || this.pendingRunning.has(key)) return
    this.pendingRunning.add(key)
    try {
      for (;;) {
        const work = this.pending.get(key)?.[0]
        if (!work || this.stopped || this.deps.env.workerState?.(projectId, workerId) !== 'online') return
        this.pendingActive.add(work)
        let again = false
        try {
          again = (await this.doPending(projectId, workerId, work)) === 'again'
        } finally {
          this.pendingActive.delete(work)
          const rest = (this.pending.get(key) ?? []).filter((w) => w !== work)
          // The worker dropped again during it: it stays first, for the worker's next return (not when the project
          // was deleted meanwhile)
          const keep = again && this.pending.has(key)
          if (keep) this.pending.set(key, [work, ...rest])
          else if (rest.length) this.pending.set(key, rest)
          else this.pending.delete(key)
          if (!keep) void this.checkKey(work.kind === 'stop' ? stackKey(projectId, workerId) : primaryKey(projectId, work.held.repositoryId, workerId))
        }
        // Not tried again now: the worker's offline event (then its return) comes after
        if (again) return
      }
    } catch (err) {
      this.log(`[workflows] the run-end work left for worker ${workerId}: ${messageOf(err)}`)
    } finally {
      this.pendingRunning.delete(key)
    }
  }

  /**
   * 2c-2b: one left stop or return, with its note. 'again', with no note: the worker dropped again during it (and isn't
   * detached), so it stays left for its next return. Never rejects
   */
  private async doPending(projectId: string, workerId: string, work: PendingWork): Promise<'again' | undefined> {
    const droppedAgain = (code: unknown): boolean => code === 'NOT_CONNECTED' && this.deps.env.workerState?.(projectId, workerId) !== 'gone'
    const stored = this.deps.runs.get(projectId, work.runId)
    const reason = stored ? runReason(stored) : 'a workflow run ended'
    try {
      if (work.kind === 'stop') {
        const { stack } = work
        // A stack no longer up (stopped by hand meanwhile) is as good as stopped
        const status = (await this.deps.env.call(projectId, 'stack.status', { worktreeId: stack.worktreeId }, reason).catch(() => null)) as StackStatus | null
        const st = status && stackState(status)
        const code = st && st !== 'starting' && st !== 'running' ? 0 : await this.deps.env.call(projectId, 'stack.down', { worktreeId: stack.worktreeId }, reason)
        this.noteOn(projectId, work.runId, code === 0 ? `Stopped the dev stack of ${stack.branch} (${stack.server.name} is back)` : `Couldn't stop the dev stack of ${stack.branch}: stack.sh down exited with code ${String(code)}`)
        return undefined
      }
      const { held } = work
      const where = `${held.server.name}'s main checkout`
      const outcome = await giveBack(this.deps.env, { id: work.runId, projectId, ...(work.workerSessions ? { workerSessions: work.workerSessions } : {}) }, held, reason)
      if (outcome.kind === 'returned') {
        this.noteOn(projectId, work.runId, `Returned ${held.branch} from ${where} to ${outcome.path}`, (run) => {
          const from = run.subject?.worktreeId
          run.subject = { repositoryId: held.repositoryId, worktreeId: outcome.worktreeId }
          this.followSubject(run, from)
        })
      } else if (outcome.kind === 'moved') {
        this.noteOn(projectId, work.runId, nothingToReturn(held.branch, undefined))
      } else if (droppedAgain(outcome.code)) {
        return 'again'
      } else {
        this.noteOn(projectId, work.runId, `Couldn't return ${held.branch} from ${where}: ${outcome.message}`)
      }
    } catch (err) {
      if (droppedAgain((err as { code?: unknown } | null)?.code)) return 'again'
      const what = work.kind === 'stop' ? `stop the dev stack of ${work.stack.branch}` : `return ${work.held.branch} from ${work.held.server.name}'s main checkout`
      const message = (err as { code?: unknown } | null)?.code === 'NOT_FOUND' && work.kind === 'stop' ? 'its worktree is gone' : messageOf(err)
      this.noteOn(projectId, work.runId, `Couldn't ${what}: ${message}`)
    }
  }

  private disarm(runId: string): void {
    const h = this.armed.get(runId)
    if (h !== undefined) this.timers.clear(h)
    this.armed.delete(runId)
  }

  /** Resumes a waiting run with what it waited for (re-read from the store: `stale` may be old) */
  private resume(stale: WorkflowRun, event: WaitEvent): void {
    if (this.stopped) return
    try {
      const run = this.deps.runs.get(stale.projectId, stale.id)
      if (!run || run.status !== 'waiting') {
        // Gone from the store (or no longer waiting): its timer, if any, is stale
        this.disarm(stale.id)
        return
      }
      if (event.kind === 'session' && !SETTLED.has(event.status)) return
      this.disarm(run.id)
      const step = run.steps.at(-1)
      const node = step && this.nodeOf(run, step.nodeId)
      if (!step || !node) return this.end(run, 'failed', 'internal error: the waiting step is missing')
      // 2c-1: the offline note is about the wait; a step that resumed (its time limit, a cancel) no longer waits
      delete step.offline
      run.status = 'running'
      const wait = run.wait
      delete run.wait
      if (event.kind === 'decision' && event.answeredBy) step.answeredBy = event.answeredBy
      // Approve each step: the gate's answer runs the waiting step or stops the run; the step's own handler isn't asked
      if (event.kind === 'decision' && isGateWait(wait)) return this.passGate(run, step, event)
      try {
        const handler = this.handlers[node.kind]
        // W7a: the handler sees the wait it left (a `sessions` wait's settled sessions)
        const result: NodeResult = handler.resume ? handler.resume({ ...this.contextFor(run, node), ...(wait ? { wait } : {}) }, event) : { port: 'next' }
        this.apply(run, node, step, result)
      } catch (err) {
        this.failStep(run, node, step, err)
      }
      if (run.status === 'running') this.kick(run)
      else this.notify(run)
      // W6b: a queue wait (primary, stackSlot) that timed out leaves the queue: the next in line may go
      if (isQueueWait(wait)) void this.checkKey(waitKey(run.projectId, wait))
    } catch (err) {
      this.internalError(stale, err)
    }
  }

  /** Approve each step: Run step / Run the rest run the waiting record in the run's next loop; Stop run cancels the run */
  private passGate(run: WorkflowRun, step: StepRecord, event: Extract<WaitEvent, { kind: 'decision' }>): void {
    const now = this.deps.env.now()
    if (event.key === GATE_STOP) {
      if (event.answeredBy) {
        const { kind: _, ...caller } = event.answeredBy
        run.cancelledBy = caller
      }
      Object.assign(step, { status: 'cancelled', endedAt: now })
      return this.end(run, 'cancelled')
    }
    if (event.key === GATE_REST) delete run.stepApproval
    Object.assign(step, { status: 'running', startedAt: now, approval: { key: event.key === GATE_REST ? 'rest' : 'run', by: event.by, at: now } })
    this.approved.add(run.id)
    this.save(run)
    this.kick(run)
  }

  private recoverRunning(run: WorkflowRun): void {
    const step = run.steps.at(-1)
    if (step && step.status === 'waiting') return this.interrupt(run)
    if (step && step.status === 'running') {
      const node = this.nodeOf(run, step.nodeId)
      // W6b: a Promote that was only looking (its promote never began) goes back in line where it was; an expired
      // time limit fires at once
      if (node?.kind === 'action.promote' && step.promotingAt === undefined && run.subject) {
        const queuedAt = step.startedAt
        // 2c-2b: a worker's row waits in that worker's own line. The step's record names it from the step's start: after
        // a restart the worker has no rows in the view until its first snapshot comes
        const server = step.server?.id ?? subjectWorktree(this.view(run.projectId), run.subject)?.worktree.server?.id
        run.wait = { kind: 'primary', repositoryId: run.subject.repositoryId, queuedAt, timeoutAt: queuedAt + minutes(node.config.timeoutMinutes, 60) * 60_000, ...(server ? { server } : {}) }
        step.status = 'waiting'
        run.status = 'waiting'
        this.save(run)
        return this.armRecovered(run)
      }
      // Stack slots: a Start stack that was only looking (its stack.up never began) goes back in line where it was, as
      // Promote's; one whose stack.up began is interrupted below (its run's stacks are stopped then)
      if (node?.kind === 'action.startStack' && step.stackStartingAt === undefined && run.subject) {
        const queuedAt = step.startedAt
        // 2c-2b: back in its own server's line (the step's record names it, as Promote's)
        const server = step.server?.id ?? subjectWorktree(this.view(run.projectId), run.subject)?.worktree.server?.id
        run.wait = { kind: 'stackSlot', queuedAt, timeoutAt: queuedAt + minutes(node.config.timeoutMinutes, 60) * 60_000, ...(server ? { server } : {}) }
        step.status = 'waiting'
        run.status = 'waiting'
        this.save(run)
        return this.armRecovered(run)
      }
      if (node && NODE_DEFS[node.kind].sideEffects) return this.interrupt(run)
      // Run handling: its node runs again, whatever the edges say (a Retry step or Run from here chose it, maybe after a rewire)
      run.steps.pop()
      run.startAt = { nodeId: step.nodeId }
      this.save(run)
    }
    this.kick(run)
  }

  /**
   * 2c-2b, recovery: arms a waiting run. A queue wait on a worker (Promote, Start stack) shows the offline note while the
   * worker is offline (onWorkerState clears it once it is back); a worker that is gone fails it as detached
   */
  private armRecovered(run: WorkflowRun): void {
    const wait = run.wait
    if (isQueueWait(wait) && wait.server) {
      const state = this.deps.env.workerState?.(run.projectId, wait.server)
      if (state === 'gone') return this.resume(run, { kind: 'workerGone', name: run.steps.at(-1)?.server?.name ?? wait.server })
      this.markOffline(run, state === 'offline')
    }
    this.arm(run)
  }

  /** A run left in a state recovery can't continue from: its last step is interrupted and the run fails */
  private interrupt(run: WorkflowRun): void {
    const step = run.steps.at(-1)
    if (step) Object.assign(step, { status: 'interrupted', error: 'the server stopped during this step', endedAt: this.deps.env.now() })
    this.end(run, 'failed', `${step?.nodeId ?? 'run'}: the server stopped during this step`)
  }

  // ——— the queues: a main checkout's (W6b) and the project's stack slots ———

  /** The runs waiting in the key's queue, first in line first */
  private waitingFor(key: string): WorkflowRun[] {
    return this.deps.runs
      .active()
      .filter((r) => queueKeyOf(r) === key)
      .sort((a, b) => queuedOf(a) - queuedOf(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  /** PrimaryQueue.claim (a main checkout's key) and StackSlots.claim (the project's stack key) for `run` (nodes.ts) */
  private claim(run: WorkflowRun, key: string, queuedAt: number): boolean {
    if (this.stopped) return false
    const holder = this.taking.get(key)
    if (holder !== undefined) return holder === run.id
    // 2c-2b: a worker's main checkout with a left return, or its stack slots with a left stop: that goes first
    // (runPending looks again once it is done)
    if (this.heldByPending(key)) return false
    if (this.waitingFor(key).some((r) => r.id !== run.id && aheadOf(r, queuedAt, run.id))) return false
    this.taking.set(key, run.id)
    return true
  }

  /**
   * The turns `runId` took are over (its step ended, or the run did): the next in line may go. `run`: the run as its
   * step left it; when it went back to waiting in that queue (it looked and the checkout was busy, or no stack slot was
   * free), no look follows at once (the poll and nudges do), so a checkout flapping between free and busy doesn't wake it
   * over and over. Stack slots: `keep`, a key whose turn stays (a Start stack whose stack.up may still be running)
   */
  private releaseTakes(runId: string, run?: WorkflowRun, keep?: string): void {
    for (const [key, id] of [...this.taking]) {
      if (id !== runId || key === keep) continue
      this.taking.delete(key)
      const back = run !== undefined && queueKeyOf(run) === key
      if (!back) void this.checkKey(key)
    }
  }

  /**
   * Stack slots: Start stack's and Stop stack's StackSlots for `run` (nodes.ts). `run` is the loop's copy: while the run
   * is running, the stacks change on it (the loop saves it later); once it has ended (a cancel while the step ran), on
   * the stored ended run, so the stale running copy is never saved over it
   */
  private stackSlotsFor(run: WorkflowRun, mine: () => boolean = () => true): StackSlots {
    // 2c-2b: each server's slots have their own queue
    const key = (server?: string): string => stackKey(run.projectId, server)
    // Run handling: a loop a hand action detached holds a stale copy (see contextFor): nothing is written, no turn taken
    const held = (): void => {
      if (!mine()) throw new Error(TAKEN_BY_HAND)
    }
    return {
      claim: (queuedAt, server) => (held(), this.claim(run, key(server), queuedAt)),
      starting: () => {
        held()
        const step = run.steps.at(-1)
        if (!step) return
        this.stackUp.add(run.id)
        step.stackStartingAt = this.deps.env.now()
        this.save(run)
      },
      record: (stack: RunStack) => {
        if (mine()) this.editStacks(run, (list) => [...list.filter((s) => s.worktreeId !== stack.worktreeId), stack])
      },
      release: (server) => {
        // Run handling: the detach released its turns; a turn under its key now is another loop's
        if (!mine()) return
        this.stackUp.delete(run.id)
        const k = key(server)
        if (this.taking.get(k) !== run.id) return
        this.taking.delete(k)
        void this.checkKey(k)
      },
      forget: (worktreeId, server) => {
        if (mine()) this.editStacks(run, (list) => list.filter((s) => s.worktreeId !== worktreeId))
        void this.checkKey(key(server))
      },
      // 2c-2b: Start stack polling a stack on a worker that is offline (the loop's copy: the run is running)
      offline: (on) => {
        if (mine()) this.markOffline(run, on)
      },
      stopLeft: (worktreeId, server) =>
        server !== undefined && (this.pending.get(`${run.projectId}\n${server}`) ?? []).some((w) => w.kind === 'stop' && w.stack.worktreeId === worktreeId)
    }
  }

  /**
   * Stack slots: changes the run's stacks with `edit` (an empty list drops the field) and stores them at once: on the
   * loop's copy `run` while the run is running, else on the stored copy (see stackSlotsFor). A run gone from the store
   * changes nothing
   */
  private editStacks(run: WorkflowRun, edit: (stacks: RunStack[]) => RunStack[]): void {
    const target = this.stillRunning(run) ? run : this.deps.runs.get(run.projectId, run.id)
    if (!target) return
    const left = edit(target.stacks ?? [])
    if (left.length > 0) target.stacks = left
    else delete target.stacks
    this.save(target)
  }

  /**
   * PrimaryQueue.promoting for `run`: its step's promote begins now (stored before env.promote starts), with the hold it
   * will give (provisional: replaced by the promote's own, dropped if it throws)
   */
  private promoting(run: WorkflowRun, provisional: RunPrimary): void {
    const step = run.steps.at(-1)
    if (!step) return
    step.promotingAt = this.deps.env.now()
    run.primary = provisional
    this.save(run)
  }

  /** PrimaryQueue.demoting for `run`: its Return step's demote begins now (stored before env.demote starts) */
  private demoting(run: WorkflowRun): void {
    const step = run.steps.at(-1)
    if (!step) return
    step.demotingAt = this.deps.env.now()
    this.save(run)
  }

  /** W6b: a Promote or Return of the run is running now (what it returns may change the hold) */
  private holdInFlight(runId: string): boolean {
    const kind = this.inFlight.get(runId)
    return kind !== undefined && HOLD_KINDS.has(kind)
  }

  /** Stack slots: a Start stack or Stop stack of the run is running now (what it does may still change the run's stacks) */
  private stackInFlight(runId: string): boolean {
    const kind = this.inFlight.get(runId)
    return kind === 'action.startStack' || kind === 'action.stopStack'
  }

  /**
   * A step that returned (or threw) after its run ended (a cancel mid-step) or the engine stopped: the stored run keeps
   * what the step did to its subject and hold: a promote's hold (a provisional one goes when the promote threw), a
   * Return's release (or, with nothing to return, its dropped hold). Then an ended run still holding gives it
   * back (not while stopped: recovery does, or interrupts a run still running); a released hold lets the queue look.
   * Stack slots: an ended run then stops the stacks it lists (a Start stack recorded its stack before its stack.up; a
   * Stop stack in flight has already taken its stack off the stored run).
   */
  private afterEndedMidStep(stale: WorkflowRun, node: WorkflowNode, step: StepRecord, outcome: { result: NodeResult } | { error: unknown }): void {
    const run = this.deps.runs.get(stale.projectId, stale.id)
    if (!run) return
    const held = run.primary
    let changed = false
    if (!HOLD_KINDS.has(node.kind)) {
      // Only a Promote or Return changes the subject or hold
    } else if ('result' in outcome) {
      const r = outcome.result
      if ('port' in r && r.holdGone) {
        if (held) {
          this.dropHold(run, held)
          changed = true
        }
      } else if ('port' in r && (r.subject || r.primary !== undefined)) {
        const from = run.subject?.worktreeId
        if (r.subject) run.subject = r.subject
        this.followSubject(run, from)
        if (r.primary === null) delete run.primary
        else if (r.primary) {
          run.primary = r.primary
          if (!isActive(run)) addRunNote(run, `${r.primary.branch} was promoted after the run was ${run.status === 'cancelled' ? 'cancelled' : 'over'}`)
        }
        changed = true
      }
    } else if (promoteBegan(node, step)) {
      changed = run.primary !== undefined
      delete run.primary
    }
    if (changed) this.save(run)
    if (isActive(run)) return
    this.stopStacks(run)
    if (run.primary) this.autoReturn(run)
    else {
      if (held) void this.checkKey(primaryKey(run.projectId, held.repositoryId, held.server?.id))
      // end() left the next queued run of the workflow to this (the step could still have changed the hold or the
      // stacks); not while its stacks stop (stopStacks starts it then), and its waiting parents
      this.startQueuedAfter(run)
    }
  }

  /**
   * An ended run that holds a main checkout gives it back, as Return from primary does, and says so in a note; the hold
   * goes whatever happened (a failed return leaves the branch in the main checkout for the user; a main checkout no
   * longer on the branch has nothing to give back). The run's status doesn't change. Then the next run in line may go,
   * and settled() resolves. Never throws.
   */
  private autoReturn(ended: WorkflowRun): void {
    const held = ended.primary
    if (!held || this.stopped || this.returning.has(ended.id)) return
    // 2c-2b: a worker's main checkout while the worker is offline: the branch stays there until it is back (runPending);
    // one detached can't be given back
    const state = held.server ? this.deps.env.workerState?.(ended.projectId, held.server.id) : undefined
    if (held.server && (state === 'offline' || state === 'gone')) {
      const where = `${held.server.name}'s main checkout`
      if (state === 'offline') this.addPending(ended.projectId, held.server.id, { kind: 'return', runId: ended.id, held: { ...held, server: held.server }, ...(ended.workerSessions ? { workerSessions: ended.workerSessions } : {}) })
      this.noteOn(
        ended.projectId,
        ended.id,
        state === 'offline' ? `${held.branch} left in ${where}: offline` : `Couldn't return ${held.branch} from ${where}: ${held.server.name} is no longer attached to this project`,
        (run) => {
          delete run.primary
        }
      )
      this.notify(ended)
      this.startQueuedAfter(ended)
      return
    }
    const where = held.server ? `${held.server.name}'s main checkout` : 'the main checkout'
    const work = (async () => {
      const mine = { id: ended.id, projectId: ended.projectId, ...(ended.workerSessions ? { workerSessions: ended.workerSessions } : {}) }
      const outcome = await giveBack(this.deps.env, mine, held, runReason(ended))
      const run = this.deps.runs.get(ended.projectId, ended.id)
      if (!run) return
      if (outcome.kind === 'returned') {
        delete run.primary
        const from = run.subject?.worktreeId
        run.subject = { repositoryId: held.repositoryId, worktreeId: outcome.worktreeId }
        this.followSubject(run, from)
        addRunNote(run, `Returned ${held.branch} from ${where} to ${outcome.path}`)
      } else if (outcome.kind === 'moved') {
        const at = this.dropHold(run, held)
        addRunNote(
          run,
          held.promoting
            ? `the promote of ${held.branch} didn't go through; nothing to return (the server stopped during it)`
            : nothingToReturn(held.branch, at)
        )
      } else if (held.server && this.leaveForReturn(ended.projectId, held.server.id, outcome.code)) {
        // 2c-2b: the worker dropped during the return: the branch stays there until it is back, as when it was offline
        delete run.primary
        this.addPending(ended.projectId, held.server.id, { kind: 'return', runId: ended.id, held: { ...held, server: held.server }, ...(ended.workerSessions ? { workerSessions: ended.workerSessions } : {}) })
        addRunNote(run, `${held.branch} left in ${where}: offline`)
      } else {
        delete run.primary
        addRunNote(run, `Couldn't return ${held.branch} from ${where}: ${outcome.message}`)
      }
      this.save(run)
    })()
    this.returning.set(
      ended.id,
      work
        .catch((err) => this.log(`[workflows] run ${ended.id}: could not give its main checkout back: ${messageOf(err)}`))
        .finally(() => {
          this.returning.delete(ended.id)
          void this.checkKey(primaryKey(ended.projectId, held.repositoryId, held.server?.id))
          this.notify(ended)
          // The next queued run of its workflow (end() left it to this), once its stacks are stopped too
          this.startQueuedAfter(ended)
        })
        .catch((err) => this.log(`[workflows] run ${ended.id}: ${messageOf(err)}`))
    )
  }

  /**
   * Stack slots: an ended run stops the stacks it started (stack.sh down, one at a time; one already stopping counts as
   * stopped), with a note for each, and drops
   * each from `stacks` whatever happened (a failed stop is the user's to look at, in the note). Then the project's slot
   * queue looks again and settled() resolves. Not while stopped (recovery does it). Never throws.
   */
  private stopStacks(ended: WorkflowRun): void {
    const stacks = ended.stacks
    if (!stacks?.length || this.stopped || this.stoppingStacks.has(ended.id)) return
    const reason = runReason(ended)
    const work = (async () => {
      for (const s of stacks) {
        let note: string
        // 2c-2b: a stack on a worker that is offline is left running until it is back (runPending); one detached can't be stopped
        const state = s.server ? this.deps.env.workerState?.(ended.projectId, s.server.id) : undefined
        if (s.server && state === 'offline') {
          this.addPending(ended.projectId, s.server.id, { kind: 'stop', runId: ended.id, stack: { ...s, server: s.server } })
          note = `Dev stack of ${s.branch} left running: ${s.server.name} offline`
        } else if (s.server && state === 'gone') {
          note = `Couldn't stop the dev stack of ${s.branch}: ${s.server.name} is no longer attached to this project`
        } else {
          try {
            // A stack already stopping (stopped by hand meanwhile) is as good as stopped: stack.down would refuse it. A
            // status look that fails leaves it to stack.down, whose failure is the note
            const status = (await this.deps.env.call(ended.projectId, 'stack.status', { worktreeId: s.worktreeId }, reason).catch(() => null)) as StackStatus | null
            const code = status && stackState(status) === 'stopping' ? 0 : await this.deps.env.call(ended.projectId, 'stack.down', { worktreeId: s.worktreeId }, reason)
            note = code === 0 ? `Stopped the dev stack of ${s.branch}` : `Couldn't stop the dev stack of ${s.branch}: stack.sh down exited with code ${String(code)}`
          } catch (err) {
            const code = (err as { code?: unknown } | null)?.code
            if (s.server && this.leaveForReturn(ended.projectId, s.server.id, code)) {
              // 2c-2b: the worker dropped during the stop: left running until it is back, as when it was offline
              this.addPending(ended.projectId, s.server.id, { kind: 'stop', runId: ended.id, stack: { ...s, server: s.server } })
              note = `Dev stack of ${s.branch} left running: ${s.server.name} offline`
            } else {
              note = code === 'NOT_FOUND' ? `Couldn't stop the dev stack of ${s.branch}: its worktree is gone` : `Couldn't stop the dev stack of ${s.branch}: ${messageOf(err)}`
            }
          }
        }
        // Re-read after each stop: the stored run may have changed meanwhile (an automatic return's note)
        const run = this.deps.runs.get(ended.projectId, ended.id)
        if (!run) return
        const left = (run.stacks ?? []).filter((x) => x.worktreeId !== s.worktreeId)
        if (left.length > 0) run.stacks = left
        else delete run.stacks
        addRunNote(run, note)
        this.save(run)
      }
    })()
    this.stoppingStacks.set(
      ended.id,
      work
        .catch((err) => this.log(`[workflows] run ${ended.id}: could not stop its dev stacks: ${messageOf(err)}`))
        .finally(() => {
          this.stoppingStacks.delete(ended.id)
          // 2c-2b: the queue of every server whose stack it stopped (home's at least, as before)
          for (const server of new Set([undefined, ...stacks.map((x) => x.server?.id)])) void this.checkKey(stackKey(ended.projectId, server))
          this.notify(ended)
          // The next queued run of its workflow (end() left it to this), once its main checkout is given back too
          this.startQueuedAfter(ended)
        })
        .catch((err) => this.log(`[workflows] run ${ended.id}: ${messageOf(err)}`))
    )
  }

  /** Looks at the key's queue, one look at a time per key (a look asked for meanwhile runs once more after it). Never rejects. */
  private async checkKey(key: string): Promise<void> {
    if (this.stopped) return
    if (this.checking.has(key)) {
      this.recheck.add(key)
      return
    }
    this.checking.add(key)
    try {
      do {
        this.recheck.delete(key)
        await this.checkOnce(key)
      } while (this.recheck.has(key) && !this.stopped)
    } catch (err) {
      this.log(`[workflows] the queue ${key.split('\n').join('/')}: ${messageOf(err)}`)
    } finally {
      this.checking.delete(key)
      this.recheck.delete(key)
    }
  }

  /**
   * Wakes the first run in line when nobody is taking the key now and it is free: a main checkout free (env.primaryFree;
   * none: never), or, stack slots, the project under its limit (stack.usage, kept for stackUsage())
   */
  private async checkOnce(key: string): Promise<void> {
    // 2c-2b: left run-end work goes first (runPending looks again once it is done); before wakeStacksUp, so no run
    // adopts a stack a left stop is about to take down
    if (this.heldByPending(key)) return
    // Stack slots: a run whose own worktree's stack is already up needs no slot: it goes, outside the line
    const line = this.waitingFor(key)
    if (line[0]?.wait?.kind === 'stackSlot') await this.wakeStacksUp(key, line)
    if (this.taking.has(key) || this.heldByPending(key)) return
    const first = this.waitingFor(key)[0]
    const wait = first?.wait
    if (!first || !isQueueWait(wait)) return
    const env = this.deps.env
    let free = false
    if (wait.kind === 'stackSlot' || env.primaryBlock || env.primaryFree) {
      try {
        if (wait.kind === 'primary') {
          if (env.primaryBlock) {
            // With its reason, so the runs waiting here can say what blocks them (uncommitted changes, another branch)
            const block = await env.primaryBlock(first.projectId, wait.repositoryId, wait.server)
            free = block === null
            this.setBlocked(key, first.projectId, block)
          } else free = env.primaryFree ? await env.primaryFree(first.projectId, wait.repositoryId, wait.server) : false
        } else {
          // 2c-2b: the worker's own stacks, against home's limit
          const usage = (await env.call(first.projectId, 'stack.usage', wait.server ? { server: wait.server } : {}, 'workflow dev stack slots')) as StackUsage
          this.usage.set(stackKey(first.projectId, wait.server), usage)
          free = stackSlotFree(usage)
        }
        this.freeFailed.delete(key)
      } catch (err) {
        // Logged once until a look works; the poll keeps looking
        if (!this.freeFailed.has(key)) {
          this.log(
            wait.kind === 'primary'
              ? `[workflows] couldn't tell whether the main checkout ${key.split('\n').slice(0, 2).join('/')}${wait.server ? ` on ${wait.server}` : ''} is free: ${messageOf(err)}`
              : `[workflows] couldn't count project ${first.projectId}'s dev stacks: ${messageOf(err)}`
          )
        }
        this.freeFailed.add(key)
      }
    }
    if (!free || this.stopped || this.taking.has(key)) return
    // Re-read: it may have been cancelled, timed out or woken while we looked
    const run = this.deps.runs.get(first.projectId, first.id)
    if (!run || queueKeyOf(run) !== key) {
      // It left the queue while we looked: look again for the next one
      this.recheck.add(key)
      return
    }
    this.wake(run)
  }

  /** Keeps why the main checkout of queue `key` isn't free (null: it is); a change republishes the project's run summaries */
  private setBlocked(key: string, projectId: string, block: PrimaryBlock | null): void {
    const before = this.blocked.get(key)
    if (JSON.stringify(before ?? null) === JSON.stringify(block)) return
    if (block) this.blocked.set(key, block)
    else this.blocked.delete(key)
    this.republish(projectId)
  }

  /** The project's active run summaries (and the last runs among them) again, as they are now: a block changed */
  private republish(projectId: string): void {
    const active = this.deps.runs
      .active()
      .filter((r) => r.projectId === projectId)
      .map((r) => this.summary(r))
    try {
      this.deps.projects.apply(projectId, (d: Project) => {
        for (const w of d.workflows ?? []) {
          const s = w.lastRun && active.find((a) => a.id === w.lastRun!.id)
          if (s) w.lastRun = s
        }
        if (active.length) d.workflowRuns = active
        else delete d.workflowRuns
      })
    } catch (err) {
      this.log(`[workflows] project ${projectId}: could not republish its run summaries: ${messageOf(err)}`)
    }
  }

  /**
   * Stack slots: wakes, without a turn, each run of the stack queue `line` whose subject worktree's stack is starting or
   * running already (started outside the run, or the run's own before a restart): it needs no slot, and its Start stack
   * runs again and takes the already-up path (started false). One look at stack.status each, at once; a look that
   * fails leaves that run in line (the poll looks again). The others keep their places, first come first served.
   */
  private async wakeStacksUp(key: string, line: readonly WorkflowRun[]): Promise<void> {
    const up = await Promise.all(
      line.map(async (r) => {
        const worktreeId = r.subject?.worktreeId
        if (!worktreeId) return false
        try {
          const state = stackState((await this.deps.env.call(r.projectId, 'stack.status', { worktreeId }, 'workflow dev stack slots')) as StackStatus)
          return state === 'starting' || state === 'running'
        } catch {
          return false
        }
      })
    )
    line.forEach((r, i) => {
      if (!up[i] || this.stopped) return
      // Re-read: it may have been cancelled, timed out or woken while we looked
      const run = this.deps.runs.get(r.projectId, r.id)
      if (run && queueKeyOf(run) === key) this.wake(run, false)
    })
  }

  /**
   * The run's turn: it leaves its wait and runs its Promote (stack slots: its Start stack) again (advance), holding the
   * turn until that step ends (a Start stack's: until its stack.up returns). Stack slots: `turn` false wakes a Start
   * stack whose stack is already up without taking the turn (wakeStacksUp)
   */
  private wake(run: WorkflowRun, turn = true): void {
    const wait = run.wait
    if (!isQueueWait(wait)) return
    const step = run.steps.at(-1)
    if (step) step.status = 'running'
    run.status = 'running'
    delete run.wait
    // Saved first: a save that throws leaves no turn taken and the timer armed
    this.save(run)
    this.disarm(run.id)
    // The turn is taken before the loop starts, so the step's claim is its own and no newcomer jumps in meanwhile
    if (turn) this.taking.set(waitKey(run.projectId, wait), run.id)
    this.woken.set(run.id, { projectId: run.projectId, queuedAt: wait.queuedAt, timeoutAt: wait.timeoutAt })
    this.kick(run)
  }

  /** Stack slots: the stack queue key `run` holds the turn of, if any (2c-2b: one per server) */
  private stackTurnOf(run: WorkflowRun): string | undefined {
    const prefix = `${run.projectId}\n#stacks\n`
    for (const [key, id] of this.taking) if (id === run.id && key.startsWith(prefix)) return key
    return undefined
  }

  /** Every QUEUE_POLL_MS while any run waits in a queue (a main checkout's, or stack slots), each such queue looks again */
  private schedulePoll(): void {
    if (this.poll !== undefined || this.stopped) return
    this.poll = this.timers.set(() => {
      this.poll = undefined
      const keys = new Set<string>()
      for (const r of this.deps.runs.active()) {
        const k = queueKeyOf(r)
        if (k !== undefined) keys.add(k)
      }
      if (keys.size === 0) return
      for (const key of keys) void this.checkKey(key)
      this.schedulePoll()
    }, QUEUE_POLL_MS)
  }

  // ——— ending, queue, summaries ———

  private end(run: WorkflowRun, status: 'succeeded' | 'failed' | 'cancelled', error?: string): void {
    // W6b: a Promote or Return still running (a cancel mid-step) may yet change the hold (a promote or demote in flight
    // can't be stopped half-way): its loop gives the hold back when it returns (afterEndedMidStep), not this. Any other
    // step can't change the hold, so the hold is given back at once (even if that step ignores the abort)
    const midStep = this.holdInFlight(run.id)
    // W6b: a promote in flight (it can't be stopped half-way) keeps its turn until it returns: its loop releases it
    // then. Otherwise (a step only looking, or a run woken from its queue wait whose loop hasn't started) it goes now.
    // A Promote only looking (no promotingAt) can't promote after the abort below, so its turn goes at once
    const keepTurn = this.stepping.has(run.id) && run.steps.at(-1)?.promotingAt !== undefined
    // Stack slots: a Start stack whose stack.up runs now (stackUp, until its release) keeps its stack slot turn until it
    // returns (its loop releases it then): stack.up can't be stopped half-way, and a stack still starting may not count in stack.usage
    // yet, so a look now could start one stack too many. One only looking can't start after the abort below: its turn goes
    const keepStackTurn = this.stepping.has(run.id) && this.stackUp.has(run.id)
    this.disarm(run.id)
    this.abortStep(run.id)
    this.readCache.delete(run.id)
    this.woken.delete(run.id)
    this.continuing.delete(run.id)
    this.approved.delete(run.id)
    this.pauses.delete(run.id)
    // Run handling: a loop moving the run drops its generation when it returns (kick), as it still checks it until then
    if (!this.moving.has(run.id)) this.loops.delete(run.id)
    delete run.startAt
    if (!keepTurn) this.releaseTakes(run.id, undefined, keepStackTurn ? this.stackTurnOf(run) : undefined)
    const wait = run.wait
    run.status = status
    delete run.wait
    if (error) run.error = error
    run.endedAt = this.deps.env.now()
    this.save(run)
    // Run handling: saved with any hand note its copy lacked; an ended run's copies are no longer saved by a loop
    this.handNotes.delete(run.id)
    recordWorkflowRun(this.deps.history, run)
    // Stack slots: the stacks it started stop now, unless a Start or Stop stack still runs (its loop stops them when the
    // step returns: afterEndedMidStep)
    if (!this.stackInFlight(run.id)) this.stopStacks(run)
    if (run.primary && !midStep) this.autoReturn(run)
    this.notify(run)
    // W6b: a run giving its main checkout back (or about to: a Promote or Return still in flight) lets the next queued
    // run of its workflow go once that is done (autoReturn or afterEndedMidStep starts it). Stack slots: likewise a run
    // stopping its stacks (or about to: a Start or Stop stack still in flight), so the next run never finds them stopping.
    // Run workflow: its waiting parents go on at the same time (startQueuedAfter wakes them)
    const settling = (midStep && run.primary !== undefined) || (this.stackInFlight(run.id) && !!run.stacks?.length) || this.returning.has(run.id) || this.stoppingStacks.has(run.id)
    if (settling) this.parentsDeferred.set(run.id, run.projectId)
    else this.startQueuedAfter(run)
    // W6b: a run that waited in a queue (a main checkout's, or stack slots) leaves it
    if (isQueueWait(wait)) void this.checkKey(waitKey(run.projectId, wait))
  }

  /**
   * The next queued run of the ended run's workflow, and the runs waiting on it (Run workflow), once the ended run is
   * neither giving its main checkout back nor stopping its stacks (whichever of autoReturn and stopStacks finishes last
   * calls this; after a restart too: arm left its waiting parents to this)
   */
  private startQueuedAfter(ended: WorkflowRun): void {
    if (this.returning.has(ended.id) || this.stoppingStacks.has(ended.id)) return
    this.startQueued(ended.projectId, ended.workflowId, keyOf(ended))
    this.parentsDeferred.delete(ended.id)
    this.wakeParents(ended)
  }

  /** Run workflow: the parents waiting on this run (ended and settled) go on. Never throws */
  private wakeParents(stale: WorkflowRun): void {
    try {
      // Re-read: an automatic return may have moved it to another worktree
      const child = this.deps.runs.get(stale.projectId, stale.id) ?? stale
      for (const r of this.deps.runs.active()) {
        if (r.projectId === child.projectId && r.status === 'waiting' && r.wait?.kind === 'run' && r.wait.runId === child.id) this.childEnded(r, child)
      }
    } catch (err) {
      this.log(`[workflows] run ${stale.id}: could not wake the runs waiting on it: ${messageOf(err)}`)
    }
  }

  /**
   * Run workflow: `parent`'s child ended: it goes on with how. A parent whose worktree is gone (the child promoted it, and
   * its return made a new one) follows the child to its worktree; one whose worktree is still there stays
   */
  private childEnded(parent: WorkflowRun, child: WorkflowRun): void {
    if (parent.subject && child.subject && !this.worktreeExists(parent)) {
      const from = parent.subject.worktreeId
      parent.subject = { ...child.subject }
      this.followSubject(parent, from)
      // Saved before resume: resume re-reads the run from the store
      this.save(parent)
    }
    this.resume(parent, childEnd(child))
  }

  /** Whether the run's subject worktree is still in its project (a gone project: no) */
  private worktreeExists(run: WorkflowRun): boolean {
    try {
      return subjectWorktree(this.view(run.projectId), run.subject) !== undefined
    } catch {
      return false
    }
  }

  /** Starts the oldest queued run for the key, once none of its runs is running or waiting */
  private startQueued(projectId: string, workflowId: string, key: string | null): void {
    if (this.stopped) return
    const active = this.deps.runs.active().filter((r) => r.projectId === projectId && r.workflowId === workflowId && keyOf(r) === key)
    if (active.some((r) => r.status !== 'queued')) return
    const first = active.find((r) => r.status === 'queued')
    if (!first) return
    first.status = 'running'
    this.save(first)
    this.kick(first)
  }

  private notify(run: WorkflowRun): void {
    // W6b: an ended run giving its main checkout back is settled once that is done (autoReturn notifies then), and one
    // holding it while a step still runs (a cancel mid-step) once that step is over (its loop notifies, or autoReturn).
    // Stack slots: likewise an ended run stopping its stacks, or listing stacks while a Start or Stop stack still runs
    if (this.returning.has(run.id) || this.stoppingStacks.has(run.id) || (this.holdInFlight(run.id) && run.primary) || (this.stackInFlight(run.id) && run.stacks?.length)) return
    if (run.status === 'running' && this.moving.has(run.id)) return
    const waiting = this.waiters.get(run.id)
    if (!waiting) return
    this.waiters.delete(run.id)
    const fresh = this.deps.runs.get(run.projectId, run.id) ?? run
    for (const resolve of waiting) resolve(fresh)
  }

  private save(run: WorkflowRun): void {
    // Run handling: a pause or resume made while this copy was out wins (a loop's copy may be older than the action)
    const p = this.pauses.get(run.id)
    if (p !== undefined) {
      if (p) run.paused = structuredClone(p)
      else delete run.paused
    }
    if (!isActive(run)) delete run.paused
    // Run handling: a hand action's note made while this copy was out is kept (as many times as the stored run has it)
    const hand = this.handNotes.get(run.id)
    if (hand) {
      const stored = this.deps.runs.notes(run.projectId, run.id) ?? []
      const count = (list: string[], note: string): number => list.filter((n) => n === note).length
      for (const note of hand) for (let i = count(run.notes ?? [], note); i < count(stored, note); i++) addRunNote(run, note)
    }
    run.updatedAt = this.deps.env.now()
    this.deps.runs.save(run)
    const summary = this.summary(run)
    const mine = this.deps.runs.active().filter((r) => r.projectId === run.projectId)
    const active = mine.map((r) => this.summary(r))
    const pending = pendingDecisionsOf(mine)
    let changed = false
    try {
      this.deps.projects.apply(run.projectId, (d: Project) => {
        const w = d.workflows?.find((x) => x.id === run.workflowId)
        const last = w?.lastRun
        // Run handling: an older run going again (Run from here) is the last run while no other run of the workflow goes
        const again = isActive(run) && !!last && !isActive(last) && run.steps.some((s) => s.manual?.action === 'runFrom')
        const newest = !last || last.id === run.id || isNewer(run, last) || again
        if (w && newest) w.lastRun = summary
        if (active.length) d.workflowRuns = active
        else delete d.workflowRuns
        changed = setPending(d, pending)
      })
    } catch (err) {
      // The project is gone: the run stays in the store until the project's runs are removed.
      this.log(`[workflows] run ${run.id}: ${messageOf(err)}`)
    }
    if (changed) this.deps.onDecisionsChange?.()
  }
}

/** A run's ticket or PR read (W5): what was read, for which ticket id or PR link, and when */
interface Cached<T> {
  key: string
  at: number
  value: T
}
interface ReadCache {
  projectId: string
  ticket?: Cached<TicketRead>
  pr?: Cached<PrRemote>
}

/** A run as lists show it: its status as shown (waiting only on a decision, the main checkout or a stack slot: shownRunStatus) */
export function summaryOf(r: WorkflowRun, blocked?: PrimaryBlock): WorkflowRunSummary {
  const nodeId = r.steps.at(-1)?.nodeId
  return {
    id: r.id, workflowId: r.workflowId, status: shownRunStatus(r), subject: r.subject, by: r.trigger.by, startedAt: r.startedAt, updatedAt: r.updatedAt,
    ...(r.endedAt !== undefined ? { endedAt: r.endedAt } : {}), ...(nodeId ? { nodeId } : {}), ...(r.error ? { error: r.error } : {}),
    ...(r.trigger.test === true ? { test: true as const } : {}), ...(r.paused ? { paused: true as const } : {}),
    ...(blocked ? { blocked } : {})
  }
}

/** The Request decisions these runs wait on, oldest first (then by run id) */
export function pendingDecisionsOf(runs: readonly WorkflowRun[]): PendingWorkflowDecision[] {
  const out: PendingWorkflowDecision[] = []
  for (const r of runs) {
    const wait = r.wait
    const step = r.steps.length - 1
    const record = r.steps[step]
    if (r.status !== 'waiting' || wait?.kind !== 'decision' || record?.status !== 'waiting') continue
    out.push({
      runId: r.id, workflowId: r.workflowId, workflowName: r.workflowName, nodeId: record.nodeId, step,
      question: wait.question, options: wait.options, worktreeId: r.subject?.worktreeId ?? null, since: record.startedAt
    })
  }
  return out.sort((a, b) => a.since - b.since || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
}

/** Sets (or, when empty, removes) the project's pendingDecisions; whether that changed them */
function setPending(d: Project, pending: PendingWorkflowDecision[]): boolean {
  const before = JSON.stringify(d.pendingDecisions ?? [])
  if (pending.length) d.pendingDecisions = pending
  else delete d.pendingDecisions
  return before !== JSON.stringify(pending)
}

/** Newest by start time, then id, so runs started in the same millisecond don't take turns */
function isNewer(a: Pick<WorkflowRun, 'id' | 'startedAt'>, b: Pick<WorkflowRun, 'id' | 'startedAt'>): boolean {
  return a.startedAt > b.startedAt || (a.startedAt === b.startedAt && a.id > b.id)
}

/** The run's concurrency key (a run stored without one: its subject's worktree) */
function keyOf(r: WorkflowRun): string | null {
  return r.concurrencyKey === undefined ? (r.subject?.worktreeId ?? null) : r.concurrencyKey
}

/** W6b: a main checkout's queue key; 2c-2b: per server (a worker's own main checkout has its own line) */
function primaryKey(projectId: string, repositoryId: string, server?: string): string {
  return `${projectId}\n${repositoryId}\n${server ?? 'home'}`
}

/** Stack slots: a server's stack slot queue key in the project (`#` keeps it apart from any repository id); 2c-2b: per server */
function stackKey(projectId: string, server?: string): string {
  return `${projectId}\n#stacks\n${server ?? 'home'}`
}

/** A wait in one of the engine's queues */
type QueueWait = Extract<WaitCondition, { kind: 'primary' | 'stackSlot' }>

/** Run handling: what a detached step's callbacks throw (contextFor) */
const TAKEN_BY_HAND = 'the step was taken by hand'

/** Whether the wait is in one of the engine's queues: a main checkout's (Promote) or the project's stack slots (Start stack) */
const isQueueWait = (w: WaitCondition | undefined): w is QueueWait => w?.kind === 'primary' || w?.kind === 'stackSlot'

/** The key of the queue a wait is in */
const waitKey = (projectId: string, w: QueueWait): string => (w.kind === 'primary' ? primaryKey(projectId, w.repositoryId, w.server) : stackKey(projectId, w.server))

/** The key of the queue a run waits in, if it waits in one */
const queueKeyOf = (r: WorkflowRun): string | undefined => (r.status === 'waiting' && isQueueWait(r.wait) ? waitKey(r.projectId, r.wait) : undefined)

/** A run's place in its queue (its wait's queuedAt); last when it waits in none */
const queuedOf = (r: WorkflowRun): number => (isQueueWait(r.wait) ? r.wait.queuedAt : Number.POSITIVE_INFINITY)

/** W6b: whether waiting run `r` is ahead of a run with this `queuedAt` and `id` (older first, then the lower id) */
function aheadOf(r: WorkflowRun, queuedAt: number, id: string): boolean {
  const q = queuedOf(r)
  return q < queuedAt || (q === queuedAt && r.id < id)
}

/**
 * W6b: a run's place in its queue (1: next): a main checkout's, or, stack slots, its project's dev stack slots. Counts
 * only the runs waiting ahead of it in the same queue (a run taking a turn, holding the checkout or running a stack is
 * not in line); undefined when it waits in none. `workflowRun.get` fills `wait.position` with it.
 */
export function queuePosition(run: WorkflowRun, active: readonly WorkflowRun[]): number | undefined {
  const key = queueKeyOf(run)
  if (key === undefined) return undefined
  const q = queuedOf(run)
  return active.filter((r) => r.id !== run.id && queueKeyOf(r) === key && aheadOf(r, q, run.id)).length + 1
}

/** Run handling: who acted by hand, as StepManual / WorkflowRun.paused keep it */
function actedBy(by: string, at: number, agent: RunCaller | undefined): { by: string; at: number; agent?: RunCaller } {
  return { by, at, ...(agent ? { agent: structuredClone(agent) } : {}) }
}

/**
 * Run handling: who acted by hand, for a run note: "by you" (a client: desktop, web, phone), "by <session> (agent)" or
 * "by an agent" (MCP), and the agent's reason after a colon
 */
export function handByText(by: string, agent: RunCaller | undefined): string {
  const who = agent ? (agent.sessionTitle ? `${agent.sessionTitle} (agent)` : 'an agent') : by === 'mcp' ? 'an agent' : 'you'
  return `by ${who}${agent?.reason ? `: ${agent.reason}` : ''}`
}

/** W6b: adds a note to the run: each cut to MAX_RUN_NOTE characters (code points), at most MAX_RUN_NOTES (the newest kept) */
export function addRunNote(run: Pick<WorkflowRun, 'notes'>, text: string): void {
  const note = Array.from(text).slice(0, MAX_RUN_NOTE).join('')
  run.notes = [...(run.notes ?? []), note].slice(-MAX_RUN_NOTES)
}

/** W6b: the step is a Promote whose promote began (its provisional hold is stored) */
const promoteBegan = (node: WorkflowNode, step: StepRecord): boolean => node.kind === 'action.promote' && step.promotingAt !== undefined

/** W6b: the steps that change a run's hold on a main checkout */
/** 2c-2b: the steps that wait in a queue (a main checkout's, stack slots): their record names the worker from their start */
const QUEUE_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(['action.promote', 'action.startStack'])
const HOLD_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(['action.promote', 'action.returnFromPrimary'])

export function checkRunInputs(defs: WorkflowRun['snapshot']['inputs'], raw: unknown): Record<string, unknown> {
  const given = raw === undefined ? {} : raw
  if (typeof given !== 'object' || given === null || Array.isArray(given)) throw bad('inputs must be an object')
  const values = given as Record<string, unknown>
  for (const key of Object.keys(values)) if (!defs.some((d) => d.key === key)) throw bad(`no input named ${key}`)
  const out: Record<string, unknown> = {}
  for (const d of defs) {
    const v = values[d.key]
    if (v === undefined || v === null || v === '') {
      if (d.required) throw bad(`input ${d.key} is required`)
      out[d.key] = null
      continue
    }
    const ok = d.type === 'string' ? typeof v === 'string' : d.type === 'number' ? typeof v === 'number' && Number.isFinite(v) : d.type === 'boolean' ? typeof v === 'boolean' : typeof v === 'string' && (d.options ?? []).includes(v)
    if (!ok) throw bad(`input ${d.key} must be ${d.type === 'boolean' ? 'true or false' : d.type === 'enum' ? `one of ${(d.options ?? []).join(', ')}` : `a ${d.type}`}`)
    if (d.type === 'string' && (v as string).length > MAX_RUN_INPUT_TEXT) throw bad(`input "${d.key}" is too long (at most ${MAX_RUN_INPUT_TEXT} characters)`)
    out[d.key] = v
  }
  return out
}

/**
 * Run workflow's chain: the workflow ids from this run up through the runs that started it (`startedByRun`), this
 * run's first; at most MAX_RUN_CHAIN + 1 (enough to tell a chain at the limit)
 */
export function runChain(run: Pick<WorkflowRun, 'workflowId' | 'startedByRun'>, get: (runId: string) => Pick<WorkflowRun, 'startedByRun'> | undefined): string[] {
  const out = [run.workflowId]
  let at = run.startedByRun
  while (at && out.length <= MAX_RUN_CHAIN) {
    out.push(at.workflowId)
    at = get(at.runId)?.startedByRun
  }
  return out
}

/** Run workflow: the child run has ended and holds no main checkout (an ended one still holding gives it back first) */
const childSettled = (child: WorkflowRun): boolean => !isActive(child) && child.primary === undefined

/** Run workflow: how a child run ended, as its parent's wait event */
function childEnd(child: WorkflowRun): WaitEvent {
  const status = child.status === 'succeeded' || child.status === 'cancelled' ? child.status : 'failed'
  return { kind: 'run', status, ...(child.error ? { error: child.error } : {}) }
}

/**
 * Which runs of a workflow are "the same" for its concurrency: the subject worktree's id; W7c: an any-ticket run's
 * `ticket:<id>` (the prefix keeps it apart from any worktree id); null, the project's one slot
 */
export function concurrencyKeyOf(subject: RunSubject | null, fields: RunTriggerFields): string | null {
  if (fields.kind === 'ticket' && fields.scope === 'any') return `ticket:${fields.ticket.id}`
  return subject?.worktreeId ?? null
}
