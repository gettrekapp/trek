// The workflow run engine (PROTOCOL.md, "Workflows"): walks a run's graph snapshot one node at a
// time, persisting the run after every change. Waiting steps (an agent, a delay) park the run;
// session events and timers resume it. One loop per run; runs are independent. Nothing a handler
// or the store throws escapes: a step fails, or the run fails with an internal error.
import type { Project } from '../../../src/shared/model/types'
import type { NodeKind, PendingWorkflowDecision, RunBy, RunCaller, RunSubject, RunTrigger, RunTriggerFields, StepRecord, WorkflowNode, WorkflowRun, WorkflowRunSummary } from '../../../src/shared/model/workflows.ts'
import { MAX_RUN_INPUT_TEXT, MAX_RUN_STEPS, MAX_TRIGGER_PROBLEM } from '../../../src/shared/model/workflows.ts'
import { NODE_DEFS, portsOf, triggerNeedsWorktree } from '../../../src/shared/workflows/registry.ts'
import { validateWorkflow } from '../../../src/shared/workflows/validate.ts'
import { codedError } from '../errors.ts'
import type { HistoryStore } from '../history/store.ts'
import type { ProjectState } from '../projects/state.ts'
import { findWorkflow } from './model.ts'
import { NODE_HANDLERS, messageOf, type NodeHandler, type NodeResult, type NodeRunContext, type WaitEvent, type WorkflowEnv } from './nodes.ts'
import { isActive, type WorkflowRunStore } from './runStore.ts'
import { linkedOf, runValues, subjectWorktree, type RemoteValues } from './values.ts'
import { remoteReads } from '../../../src/shared/workflows/reads.ts'
import { recordWorkflowRun } from './history.ts'
import type { TicketDetails } from '../../../src/shared/plugins/server.ts'
import type { PrRemote } from '../../../src/shared/workflows/reads.ts'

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
}

type SessionEnd = 'done' | 'complete' | 'exited'
const SETTLED: ReadonlySet<string> = new Set<SessionEnd>(['done', 'complete', 'exited'])
/** Statuses that show a session took up a prompt: a needsBusy wait resumes only on a settle after one */
const BUSY: ReadonlySet<string> = new Set(['working', 'attention'])
const MAX_TIMER_MS = 2 ** 31 - 1
/** W5: a run reuses its ticket or PR read for this long */
export const READ_CACHE_MS = 30_000
const CANT_READ = "this server can't read tickets or pull requests"
const bad = (m: string): Error => codedError('BAD_REQUEST', m)

const realTimers: EngineTimers = {
  set: (fn, ms) => setTimeout(fn, Math.min(Math.max(0, ms), MAX_TIMER_MS)),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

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

  /**
   * Validates and starts a run; returns once it has started (not finished). BAD_REQUEST / CONFLICT / NOT_FOUND.
   * `req.trigger` must be of the workflow's trigger kind (absent: Run by hand's).
   */
  start(projectId: string, workflowId: string, req: StartRequest): WorkflowRun {
    if (this.stopped) throw codedError('TOOL_ERROR', 'the workflow engine is stopped')
    const project = this.deps.projects.require(projectId)
    const w = findWorkflow(project.workflows ?? [], workflowId)
    const problems = validateWorkflow(w).filter((p) => p.severity === 'error')
    if (problems.length) throw bad(`the workflow has problems: ${problems[0].message}`)
    if (!w.enabled) throw bad('the workflow is disabled')
    const trigger = w.nodes.find((n) => NODE_DEFS[n.kind].group === 'trigger')
    if (!trigger) throw bad('the workflow has no trigger')
    const fields: RunTriggerFields = req.trigger ?? { kind: 'manual', test: false }
    if (`trigger.${fields.kind}` !== trigger.kind) {
      throw bad(fields.kind === 'manual' ? "this workflow's trigger needs a test event" : `this workflow's trigger is "${NODE_DEFS[trigger.kind].label}"`)
    }
    if (req.subject === null && triggerNeedsWorktree(trigger)) throw bad('choose a worktree')
    if (req.subject) {
      const found = subjectWorktree(project, req.subject)
      if (!found) throw codedError('NOT_FOUND', `No worktree with id "${req.subject.worktreeId}"`)
      // Its values (worktree.*) and the branch steps need a branch: a detached HEAD has none
      if (!found.worktree.branch) throw bad('the worktree has no branch checked out')
    }
    const inputs = checkRunInputs(w.inputs, req.inputs)
    const now = this.deps.env.now()
    const run: WorkflowRun = {
      id: this.newId(), projectId, workflowId, workflowName: w.name, workflowVersion: w.version,
      snapshot: structuredClone({ inputs: w.inputs, nodes: w.nodes, edges: w.edges }),
      subject: req.subject, concurrencyKey: req.subject?.worktreeId ?? null, inputs, trigger: { ...structuredClone(fields), by: req.by } as RunTrigger, status: 'running', steps: [], startedAt: now, updatedAt: now,
      ...(req.startedBy ? { startedBy: structuredClone(req.startedBy) } : {})
    }
    const busy = this.deps.runs.active().some((r) => r.projectId === projectId && r.workflowId === workflowId && keyOf(r) === run.concurrencyKey)
    if (busy && w.settings.concurrency === 'skip') throw codedError('CONFLICT', `${w.name} is already running on this ${req.subject ? 'worktree' : 'project'}`)
    if (busy && w.settings.concurrency === 'queue') run.status = 'queued'
    this.save(run)
    if (run.status === 'running') this.kick(run)
    return structuredClone(run)
  }

  /**
   * Resolves when the run next stops moving (waiting, queued or ended); at once, with the stored run,
   * when no loop is moving it (a running run before recover() or after stop() included)
   */
  settled(projectId: string, runId: string): Promise<WorkflowRun> {
    const run = this.deps.runs.get(projectId, runId)
    if (!run) return Promise.reject(codedError('NOT_FOUND', `No workflow run with id "${runId}"`))
    if (!this.moving.has(runId)) return Promise.resolve(run)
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
    this.end(run, 'cancelled')
    return structuredClone(run)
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

  /** A session's status changed (from the activity feed) */
  onSessionStatus(projectId: string, sessionId: string, status: string): void {
    if (this.stopped) return
    for (const run of this.deps.runs.active()) {
      const wait = run.wait
      if (run.projectId !== projectId || run.status !== 'waiting' || wait?.kind !== 'session' || wait.sessionId !== sessionId) continue
      if (BUSY.has(status) && wait.needsBusy && !wait.busySeen) {
        wait.busySeen = true
        this.save(run)
      } else if (status === 'exited' || (SETTLED.has(status) && (!wait.needsBusy || wait.busySeen))) {
        // An exited session never takes up the prompt: it resumes even before it was busy
        this.resume(run, { kind: 'session', status: status as SessionEnd })
      }
    }
  }

  /**
   * On server start: rebuilds the projects' run summaries from the store, then re-arms waiting runs,
   * resumes or fails running ones and starts queued ones. Runs this engine already moves or has
   * armed (started by a client before recover() was called) are left alone.
   */
  recover(): void {
    this.rebuildSummaries()
    for (const run of this.deps.runs.active()) {
      if (this.moving.has(run.id) || this.armed.has(run.id)) continue
      try {
        if (run.status === 'waiting' && run.wait) this.arm(run)
        else if (run.status === 'waiting') this.interrupt(run)
        else if (run.status === 'queued') this.startQueued(run.projectId, run.workflowId, keyOf(run))
        else this.recoverRunning(run)
      } catch (err) {
        this.internalError(run, err)
      }
    }
  }

  /** Each project's workflowRuns and each workflow's lastRun as the store has them (a set-aside runs file or a crash leaves no phantom runs) */
  private rebuildSummaries(): void {
    for (const { id: projectId } of this.deps.projects.list()) {
      try {
        const runs = this.deps.runs.list(projectId)
        const active = runs.filter(isActive).sort((a, b) => a.startedAt - b.startedAt)
        const summaries = active.map(summaryOf)
        const pending = pendingDecisionsOf(active)
        let changed = false
        this.deps.projects.apply(projectId, (d: Project) => {
          for (const w of d.workflows ?? []) {
            const newest = runs.filter((r) => r.workflowId === w.id).reduce<WorkflowRun | undefined>((best, r) => (!best || isNewer(r, best) ? r : best), undefined)
            if (newest) w.lastRun = summaryOf(newest)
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

  stop(): void {
    this.stopped = true
    for (const h of this.armed.values()) this.timers.clear(h)
    this.armed.clear()
    for (const runId of [...this.stepping.keys()]) this.abortStep(runId)
  }

  /** The project was deleted (its runs go with it): steps still running are stopped and timers dropped */
  forgetProject(projectId: string): void {
    for (const [runId, s] of [...this.stepping]) if (s.projectId === projectId) this.abortStep(runId)
    for (const run of this.deps.runs.active()) if (run.projectId === projectId) this.disarm(run.id)
    for (const [runId, c] of [...this.readCache]) if (c.projectId === projectId) this.readCache.delete(runId)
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
    this.advance(run)
      .catch((err) => this.internalError(run, err))
      .finally(() => {
        this.moving.delete(run.id)
        if (this.again.delete(run.id)) {
          const fresh = this.deps.runs.get(run.projectId, run.id)
          if (fresh?.status === 'running' && !this.stopped) return this.kick(fresh)
        }
        this.notify(run)
      })
      .catch((err) => this.log(`[workflows] run ${run.id}: ${messageOf(err)}`))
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

  /** The node after the last step, or the trigger */
  private nextNode(run: WorkflowRun): WorkflowNode | undefined {
    const last = run.steps.at(-1)
    if (!last) return run.snapshot.nodes.find((n) => NODE_DEFS[n.kind].group === 'trigger')
    const e = run.snapshot.edges.find((x) => x.from.node === last.nodeId && x.from.port === last.port)
    return e && this.nodeOf(run, e.to.node)
  }

  /** Whether the stored run is still this loop's to move (cancel may have ended it meanwhile) */
  private stillRunning(run: WorkflowRun): boolean {
    return this.deps.runs.get(run.projectId, run.id)?.status === 'running'
  }

  private async advance(run: WorkflowRun): Promise<void> {
    while (run.status === 'running' && !this.stopped) {
      const node = this.nextNode(run)
      const last = run.steps.at(-1)
      if (!node) return this.end(run, 'failed', `${last?.nodeId}: nothing is connected to ${last?.port}`)
      if (run.steps.length >= MAX_RUN_STEPS) return this.end(run, 'failed', `step limit reached (${MAX_RUN_STEPS})`)
      const step: StepRecord = { nodeId: node.id, kind: node.kind, status: 'running', startedAt: this.deps.env.now() }
      run.steps.push(step)
      this.save(run)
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
        result = await this.handlers[node.kind].run(this.contextFor(run, node, controller.signal, remote))
      } catch (err) {
        // Stopped (shutdown) mid-step: the abort is what failed it, so it stays running in the store for recovery to interrupt
        if (this.stopped || !this.stillRunning(run)) return
        this.failStep(run, node, step, err)
        continue
      } finally {
        if (this.stepping.get(run.id)?.controller === controller) this.stepping.delete(run.id)
      }
      // A step that finished after a stop is kept (a wait is stored, and armed by recover())
      if (!this.stillRunning(run)) return
      this.apply(run, node, step, result)
    }
  }

  /**
   * The whole run, and the project as it is now (a worktree a step created is there for the next);
   * `remote`: what the step read of its ticket and PR (W5). A resumed step passes none: no resume
   * handler renders the run's values (its texts were rendered when the step started).
   */
  private contextFor(run: WorkflowRun, node: WorkflowNode, signal?: AbortSignal, remote: RemoteValues = {}): NodeRunContext {
    const project = this.deps.projects.require(run.projectId)
    return { project, run, node, values: runValues(project, run, remote), env: this.deps.env, ...(signal ? { signal } : {}) }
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
    const linked = linkedOf(this.deps.projects.require(run.projectId), run.subject)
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
    const now = linkedOf(this.deps.projects.require(run.projectId), run.subject)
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
    if ('wait' in result) {
      step.status = 'waiting'
      run.status = 'waiting'
      run.wait = result.wait
      this.save(run)
      this.arm(run)
      return
    }
    Object.assign(step, { status: 'succeeded', port: result.port, endedAt: this.deps.env.now() })
    if (result.subject) run.subject = result.subject
    // W5: the run changed its ticket's status, so its ticket read is stale: the next step reads again
    if (node.kind === 'action.setTicketStatus') delete this.readCache.get(run.id)?.ticket
    if (node.kind === 'logic.end') {
      const failed = node.config.outcome === 'failed'
      return this.end(run, failed ? 'failed' : 'succeeded', failed ? `${node.id}: ended as failed` : undefined)
    }
    this.save(run)
  }

  private failStep(run: WorkflowRun, node: WorkflowNode, step: StepRecord, err: unknown): void {
    const message = messageOf(err)
    const outputs = (err as { outputs?: Record<string, unknown> } | null)?.outputs
    const decision = (err as { decision?: StepRecord['decision'] } | null)?.decision
    Object.assign(step, { status: 'failed', error: message, endedAt: this.deps.env.now(), ...(outputs ? { outputs } : {}), ...(decision ? { decision } : {}) })
    const onError = node.onError ?? 'fail'
    if (onError === 'fail') return this.end(run, 'failed', `${node.id}: ${message}`)
    step.port = onError === 'route' ? 'error' : portsOf(node)[0]
    this.save(run)
  }

  // ——— waiting ———

  /**
   * Arms the run's timer and, for a session wait, resumes at once if the session has already settled
   * (for a needsBusy wait, only once it has been busy since the wait began), has exited (no agent runs
   * it: after a restart too) or is gone; a session already busy counts as busy seen.
   */
  private arm(run: WorkflowRun): void {
    const wait = run.wait
    // After stop() the run stays waiting in the store; recover() arms it on the next start
    if (!wait || this.stopped) return
    const at = wait.kind === 'time' ? wait.at : wait.timeoutAt
    const event: WaitEvent = wait.kind === 'time' ? { kind: 'time' } : { kind: 'timeout' }
    this.disarm(run.id)
    // A Request decision without a time limit has no timer: it waits for its answer (or a cancel) alone
    if (at !== undefined) this.armed.set(run.id, this.timers.set(() => this.resume(run, event), Math.max(0, at - this.deps.env.now())))
    if (wait.kind === 'session') {
      const found = this.deps.env.sessionStatus(run.projectId, wait.sessionId)
      const status = found?.status
      // Gone, exited, or no agent runs it (stopped, or not resumed since a restart): it has ended, as
      // `session.stopped` says while the server is up. A complete session no agent runs keeps
      // `complete`, unless the wait needs it to take up a prompt it never will.
      const ended = !found || status === 'exited' || (!found.running && (status !== 'complete' || (wait.needsBusy === true && !wait.busySeen)))
      if (ended || status === undefined) this.resume(run, { kind: 'session', status: 'exited' })
      else if (SETTLED.has(status) && (!wait.needsBusy || wait.busySeen)) this.resume(run, { kind: 'session', status: status as SessionEnd })
      else if (BUSY.has(status) && wait.needsBusy && !wait.busySeen) {
        // Already busy with the prompt (its working event may have come before the wait began)
        wait.busySeen = true
        this.save(run)
      }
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
      run.status = 'running'
      delete run.wait
      if (event.kind === 'decision' && event.answeredBy) step.answeredBy = event.answeredBy
      try {
        const handler = this.handlers[node.kind]
        const result: NodeResult = handler.resume ? handler.resume(this.contextFor(run, node), event) : { port: 'next' }
        this.apply(run, node, step, result)
      } catch (err) {
        this.failStep(run, node, step, err)
      }
      if (run.status === 'running') this.kick(run)
      else this.notify(run)
    } catch (err) {
      this.internalError(stale, err)
    }
  }

  private recoverRunning(run: WorkflowRun): void {
    const step = run.steps.at(-1)
    if (step && step.status === 'waiting') return this.interrupt(run)
    if (step && step.status === 'running') {
      const node = this.nodeOf(run, step.nodeId)
      if (node && NODE_DEFS[node.kind].sideEffects) return this.interrupt(run)
      run.steps.pop()
    }
    this.kick(run)
  }

  /** A run left in a state recovery can't continue from: its last step is interrupted and the run fails */
  private interrupt(run: WorkflowRun): void {
    const step = run.steps.at(-1)
    if (step) Object.assign(step, { status: 'interrupted', error: 'the server stopped during this step', endedAt: this.deps.env.now() })
    this.end(run, 'failed', `${step?.nodeId ?? 'run'}: the server stopped during this step`)
  }

  // ——— ending, queue, summaries ———

  private end(run: WorkflowRun, status: 'succeeded' | 'failed' | 'cancelled', error?: string): void {
    this.disarm(run.id)
    this.abortStep(run.id)
    this.readCache.delete(run.id)
    run.status = status
    delete run.wait
    if (error) run.error = error
    run.endedAt = this.deps.env.now()
    this.save(run)
    recordWorkflowRun(this.deps.history, run)
    this.notify(run)
    this.startQueued(run.projectId, run.workflowId, keyOf(run))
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
    if (run.status === 'running' && this.moving.has(run.id)) return
    const waiting = this.waiters.get(run.id)
    if (!waiting) return
    this.waiters.delete(run.id)
    const fresh = this.deps.runs.get(run.projectId, run.id) ?? run
    for (const resolve of waiting) resolve(fresh)
  }

  private save(run: WorkflowRun): void {
    run.updatedAt = this.deps.env.now()
    this.deps.runs.save(run)
    const summary = summaryOf(run)
    const mine = this.deps.runs.active().filter((r) => r.projectId === run.projectId)
    const active = mine.map(summaryOf)
    const pending = pendingDecisionsOf(mine)
    let changed = false
    try {
      this.deps.projects.apply(run.projectId, (d: Project) => {
        const w = d.workflows?.find((x) => x.id === run.workflowId)
        const last = w?.lastRun
        const newest = !last || last.id === run.id || isNewer(run, last)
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
  ticket?: Cached<TicketDetails>
  pr?: Cached<PrRemote>
}

export function summaryOf(r: WorkflowRun): WorkflowRunSummary {
  const nodeId = r.steps.at(-1)?.nodeId
  return {
    id: r.id, workflowId: r.workflowId, status: r.status, subject: r.subject, by: r.trigger.by, startedAt: r.startedAt, updatedAt: r.updatedAt,
    ...(r.endedAt !== undefined ? { endedAt: r.endedAt } : {}), ...(nodeId ? { nodeId } : {}), ...(r.error ? { error: r.error } : {}),
    ...(r.trigger.test === true ? { test: true as const } : {})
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
