// The demo's workflows (apps/mobile/src/demo, W4b): workflow.run, workflowRun.list/get/answer/cancel, and run
// handling (H3): pause/resume, Mark complete, Retry step, Fail step and Run from here, with the real engine's rules
// and words (`setAside` records, `startAt`, the pause held before the next step), as the real server answers them
// (its refusals' words included). A run is played a step every
// `workflowStepMs`: Run command prints the demo's test output and exits 0, If reads `inputs.<key>`, a
// Request decision waits for workflowRun.answer, Set tag sets the branch's tag (with its history
// entry), End ends the run. Workflows are made and edited on the desktop only: the demo has none of
// workflow.save, workflow.delete or test events.
import type { Repository, RunSubject, StepRecord, WorkflowInput, WorkflowNode, WorkflowRun, Worktree } from '../../shared.ts'
import { MAX_RUN_INPUT_TEXT, MAX_RUN_NOTE, MAX_RUN_NOTES, NODE_DEFS, completePorts } from '../../shared.ts'
import { DemoError, notInDemo } from '../demoError.ts'
import type { DemoHandlers } from '../demoHandlers.ts'
import { checkProject } from '../demoProject.ts'
import type { DemoContext } from '../demoServer.ts'
import { DEMO_TEST_OUTPUT, isActiveRun, summaryOf } from '../demoWorkflows.ts'
import { BRANCH_HANDLERS } from './branch.ts'

const DEFAULT_LIST = 50
const MAX_LIST = 200
/** Who acts by hand on a run (run handling): the demo's only client is this phone, as `answeredBy` already says */
const BY = 'phone'

function findWorkflow(ctx: DemoContext, workflowId: unknown) {
  const w = ctx.server.state.project.workflows.find((x) => x.id === workflowId)
  if (!w) throw new DemoError('NOT_FOUND', `No workflow with id "${String(workflowId)}"`)
  return w
}

/** A worktree that is still here (not missing), or null: as the real server finds a run's subject */
function liveWorktree(ctx: DemoContext, worktreeId: unknown): { repo: Repository; worktree: Worktree } | null {
  for (const repo of ctx.server.state.project.repositories) {
    const worktree = repo.worktrees.find((w) => w.id === worktreeId && !w.missing)
    if (worktree) return { repo, worktree }
  }
  return null
}

function findRun(ctx: DemoContext, runId: unknown): WorkflowRun {
  const run = ctx.server.state.runs.find((r) => r.id === runId)
  if (!run) throw new DemoError('NOT_FOUND', `No workflow run with id "${String(runId)}"`)
  return run
}

/** The run's inputs, checked as the real engine's checkRunInputs does (its words) */
function checkInputs(defs: readonly WorkflowInput[], raw: unknown): Record<string, unknown> {
  const given = raw === undefined ? {} : raw
  if (typeof given !== 'object' || given === null || Array.isArray(given)) throw new DemoError('BAD_REQUEST', 'inputs must be an object')
  const values = given as Record<string, unknown>
  for (const key of Object.keys(values)) if (!defs.some((d) => d.key === key)) throw new DemoError('BAD_REQUEST', `no input named ${key}`)
  const out: Record<string, unknown> = {}
  for (const d of defs) {
    const v = values[d.key]
    if (v === undefined || v === null || v === '') {
      if (d.required) throw new DemoError('BAD_REQUEST', `input ${d.key} is required`)
      out[d.key] = null
      continue
    }
    const ok = d.type === 'string' ? typeof v === 'string' : d.type === 'number' ? typeof v === 'number' && Number.isFinite(v) : d.type === 'boolean' ? typeof v === 'boolean' : typeof v === 'string' && (d.options ?? []).includes(v)
    if (!ok) throw new DemoError('BAD_REQUEST', `input ${d.key} must be ${d.type === 'boolean' ? 'true or false' : d.type === 'enum' ? `one of ${(d.options ?? []).join(', ')}` : `a ${d.type}`}`)
    if (d.type === 'string' && (v as string).length > MAX_RUN_INPUT_TEXT) throw new DemoError('BAD_REQUEST', `input "${d.key}" is too long (at most ${MAX_RUN_INPUT_TEXT} characters)`)
    out[d.key] = v
  }
  return out
}

/** The run's last record that still counts (not set aside), or undefined */
function lastLive(run: WorkflowRun): StepRecord | undefined {
  for (let i = run.steps.length - 1; i >= 0; i--) if (run.steps[i].setAside !== true) return run.steps[i]
  return undefined
}

/** The node the run goes to next: `startAt` (Retry step, Run from here), else by the edge from its last live record's port */
function nextNode(run: WorkflowRun): WorkflowNode | undefined {
  if (run.startAt) {
    const id = run.startAt.nodeId
    return run.snapshot.nodes.find((n) => n.id === id)
  }
  const last = lastLive(run)
  if (!last) return run.snapshot.nodes.find((n) => n.kind.startsWith('trigger.'))
  const e = run.snapshot.edges.find((x) => x.from.node === last.nodeId && x.from.port === last.port)
  return e ? run.snapshot.nodes.find((n) => n.id === e.to.node) : undefined
}

function end(run: WorkflowRun, status: 'succeeded' | 'failed', now: number, error?: string): void {
  run.status = status
  run.endedAt = now
  delete run.wait
  // An ended run is never paused, and goes nowhere next
  delete run.paused
  delete run.startAt
  if (error) run.error = error
}

/** Fails the step and its run, as the real engine's failStep does (every demo node fails its run on an error) */
function failStep(run: WorkflowRun, step: StepRecord, message: string, now: number): void {
  Object.assign(step, { status: 'failed', error: message, endedAt: now })
  end(run, 'failed', now, `${step.nodeId}: ${message}`)
}

/** Finishes the running step: what its kind does, and the port it leaves by. Throws (the step's error) when the step fails */
function finish(ctx: DemoContext, run: WorkflowRun, node: WorkflowNode, step: StepRecord, now: number): void {
  let port = 'next'
  if (node.kind === 'action.shell') {
    step.inputs = { command: String(node.config.command ?? '') }
    step.outputs = { exitCode: 0, stdout: DEMO_TEST_OUTPUT, stderr: '' }
  } else if (node.kind === 'logic.if') {
    // The demo's conditions read one input, `inputs.<key>`, optionally `|| pr.checks == "failing"` (W5): the
    // demo's PRs never fail their checks, but a branch with a PR has it read, as the engine records
    const m = /^inputs\.([A-Za-z][A-Za-z0-9_]*)( \|\| pr\.checks == "failing")?$/.exec(String(node.config.condition ?? '').trim())
    port = m !== null && run.inputs[m[1]] === true ? 'true' : 'false'
    const found = m?.[2] && run.subject ? liveWorktree(ctx, run.subject.worktreeId) : null
    if (found?.worktree.branch && found.repo.branchData?.[found.worktree.branch]?.pr) step.reads = { pr: now }
  } else if (node.kind === 'action.setTag') {
    const tag = typeof node.config.tag === 'string' ? node.config.tag : null
    step.inputs = { tag }
    // The real engine's branchOf words
    const found = run.subject ? liveWorktree(ctx, run.subject.worktreeId) : null
    if (!found) throw new Error('this run has no worktree (or its worktree is gone)')
    if (!found.worktree.branch) throw new Error('the worktree has no branch (detached HEAD)')
    BRANCH_HANDLERS['branch.setTag'](ctx, { projectId: run.projectId, repoId: found.repo.id, branch: found.worktree.branch, tag })
  } else if (node.kind === 'logic.end') {
    port = ''
  }
  Object.assign(step, { status: 'succeeded', endedAt: now, port })
  if (node.kind === 'logic.end') {
    const failed = node.config.outcome === 'failed'
    end(run, failed ? 'failed' : 'succeeded', now, failed ? `${node.id}: ended as failed` : undefined)
  }
}

/** Kinds that take no time: started and finished in one step of the player */
const INSTANT = new Set<string>(['trigger.manual', 'logic.if', 'logic.end'])

/** One move of a running run: finish its running step, or start the next node. Runs in a later() timer, so nothing throws out of it: a step that throws fails itself and its run */
function advance(ctx: DemoContext, run: WorkflowRun): void {
  if (run.status !== 'running') return
  const now = ctx.server.clock.now()
  try {
    move(ctx, run, now)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const step = run.steps.at(-1)
    if (step && (step.status === 'running' || step.status === 'waiting')) failStep(run, step, message, now)
    else end(run, 'failed', now, message)
  }
  run.updatedAt = now
  ctx.server.changed()
  play(ctx, run)
}

function move(ctx: DemoContext, run: WorkflowRun, now: number): void {
  const last = run.steps.at(-1)
  const lastNode = last ? run.snapshot.nodes.find((n) => n.id === last.nodeId) : undefined
  if (last && last.status === 'running' && lastNode) {
    finish(ctx, run, lastNode, last, now)
    return
  }
  // Run handling: a paused run holds before its next step until resumed (no timer)
  if (run.paused) {
    run.status = 'waiting'
    run.wait = { kind: 'paused' }
    return
  }
  const node = nextNode(run)
  if (!node) {
    // The engine's words: a startAt node gone, else nothing connected to the last live record's port
    const live = lastLive(run)
    end(run, 'failed', now, run.startAt ? `${run.startAt.nodeId} is no longer in the workflow` : `${live?.nodeId}: nothing is connected to ${live?.port}`)
    return
  }
  const step: StepRecord = { nodeId: node.id, kind: node.kind, status: 'running', startedAt: now }
  run.steps.push(step)
  // Consumed by the record it made, as the engine does in the same save
  delete run.startAt
  if (node.kind === 'decide.request') {
    const question = String(node.config.question ?? '')
    const options = Array.isArray(node.config.options) ? (node.config.options as { key: string; label: string }[]) : []
    step.status = 'waiting'
    step.inputs = { question }
    run.status = 'waiting'
    run.wait = { kind: 'decision', question, options }
  } else if (INSTANT.has(node.kind)) {
    finish(ctx, run, node, step, now)
  }
}

/** Each run's newest play(): a timer from an earlier one does nothing, so a hand action never makes the run move twice */
const plays = new WeakMap<WorkflowRun, number>()

/**
 * A running Run command step takes this many moves to finish: long enough (7.5 s at the demo's 1.5 s a move) to tap its
 * ⋯ and Retry step or Fail step, or Pause, while it runs (the README's checklist 19)
 */
export const RUN_COMMAND_MOVES = 5

/** Plays a running run on: its next move after `workflowStepMs` (RUN_COMMAND_MOVES of them while a Run command step runs) */
function play(ctx: DemoContext, run: WorkflowRun): void {
  if (run.status !== 'running') return
  const n = (plays.get(run) ?? 0) + 1
  plays.set(run, n)
  const last = run.steps.at(-1)
  const moves = last?.status === 'running' && last.kind === 'action.shell' ? RUN_COMMAND_MOVES : 1
  ctx.server.later(() => {
    if (plays.get(run) === n) advance(ctx, run)
  }, ctx.server.workflowStepMs * moves)
}

/** A note naming who acted, as the engine's: "Paused by you" (the demo's only client is this phone) */
function handNote(run: WorkflowRun, words: string): void {
  // As the engine's addRunNote: each cut to MAX_RUN_NOTE characters (code points), the newest MAX_RUN_NOTES kept
  const note = Array.from(`${words} by you`).slice(0, MAX_RUN_NOTE).join('')
  run.notes = [...(run.notes ?? []), note].slice(-MAX_RUN_NOTES)
}

/** Saved and told: the run moved, and the project's summaries follow */
function touched(ctx: DemoContext, run: WorkflowRun, now: number): { run: WorkflowRun } {
  run.updatedAt = now
  ctx.server.changed()
  return { run: structuredClone(run) }
}

/** The run's current step for a hand action, refused as the engine's currentStep refuses */
function currentStep(ctx: DemoContext, runId: unknown, step: number): { run: WorkflowRun; record: StepRecord; node: WorkflowNode } {
  const run = findRun(ctx, runId)
  if (run.status === 'queued') throw new DemoError('CONFLICT', "a queued run hasn't started: cancel it instead")
  if (!isActiveRun(run)) throw new DemoError('CONFLICT', `the run already ${run.status}`)
  if (run.wait?.kind === 'paused') throw new DemoError('CONFLICT', 'the run is paused before its next step: resume it first')
  const record = run.steps[step]
  if (!Number.isInteger(step) || step !== run.steps.length - 1 || !record || (record.status !== 'running' && record.status !== 'waiting')) {
    throw new DemoError('CONFLICT', 'that step is no longer the one the run is on')
  }
  const node = run.snapshot.nodes.find((n) => n.id === record.nodeId)
  if (!node) throw new DemoError('BAD_REQUEST', 'internal error: the step is missing from the run')
  return { run, record, node }
}

/** What the current step waited on goes (a Request decision's pending decision with it): the run is running again */
function stopWait(run: WorkflowRun): void {
  if (run.status !== 'waiting') return
  delete run.wait
  run.status = 'running'
}

type WorkflowMethod =
  | 'workflow.run'
  | 'workflowRun.list'
  | 'workflowRun.get'
  | 'workflowRun.answer'
  | 'workflowRun.cancel'
  | 'workflowRun.pause'
  | 'workflowRun.resume'
  | 'workflowRun.completeStep'
  | 'workflowRun.failStep'
  | 'workflowRun.retryStep'
  | 'workflowRun.runFrom'

export const WORKFLOW_HANDLERS: DemoHandlers<WorkflowMethod> = {
  'workflow.run': (ctx, p) => {
    checkProject(p.projectId)
    const w = findWorkflow(ctx, p.workflowId)
    if (!w.enabled) throw new DemoError('BAD_REQUEST', 'the workflow is disabled')
    // A test event is for event triggers: the demo's one workflow is Run by hand
    if (p.trigger !== undefined && p.trigger !== null) throw notInDemo()
    let subject: RunSubject | null = null
    if (p.worktreeId !== undefined && p.worktreeId !== null) {
      const found = liveWorktree(ctx, p.worktreeId)
      if (!found) throw new DemoError('NOT_FOUND', `No worktree with id "${String(p.worktreeId)}"`)
      const { repo, worktree } = found
      if (!worktree.branch) throw new DemoError('BAD_REQUEST', 'the worktree has no branch checked out')
      subject = { repositoryId: repo.id, worktreeId: worktree.id }
    }
    const trigger = w.nodes.find((n) => n.kind === 'trigger.manual')
    if (!subject && trigger?.config.allowNoWorktree !== true) throw new DemoError('BAD_REQUEST', 'choose a worktree')
    const inputs = checkInputs(w.inputs, p.inputs)
    const now = ctx.server.clock.now()
    const run: WorkflowRun = {
      id: ctx.server.newId('run'),
      projectId: p.projectId,
      workflowId: w.id,
      workflowName: w.name,
      workflowVersion: w.version,
      snapshot: structuredClone({ inputs: w.inputs, nodes: w.nodes, edges: w.edges }),
      subject,
      concurrencyKey: subject?.worktreeId ?? null,
      inputs,
      trigger: { kind: 'manual', by: 'user', test: false },
      status: 'running',
      steps: [],
      startedAt: now,
      updatedAt: now
    }
    ctx.server.state.runs.unshift(run)
    ctx.server.changed()
    play(ctx, run)
    return { runId: run.id, status: run.status }
  },
  'workflowRun.list': (ctx, p) => {
    checkProject(p.projectId)
    const limit = p.limit === undefined ? DEFAULT_LIST : p.limit
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST) throw new DemoError('BAD_REQUEST', `limit must be a whole number from 1 to ${MAX_LIST}`)
    const runs = ctx.server.state.runs.filter((r) => p.workflowId === undefined || r.workflowId === p.workflowId)
    return { runs: runs.slice(0, limit).map(summaryOf) }
  },
  'workflowRun.get': (ctx, p) => {
    checkProject(p.projectId)
    return { run: findRun(ctx, p.runId) }
  },
  'workflowRun.answer': (ctx, p) => {
    checkProject(p.projectId)
    const run = findRun(ctx, p.runId)
    if (!isActiveRun(run)) throw new DemoError('CONFLICT', `the run already ${run.status}`)
    const waiting = run.steps.at(-1)
    const wait = run.wait
    if (run.status !== 'waiting' || wait?.kind !== 'decision' || p.step !== run.steps.length - 1 || waiting?.status !== 'waiting' || waiting.nodeId !== p.nodeId) {
      throw new DemoError('CONFLICT', 'already answered')
    }
    if (!wait.options.some((o) => o.key === p.key)) throw new DemoError('BAD_REQUEST', `${p.key} isn't one of the options`)
    const now = ctx.server.clock.now()
    Object.assign(waiting, { status: 'succeeded', endedAt: now, port: p.key, outputs: { answer: p.key, answeredBy: 'phone' } })
    run.status = 'running'
    delete run.wait
    run.updatedAt = now
    ctx.server.changed()
    play(ctx, run)
    return null
  },
  'workflowRun.cancel': (ctx, p) => {
    checkProject(p.projectId)
    const run = findRun(ctx, p.runId)
    if (!isActiveRun(run)) throw new DemoError('BAD_REQUEST', `the run already ${run.status}`)
    const now = ctx.server.clock.now()
    const step = run.steps.at(-1)
    if (step && (step.status === 'running' || step.status === 'waiting')) Object.assign(step, { status: 'cancelled', endedAt: now })
    run.status = 'cancelled'
    run.endedAt = now
    delete run.wait
    // Run handling: an ended run is never paused, and goes nowhere next
    delete run.paused
    delete run.startAt
    run.updatedAt = now
    ctx.server.changed()
    return null
  },
  'workflowRun.pause': (ctx, p) => {
    checkProject(p.projectId)
    const run = findRun(ctx, p.runId)
    if (run.status === 'queued') throw new DemoError('CONFLICT', "a queued run hasn't started: cancel it instead")
    if (!isActiveRun(run)) throw new DemoError('CONFLICT', `the run already ${run.status}`)
    if (run.paused) throw new DemoError('CONFLICT', 'the run is already paused')
    const now = ctx.server.clock.now()
    run.paused = { by: BY, at: now }
    handNote(run, 'Paused')
    // Its current step goes on; move() holds the run before the next one
    return touched(ctx, run, now)
  },
  'workflowRun.resume': (ctx, p) => {
    checkProject(p.projectId)
    const run = findRun(ctx, p.runId)
    if (!isActiveRun(run) || !run.paused) throw new DemoError('CONFLICT', "the run isn't paused")
    const now = ctx.server.clock.now()
    delete run.paused
    handNote(run, 'Resumed')
    // Held before its next step: it goes on now (the engine's kick). Not held yet: its step's own timer plays it on
    const held = run.status === 'waiting' && run.wait?.kind === 'paused'
    if (held) {
      delete run.wait
      run.status = 'running'
    }
    const out = touched(ctx, run, now)
    if (held) play(ctx, run)
    return out
  },
  'workflowRun.completeStep': (ctx, p) => {
    checkProject(p.projectId)
    const { run, record, node } = currentStep(ctx, p.runId, p.step)
    const ports = completePorts(run, p.step).map((o) => o.port)
    if (ports.length === 0) throw new DemoError('BAD_REQUEST', 'this step has no way out to go on by')
    const chosen = p.port ?? (ports.length === 1 ? ports[0] : undefined)
    if (chosen === undefined) throw new DemoError('BAD_REQUEST', `choose how the step goes on: ${ports.join(', ')}`)
    if (!ports.includes(chosen)) throw new DemoError('BAD_REQUEST', `${chosen} isn't one of the step's ways out: ${ports.join(', ')}`)
    const now = ctx.server.clock.now()
    handNote(run, `Marked ${node.id} complete${ports.length > 1 ? ` (by ${chosen})` : ''}`)
    stopWait(run)
    Object.assign(record, { status: 'succeeded', port: chosen, endedAt: now, outputs: record.outputs ?? {}, manual: { action: 'complete', by: BY, at: now } })
    const out = touched(ctx, run, now)
    play(ctx, run)
    return out
  },
  'workflowRun.failStep': (ctx, p) => {
    checkProject(p.projectId)
    const { run, record, node } = currentStep(ctx, p.runId, p.step)
    const now = ctx.server.clock.now()
    handNote(run, `Marked ${node.id} failed`)
    record.manual = { action: 'fail', by: BY, at: now }
    // Every demo node fails its run on an error (no On error routes in the demo's workflow)
    failStep(run, record, 'marked failed by you', now)
    return touched(ctx, run, now)
  },
  'workflowRun.retryStep': (ctx, p) => {
    checkProject(p.projectId)
    const { run, record, node } = currentStep(ctx, p.runId, p.step)
    const now = ctx.server.clock.now()
    handNote(run, `Retried ${node.id}`)
    stopWait(run)
    Object.assign(record, { status: 'cancelled', endedAt: now, setAside: true, manual: { action: 'retry', by: BY, at: now } })
    run.startAt = { nodeId: node.id }
    const out = touched(ctx, run, now)
    play(ctx, run)
    return out
  },
  'workflowRun.runFrom': (ctx, p) => {
    checkProject(p.projectId)
    const run = findRun(ctx, p.runId)
    if (isActiveRun(run)) throw new DemoError('CONFLICT', 'the run is still going')
    if (run.status !== 'failed' && run.status !== 'cancelled') throw new DemoError('CONFLICT', 'only a failed or cancelled run can run again')
    const record = run.steps[p.step]
    if (!Number.isInteger(p.step) || !record || record.setAside) throw new DemoError('BAD_REQUEST', 'choose a step the run reached that is not set aside')
    // Left out: the engine's "the workflow has problems" and step-limit refusals (unreachable: the demo's workflows can't be edited)
    const w = findWorkflow(ctx, run.workflowId)
    if (!w.enabled) throw new DemoError('BAD_REQUEST', 'the workflow is off: turn it on first')
    const node = w.nodes.find((n) => n.id === record.nodeId)
    if (!node) throw new DemoError('BAD_REQUEST', `${record.nodeId} is no longer in the workflow`)
    if (run.subject) {
      const found = liveWorktree(ctx, run.subject.worktreeId)
      if (!found) throw new DemoError('NOT_FOUND', "the run's worktree is gone")
      if (!found.worktree.branch) throw new DemoError('BAD_REQUEST', 'the worktree has no branch checked out')
    }
    if (w.settings.concurrency !== 'parallel' && ctx.server.state.runs.some((r) => r !== run && r.workflowId === w.id && isActiveRun(r) && r.concurrencyKey === run.concurrencyKey)) {
      throw new DemoError('CONFLICT', `another ${w.name} run is active ${run.concurrencyKey !== null ? 'on this worktree' : 'in this project'}`)
    }
    const now = ctx.server.clock.now()
    run.snapshot = structuredClone({ inputs: w.inputs, nodes: w.nodes, edges: w.edges })
    run.workflowVersion = w.version
    run.workflowName = w.name
    for (const s of run.steps.slice(p.step)) s.setAside = true
    record.manual = { action: 'runFrom', by: BY, at: now }
    delete run.error
    delete run.endedAt
    delete run.cancelledBy
    delete run.wait
    run.startAt = { nodeId: node.id }
    handNote(run, `Ran again from ${node.id} (${NODE_DEFS[node.kind].label}) on version ${w.version}`)
    run.status = 'running'
    const out = touched(ctx, run, now)
    play(ctx, run)
    return out
  }
}
