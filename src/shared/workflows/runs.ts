// What a client says about a workflow run and what its Run form sends (W4b: the desktop's Workflows page
// and the phone's Workflows screens use the same words and the same input rules). Pure and
// dependency-free beyond the model, so the phone imports it (scripts/sharedForMobile.test.mjs).
import type { PrimaryBlock, RunBy, RunCaller, RunStatus, StepManual, StepRecord, StepStatus, WaitCondition, Workflow, WorkflowInput, WorkflowRun, WorkflowRunSummary } from '../model/workflows.ts'
import { MAX_RUN_INPUT_TEXT, TICKET_SEARCH_FAILED } from '../model/workflows.ts'
import { stackUsageText } from '../stacks.ts'

const STARTED_BY: Record<RunBy, string> = {
  user: 'Started by you',
  mcp: 'Started by an agent',
  trek: 'Started by Trek',
  schedule: 'Started by its schedule',
  pr: 'Started by a PR event',
  task: 'Started from a task',
  ticket: 'Started by a ticket status change',
  automation: 'Started by an automation',
  workflow: 'Started by another workflow'
}

/**
 * Who or what started a run, " (test)" for a hand run with a test event: a summary's `by`/`test`, or a full
 * run's trigger; a full run an agent started over MCP names its session when the call did (W4a)
 */
export function startedByText(r: Pick<WorkflowRunSummary, 'by' | 'test'> | (Pick<WorkflowRun, 'trigger' | 'startedBy'> & Partial<Pick<WorkflowRun, 'startedByRun'>>)): string {
  const by = 'trigger' in r ? r.trigger.by : r.by
  // Runs stored before W3a have no trigger.test: only `true` is a test
  const test = 'trigger' in r ? r.trigger.test === true : r.test === true
  const session = 'trigger' in r && by === 'mcp' ? r.startedBy?.sessionTitle : undefined
  const parent = 'trigger' in r && by === 'workflow' ? r.startedByRun?.workflowName : undefined
  const words = session ? `Started by ${session} (agent)` : parent ? `Started by ${parent} (workflow)` : (STARTED_BY[by] ?? `Started by ${String(by)}`)
  return `${words}${test ? ' (test)' : ''}`
}

/**
 * W7c: the workflow's ticket search failure ("Ticket search failed: …") while it is on, for its list row (desktop and
 * phone); null when it is off, has no problem or has another one
 */
export function ticketSearchProblem(w: Pick<Workflow, 'enabled' | 'lastTriggerProblem'>): string | null {
  const text = w.lastTriggerProblem?.text
  return w.enabled && typeof text === 'string' && text.startsWith(TICKET_SEARCH_FAILED) ? text : null
}

/**
 * Who answered a Request decision: the kind of client it came from ('desktop', 'web', 'phone'), or '' when its
 * time limit ran out; `agent` (W4a): an agent answered over MCP, named by its session when the call said
 */
export function answeredByText(by: string, agent?: { sessionTitle?: string }): string {
  if (agent) return agent.sessionTitle ? `Answered by ${agent.sessionTitle} (agent)` : 'Answered by an agent'
  return by === '' ? 'Timed out' : `Answered on ${by}`
}

/** W5: what a step read just before it ran, "Read ticket at 09:12 · Read PR at 09:12"; null when it read nothing */
export function readsText(reads: StepRecord['reads'] | undefined, time: (ms: number) => string): string | null {
  const parts: string[] = []
  if (reads?.ticket !== undefined) parts.push(`Read ticket at ${time(reads.ticket)}`)
  if (reads?.pr !== undefined) parts.push(`Read PR at ${time(reads.pr)}`)
  return parts.length > 0 ? parts.join(' · ') : null
}

/** A Run form's fields by input key: text as typed (a number's too), yes/no as a boolean */
export type RunForm = Record<string, string | boolean>

/** A plain decimal: sign, digits, fraction, exponent (Number() would also take 0x10, 0b11, Infinity) */
const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/

export function initialRunForm(defs: readonly WorkflowInput[]): RunForm {
  return Object.fromEntries(defs.map((d) => [d.key, d.type === 'boolean' ? false : '']))
}

/** A Run form filled from saved inputs (a workflow automation's), runInputsFrom's reverse: what no input has is left as initialRunForm's */
export function runFormFrom(defs: readonly WorkflowInput[], inputs: Record<string, unknown> | undefined): RunForm {
  const form = initialRunForm(defs)
  for (const d of defs) {
    const v = inputs?.[d.key]
    if (d.type === 'boolean') form[d.key] = v === true
    else if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) form[d.key] = String(v)
  }
  return form
}

/**
 * The form as the run's inputs, typed the way the server checks them (checkRunInputs is strict): text
 * as typed, a number as a number, yes/no as true/false (always sent: a checkbox has no "not given"),
 * a choice as its option. An empty field is not sent. `errors` by key, in the server's words with
 * the field's label.
 */
export function runInputsFrom(form: RunForm, defs: readonly WorkflowInput[]): { inputs: Record<string, unknown>; errors: Record<string, string> } {
  const inputs: Record<string, unknown> = {}
  const errors: Record<string, string> = {}
  for (const d of defs) {
    const raw = form[d.key]
    if (d.type === 'boolean') {
      inputs[d.key] = raw === true
      continue
    }
    const text = typeof raw === 'string' ? raw : ''
    if ((d.type === 'number' ? text.trim() : text) === '') {
      if (d.required) errors[d.key] = `${d.label} is required`
      continue
    }
    if (d.type === 'string') {
      if (text.length > MAX_RUN_INPUT_TEXT) errors[d.key] = `${d.label} is too long (at most ${MAX_RUN_INPUT_TEXT} characters)`
      else inputs[d.key] = text
    } else if (d.type === 'number') {
      const t = text.trim()
      const n = Number(t)
      if (PLAIN_NUMBER.test(t) && Number.isFinite(n)) inputs[d.key] = n
      else errors[d.key] = `${d.label} must be a number`
    } else if ((d.options ?? []).includes(text)) {
      inputs[d.key] = text
    } else {
      errors[d.key] = `${d.label} must be one of ${(d.options ?? []).join(', ')}`
    }
  }
  return { inputs, errors }
}

/**
 * A wait the run can't end by itself: a Request decision (someone has to answer), a Promote's wait for the main
 * checkout (another run holds it), a Start stack's wait for a dev stack slot (other stacks hold them), or a pause
 * (someone has to resume it). Only these show as Waiting; a step waiting on its own work (its agents, a prompt's turn, a
 * Wait step's timer) is still running.
 */
export function waitsOnOthers(wait: Pick<WaitCondition, 'kind'> | undefined): boolean {
  return wait?.kind === 'decision' || wait?.kind === 'primary' || wait?.kind === 'stackSlot' || wait?.kind === 'paused'
}

/** A run's status as it is shown: 'waiting' only while it waits on others (waitsOnOthers), 'running' otherwise */
export function shownRunStatus(run: Pick<WorkflowRun, 'status'> & Partial<Pick<WorkflowRun, 'wait'>>): RunStatus {
  return run.status === 'waiting' && !waitsOnOthers(run.wait) ? 'running' : run.status
}

/** A step's status as it is shown, by the run's wait (pass it for the run's last step only), as shownRunStatus */
export function shownStepStatus(step: Pick<StepRecord, 'status'>, wait: WaitCondition | undefined): StepStatus {
  return step.status === 'waiting' && !waitsOnOthers(wait) ? 'running' : step.status
}

/** Run handling: a run's state as clients show it: a run status, or `paused` */
export type RunState = RunStatus | 'paused'

/**
 * Run handling: a run's state as lists and its view show it: `paused` while an active run is paused (held before its next
 * step, or its current step still finishing), else shownRunStatus's. For a full run (a summary has no wait: summaryRunState)
 */
export function shownRunState(run: Pick<WorkflowRun, 'status'> & Partial<Pick<WorkflowRun, 'wait'>> & Partial<Pick<WorkflowRun, 'paused'>>): RunState {
  if (run.paused && (run.status === 'running' || run.status === 'waiting')) return 'paused'
  return shownRunStatus(run)
}

/**
 * Run handling: a run summary's state as lists show it: `paused` while an active run is paused, else the summary's status
 * as it is (a summary has no wait: the server already sends its shown status, 'waiting' only while it waits on others)
 */
export function summaryRunState(r: Pick<WorkflowRunSummary, 'status' | 'paused'>): RunState {
  return r.paused && (r.status === 'running' || r.status === 'waiting') ? 'paused' : r.status
}

/** Run handling: the run is held before its next step (its wait is the pause): there is no current step to act on */
export function pausedHeld(run: Pick<WorkflowRun, 'status'> & Partial<Pick<WorkflowRun, 'wait'>>): boolean {
  return run.status === 'waiting' && run.wait?.kind === 'paused'
}

/**
 * Run handling: who acted by hand, as the run's notes name them: "you" from a client (desktop, web, phone), the agent's
 * session over MCP ("Reviewer (agent)", or "an agent" when its session has no title)
 */
export function actorText(by: string, agent?: Pick<RunCaller, 'sessionTitle'>): string {
  if (agent || by === 'mcp') return agent?.sessionTitle ? `${agent.sessionTitle} (agent)` : 'an agent'
  return 'you'
}

/**
 * Run handling: the run's pause line, for the desktop's run view and the phone's run screen: "Paused by you at 10:12"
 * once held, "Pausing after this step (paused by you at 10:12)" while its current step finishes; null when it isn't
 * paused (or has ended). `time` writes a time of day
 */
export function pausedText(run: Pick<WorkflowRun, 'status'> & Partial<Pick<WorkflowRun, 'wait' | 'paused'>>, time: (ms: number) => string): string | null {
  const p = run.paused
  if (!p || (run.status !== 'running' && run.status !== 'waiting')) return null
  const who = `by ${actorText(p.by, p.agent)} at ${time(p.at)}`
  return pausedHeld(run) ? `Paused ${who}` : `Pausing after this step (paused ${who})`
}

const MANUAL_WORDS: Record<StepManual['action'], string> = {
  complete: 'Marked complete',
  fail: 'Marked failed',
  retry: 'Retried',
  runFrom: 'Ran again from here'
}

/** Run handling: a record someone acted on by hand: "Marked complete by you", "Retried by an agent", "Ran again from here by Fixer (agent)" */
export function manualText(manual: Pick<StepManual, 'action' | 'by' | 'agent'>): string {
  const words = MANUAL_WORDS[manual.action] ?? String(manual.action)
  return `${words} by ${actorText(manual.by, manual.agent)}`
}

/** "1st", "2nd", "3rd", "4th", "11th", "21st"… */
export function ordinal(n: number): string {
  const tens = n % 100
  if (tens >= 11 && tens <= 13) return `${n}th`
  const last = n % 10
  return `${n}${last === 1 ? 'st' : last === 2 ? 'nd' : last === 3 ? 'rd' : 'th'}`
}

/**
 * W6b: a run's lines about main checkouts, for the desktop's run view and the phone's run screen: it holds one (or is
 * moving its branch into one, while the hold is provisional), and/or it waits for one (with its place in line when
 * `workflowRun.get` said it). Empty when neither.
 */
export function primaryLines(run: Pick<WorkflowRun, 'status' | 'primary' | 'wait'>): string[] {
  const lines: string[] = []
  if (run.primary) lines.push(run.primary.promoting ? `Moving ${run.primary.branch} into the main checkout…` : 'Holding the main checkout')
  const wait = run.wait
  if (run.status === 'waiting' && wait?.kind === 'primary') {
    lines.push(wait.position !== undefined ? `Waiting for the main checkout (${ordinal(wait.position)} in line)` : 'Waiting for the main checkout')
  }
  return lines
}

/** Whether `v` is a PrimaryBlock as the wire carries it (a worker's `worktree.primaryFree` answer) */
export function isPrimaryBlock(v: unknown): v is PrimaryBlock {
  if (!v || typeof v !== 'object') return false
  const b = v as Record<string, unknown>
  switch (b.reason) {
    case 'changes':
      return Number.isInteger(b.count) && (b.count as number) >= 0
    case 'branch':
      return (b.branch === null || typeof b.branch === 'string') && typeof b.want === 'string'
    case 'missing':
    case 'busy':
      return true
    default:
      return false
  }
}

/**
 * What a run waiting for a main checkout tells the user blocks it (the desktop's run view and worktree strip, the
 * phone's run screen), or null: nothing they can act on (free, not looked at yet, or busy for a moment)
 */
export function primaryBlockedText(blocked: PrimaryBlock | undefined): string | null {
  switch (blocked?.reason) {
    case 'changes': {
      const what = blocked.count === 1 ? '1 uncommitted change' : `${blocked.count} uncommitted changes`
      return `Blocked: the main checkout has ${what}. Commit, stash or discard them to let the promote go.`
    }
    case 'branch':
      return `Blocked: the main checkout is ${blocked.branch === null ? 'on a detached HEAD' : `on ${blocked.branch}`}, not ${blocked.want}. Switch it back to let the promote go.`
    case 'missing':
      return "Blocked: the main checkout's folder is missing."
    default:
      return null
  }
}

/**
 * The block of the run `runId` as the project's active run summaries say it (`project.workflowRuns`), shown only while
 * the run waits for a main checkout
 */
export function runBlockedText(runId: string, active: readonly WorkflowRunSummary[] | undefined): string | null {
  return primaryBlockedText((active ?? []).find((r) => r.id === runId)?.blocked)
}

/**
 * Stack slots: a run's lines about dev stacks, for the desktop's run view and the phone's run screen: its wait for a slot
 * (place in line and the project's usage when `workflowRun.get` said them), and the stacks it stops when it ends (or is
 * stopping, once ended). Empty when neither.
 */
export function stackLines(run: Pick<WorkflowRun, 'status'> & Partial<Pick<WorkflowRun, 'wait' | 'stacks'>>): string[] {
  const lines: string[] = []
  const wait = run.wait
  if (run.status === 'waiting' && wait?.kind === 'stackSlot') {
    const parts = [
      ...(wait.position !== undefined ? [`${ordinal(wait.position)} in line`] : []),
      ...(wait.running !== undefined && wait.max !== undefined ? [stackUsageText({ running: wait.running, max: wait.max })] : [])
    ]
    lines.push(parts.length > 0 ? `Waiting for a dev stack slot (${parts.join(' · ')})` : 'Waiting for a dev stack slot')
  }
  const stacks = run.stacks ?? []
  if (stacks.length > 0) {
    const what = stacks.length === 1 ? `the dev stack of ${stacks[0]!.branch}` : `${stacks.length} dev stacks`
    const active = run.status === 'queued' || run.status === 'running' || run.status === 'waiting'
    lines.push(active ? `Stops ${what} when it ends` : `Stopping ${what}…`)
  }
  return lines
}

/** W7a: a Start agents step's agents and their sessions, as its outputs record them, in order; malformed entries left out */
export function agentSessionsOf(outputs: Record<string, unknown> | undefined): { key: string; sessionId: string; status: string }[] {
  const agents = outputs?.agents
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return []
  return Object.entries(agents as Record<string, unknown>).flatMap(([key, a]) => {
    if (!a || typeof a !== 'object') return []
    const { sessionId, status } = a as { sessionId?: unknown; status?: unknown }
    return typeof sessionId === 'string' ? [{ key, sessionId, status: typeof status === 'string' ? status : '' }] : []
  })
}

const AGENT_ENDED: ReadonlySet<string> = new Set(['done', 'complete', 'exited'])

/**
 * W7a: a Start agents step's line, for the desktop's run view and the phone: "3 agents · all done" ("· 2 done, 1 exited" or
 * "· all exited" when some ended exited), "2 of 3 done" (while it
 * waits, by its `sessions` wait's settled sessions: pass the run's wait for its last step only), "3 agents started" (no
 * Wait, or a start that failed part way); each of those ends " · 2 reused" or " · all reused" when a later pass prompted agents
 * again (Reuse); '' for another kind or a step that recorded no agents
 */
export function agentsLabel(step: Pick<StepRecord, 'kind' | 'status' | 'outputs' | 'inputs'>, wait?: WaitCondition): string {
  if (step.kind !== 'action.startAgents') return ''
  const agents = agentSessionsOf(step.outputs)
  const n = agents.length
  if (n === 0) return ''
  const done = step.status === 'waiting' && wait?.kind === 'sessions' ? agents.filter((a) => wait.settled.includes(a.sessionId)).length : agents.filter((a) => AGENT_ENDED.has(a.status)).length
  const count = `${n} ${n === 1 ? 'agent' : 'agents'}`
  const reused = Array.isArray(step.inputs?.reused) ? step.inputs.reused.length : 0
  // Reuse: how many agents a later pass prompted again instead of starting
  const tail = reused === 0 ? '' : reused === n ? ' · all reused' : ` · ${reused} reused`
  if (done === n) {
    // Ended: an agent whose session exited (stopped, closed, or gone) didn't finish its work as done does
    const exited = agents.filter((a) => a.status === 'exited').length
    if (exited === 0) return `${count} · all done${tail}`
    return exited === n ? `${count} · all exited${tail}` : `${count} · ${n - exited} done, ${exited} exited${tail}`
  }
  if (step.status !== 'waiting' && agents.every((a) => a.status === 'started')) return `${count} started${tail}`
  return `${done} of ${n} done${tail}`
}
