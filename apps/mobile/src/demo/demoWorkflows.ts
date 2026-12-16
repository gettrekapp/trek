// The demo's workflows (apps/mobile/src/demo, W4b): one Run by hand workflow, "Review a branch" (run the
// tests, then, when asked to or when its PR's checks are failing, wait for "Ship it?" before tagging
// the branch In Review), with one run
// that finished and one waiting on the decision. What the project carries of them (its active runs'
// summaries, its pending decisions, each workflow's last run) is derived here from the runs, as the
// real server derives it. Pure, except syncWorkflows, which writes those fields.
import type { PendingWorkflowDecision, Project, RequestOption, RunStatus, StepRecord, Workflow, WorkflowNode, WorkflowRun, WorkflowRunSummary } from '../shared.ts'
import { shownRunStatus } from '../shared.ts'

export const DEMO_WORKFLOW_ID = 'wf-review'
export const DEMO_DONE_RUN_ID = 'run-review-1'
export const DEMO_WAITING_RUN_ID = 'run-review-2'
export const DEMO_SHIP_OPTIONS: RequestOption[] = [
  { key: 'ship', label: 'Ship it' },
  { key: 'hold', label: 'Not yet' }
]
/** The demo's If: ask when told to, or (W5) when the branch's PR's checks, read just before it, are failing */
export const DEMO_CHECK_CONDITION = 'inputs.ask || pr.checks == "failing"'
/** What the demo's Run command step prints */
export const DEMO_TEST_OUTPUT = '> acme-web@1.4.0 test\n> vitest run\n\n ✓ src/auth/session.test.ts (16)\n ✓ src/checkout/OrderSummary.test.tsx (9)\n\n Test Files  2 passed (2)\n      Tests  25 passed (25)\n'

const MIN = 60_000
const HOUR = 60 * MIN

const node = (id: string, kind: WorkflowNode['kind'], x: number, config: Record<string, unknown> = {}): WorkflowNode => ({ id, kind, position: { x, y: 0 }, config })
const edge = (from: string, port: string, to: string) => ({ id: `e-${from}-${port}`, from: { node: from, port }, to: { node: to } })

/** "Review a branch": Run by hand → Run command → If → Request decision → Set tag (In Review) */
export function demoWorkflow(now: number): Workflow {
  return {
    id: DEMO_WORKFLOW_ID,
    name: 'Review a branch',
    description: "Runs the tests, then tags the branch In Review, asking first when you say so or its PR's checks are failing.",
    enabled: true,
    version: 3,
    inputs: [
      { key: 'ask', label: 'Ask before tagging', type: 'boolean', required: true },
      { key: 'note', label: 'Note', type: 'string', required: false }
    ],
    nodes: [
      node('start', 'trigger.manual', 0),
      node('tests', 'action.shell', 200, { command: 'npm test' }),
      node('check', 'logic.if', 400, { condition: DEMO_CHECK_CONDITION }),
      node('ask', 'decide.request', 600, { question: 'Ship it?', options: DEMO_SHIP_OPTIONS }),
      node('tag', 'action.setTag', 800, { tag: 'In Review' }),
      node('done', 'logic.end', 1000),
      node('stop', 'logic.end', 800)
    ],
    edges: [
      edge('start', 'next', 'tests'),
      edge('tests', 'next', 'check'),
      edge('check', 'true', 'ask'),
      edge('check', 'false', 'tag'),
      edge('ask', 'ship', 'tag'),
      edge('ask', 'hold', 'stop'),
      edge('tag', 'next', 'done')
    ],
    settings: { concurrency: 'parallel' },
    createdAt: now - 6 * 24 * HOUR,
    updatedAt: now - 2 * 24 * HOUR
  }
}

/** A step record; a succeeded one ends when it started unless `extra` says otherwise */
function step(nodeId: string, kind: StepRecord['kind'], startedAt: number, extra: Partial<StepRecord> = {}): StepRecord {
  const s: StepRecord = { nodeId, kind, status: 'succeeded', startedAt, ...extra }
  if (s.status === 'succeeded' && s.endedAt === undefined) s.endedAt = startedAt
  return s
}

/** The demo's runs, newest first: one waiting on "Ship it?" (fix/login-timeout), one that finished (feature/checkout-redesign) */
export function demoRuns(now: number, workflow: Workflow, projectId: string): WorkflowRun[] {
  const snapshot = { inputs: workflow.inputs, nodes: workflow.nodes, edges: workflow.edges }
  const base = { projectId, workflowId: workflow.id, workflowName: workflow.name, workflowVersion: workflow.version, snapshot }
  const doneAt = now - 3 * HOUR
  const done: WorkflowRun = {
    ...structuredClone(base),
    id: DEMO_DONE_RUN_ID,
    subject: { repositoryId: 'demo-repo', worktreeId: 'wt-checkout' },
    concurrencyKey: 'wt-checkout',
    inputs: { ask: true, note: null },
    trigger: { kind: 'manual', by: 'user', test: false },
    status: 'succeeded',
    steps: [
      step('start', 'trigger.manual', doneAt, { port: 'next' }),
      step('tests', 'action.shell', doneAt, { endedAt: doneAt + 42_000, port: 'next', inputs: { command: 'npm test' }, outputs: { exitCode: 0, stdout: DEMO_TEST_OUTPUT, stderr: '' } }),
      // W5: its condition reads the PR's checks, live just before it ran (fix/login-timeout has no PR: nothing read)
      step('check', 'logic.if', doneAt + 42_000, { port: 'true', reads: { pr: doneAt + 42_000 } }),
      step('ask', 'decide.request', doneAt + 42_000, { endedAt: doneAt + 20 * MIN, port: 'ship', inputs: { question: 'Ship it?' }, outputs: { answer: 'ship', answeredBy: 'desktop' } }),
      step('tag', 'action.setTag', doneAt + 20 * MIN, { port: 'next', inputs: { tag: 'In Review' } }),
      step('done', 'logic.end', doneAt + 20 * MIN, { port: '' })
    ],
    startedAt: doneAt,
    updatedAt: doneAt + 20 * MIN,
    endedAt: doneAt + 20 * MIN
  }
  const waitingAt = now - 4 * MIN
  const waiting: WorkflowRun = {
    ...structuredClone(base),
    id: DEMO_WAITING_RUN_ID,
    subject: { repositoryId: 'demo-repo', worktreeId: 'wt-login' },
    concurrencyKey: 'wt-login',
    inputs: { ask: true, note: 'Users on slow networks' },
    trigger: { kind: 'manual', by: 'user', test: false },
    status: 'waiting',
    steps: [
      step('start', 'trigger.manual', waitingAt, { port: 'next' }),
      step('tests', 'action.shell', waitingAt, { endedAt: waitingAt + 38_000, port: 'next', inputs: { command: 'npm test' }, outputs: { exitCode: 0, stdout: DEMO_TEST_OUTPUT, stderr: '' } }),
      step('check', 'logic.if', waitingAt + 38_000, { port: 'true' }),
      step('ask', 'decide.request', waitingAt + 38_000, { status: 'waiting', inputs: { question: 'Ship it?' } })
    ],
    wait: { kind: 'decision', question: 'Ship it?', options: DEMO_SHIP_OPTIONS },
    startedAt: waitingAt,
    updatedAt: waitingAt + 38_000
  }
  return [waiting, done]
}

const ACTIVE: readonly RunStatus[] = ['queued', 'running', 'waiting']
export const isActiveRun = (r: Pick<WorkflowRun, 'status'>): boolean => ACTIVE.includes(r.status)

/** A run's summary, as the real server's engine makes it */
export function summaryOf(r: WorkflowRun): WorkflowRunSummary {
  const nodeId = r.steps.at(-1)?.nodeId
  return {
    id: r.id,
    workflowId: r.workflowId,
    status: shownRunStatus(r),
    subject: r.subject,
    by: r.trigger.by,
    startedAt: r.startedAt,
    updatedAt: r.updatedAt,
    ...(r.endedAt !== undefined ? { endedAt: r.endedAt } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(r.error ? { error: r.error } : {}),
    // Run handling: as the real server's summary, while an active run is paused
    ...(r.paused && isActiveRun(r) ? { paused: true as const } : {})
  }
}

/** The Request decisions the runs wait on, oldest first */
export function pendingDecisionsOf(runs: readonly WorkflowRun[]): PendingWorkflowDecision[] {
  const out: PendingWorkflowDecision[] = []
  for (const r of runs) {
    const index = r.steps.length - 1
    const waiting = r.steps[index]
    if (r.status !== 'waiting' || r.wait?.kind !== 'decision' || waiting?.status !== 'waiting') continue
    out.push({
      runId: r.id,
      workflowId: r.workflowId,
      workflowName: r.workflowName,
      nodeId: waiting.nodeId,
      step: index,
      question: r.wait.question,
      options: r.wait.options,
      worktreeId: r.subject?.worktreeId ?? null,
      since: waiting.startedAt
    })
  }
  return out.sort((a, b) => a.since - b.since || a.runId.localeCompare(b.runId))
}

/** Writes what the project carries of the runs (`runs` newest first): active summaries, pending decisions, each workflow's last run */
export function syncWorkflows(project: Project, runs: readonly WorkflowRun[]): void {
  const active = runs.filter(isActiveRun).sort((a, b) => a.startedAt - b.startedAt)
  if (active.length > 0) project.workflowRuns = active.map(summaryOf)
  else delete project.workflowRuns
  const pending = pendingDecisionsOf(runs)
  if (pending.length > 0) project.pendingDecisions = pending
  else delete project.pendingDecisions
  for (const w of project.workflows ?? []) {
    const mine = runs.filter((r) => r.workflowId === w.id)
    let last = w.lastRun ? mine.find((r) => r.id === w.lastRun?.id) : undefined
    // The engine's rule (engine.ts save), per run saved since the last sync, oldest save first: a run is the last run when
    // there is none, it is that run, it started later, or (run handling) an older run going again (Run from here) while
    // the last run isn't going. So a run that went again stays the last run after it ends
    const saved = mine.filter((r) => synced.get(r) !== r.updatedAt).sort((a, b) => a.updatedAt - b.updatedAt || (isNewer(a, b) ? 1 : -1))
    for (const r of saved) {
      const again = isActiveRun(r) && !!last && !isActiveRun(last) && r.steps.some((s) => s.manual?.action === 'runFrom')
      if (!last || last === r || isNewer(r, last) || again) last = r
    }
    // Its last run is no longer kept: the newest that is
    last ??= mine[0]
    if (last) w.lastRun = summaryOf(last)
    else delete w.lastRun
  }
  for (const r of runs) synced.set(r, r.updatedAt)
}

/** Each run's updatedAt as syncWorkflows last saw it: a run whose updatedAt moved since was saved */
const synced = new WeakMap<WorkflowRun, number>()

/** The engine's order of runs: started later, or at the same time with the greater id */
function isNewer(a: Pick<WorkflowRun, 'id' | 'startedAt'>, b: Pick<WorkflowRun, 'id' | 'startedAt'>): boolean {
  return a.startedAt > b.startedAt || (a.startedAt === b.startedAt && a.id > b.id)
}
