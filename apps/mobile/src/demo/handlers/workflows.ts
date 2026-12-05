// The demo's workflows (apps/mobile/src/demo, W4b): workflow.run, workflowRun.list/get/answer/cancel, as the
// real server answers them (its refusals' words included). A run is played a step every
// `workflowStepMs`: Run command prints the demo's test output and exits 0, If reads `inputs.<key>`, a
// Request decision waits for workflowRun.answer, Set tag sets the branch's tag (with its history
// entry), End ends the run. Workflows are made and edited on the desktop only: the demo has none of
// workflow.save, workflow.delete or test events.
import type { Repository, RunSubject, StepRecord, WorkflowInput, WorkflowNode, WorkflowRun, Worktree } from '../../shared.ts'
import { MAX_RUN_INPUT_TEXT } from '../../shared.ts'
import { DemoError, notInDemo } from '../demoError.ts'
import type { DemoHandlers } from '../demoHandlers.ts'
import { checkProject } from '../demoProject.ts'
import type { DemoContext } from '../demoServer.ts'
import { DEMO_TEST_OUTPUT, isActiveRun, summaryOf } from '../demoWorkflows.ts'
import { BRANCH_HANDLERS } from './branch.ts'

const DEFAULT_LIST = 50
const MAX_LIST = 200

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

function nextNode(run: WorkflowRun): WorkflowNode | undefined {
  const last = run.steps.at(-1)
  if (!last) return run.snapshot.nodes.find((n) => n.kind.startsWith('trigger.'))
  const e = run.snapshot.edges.find((x) => x.from.node === last.nodeId && x.from.port === last.port)
  return e ? run.snapshot.nodes.find((n) => n.id === e.to.node) : undefined
}

function end(run: WorkflowRun, status: 'succeeded' | 'failed', now: number, error?: string): void {
  run.status = status
  run.endedAt = now
  delete run.wait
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
  } else {
    const node = nextNode(run)
    if (!node) {
      end(run, 'failed', now, `${last?.nodeId}: nothing is connected to ${last?.port}`)
    } else {
      const step: StepRecord = { nodeId: node.id, kind: node.kind, status: 'running', startedAt: now }
      run.steps.push(step)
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
  }
}

/** Plays a running run on: its next move after `workflowStepMs` */
function play(ctx: DemoContext, run: WorkflowRun): void {
  if (run.status === 'running') ctx.server.later(() => advance(ctx, run), ctx.server.workflowStepMs)
}

export const WORKFLOW_HANDLERS: DemoHandlers<'workflow.run' | 'workflowRun.list' | 'workflowRun.get' | 'workflowRun.answer' | 'workflowRun.cancel'> = {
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
    run.updatedAt = now
    ctx.server.changed()
    return null
  }
}
