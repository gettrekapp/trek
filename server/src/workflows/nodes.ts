// The workflow node handlers (PROTOCOL.md, "Workflows"): what each step does, through a
// WorkflowEnv so the engine's tests drive them with fakes. A handler fails by throwing; an error
// with `outputs` keeps them on the step (a command's exit code and output).
import type { Project } from '../../../src/shared/model/types'
import type { HistoryValue } from '../../../src/shared/model/history.ts'
import type { DecisionRecord, NodeKind, RunSubject, StepRecord, TicketStatuses, WaitCondition, WorkflowNode, WorkflowRun } from '../../../src/shared/model/workflows.ts'
import { DECIDE_DEFAULT_THRESHOLD, MAX_PR_COMMENT, PR_COMMENT_HISTORY_CHARS } from '../../../src/shared/model/workflows.ts'
import { evalExpr } from '../../../src/shared/workflows/expr.ts'
import { renderShellCommand, renderTemplate } from '../../../src/shared/workflows/template.ts'
import { subjectWorktree } from './values.ts'
import { resolveDecideProvider, type DecideAvailability } from '../../../src/shared/workflows/validate.ts'
import { decideKeys, requestOptions } from '../../../src/shared/workflows/registry.ts'
import { JEV_NEEDS_KEY, afterJevFailed, agentPrompt, agentRetryPrompt, decideStateOf, fromJev, jevQuestion, parseAgentReply, type DecideAnswer } from '../../../src/shared/workflows/decide.ts'
import { DEFAULT_AGENT_ID } from '../../../src/shared/plugins/agents.ts'
import type { DecisionReply, DecisionRequest } from '../../../src/shared/plugins/decisions.ts'
import type { TicketDetails } from '../../../src/shared/plugins/server.ts'
import type { PrRemote } from '../../../src/shared/workflows/reads.ts'

export interface WorkflowEnv {
  now(): number
  call(projectId: string, method: string, params: Record<string, unknown>, reason: string): Promise<unknown>
  /** Starts the session (its agent running); `reason` is the run's, for the project history */
  startSession(p: { projectId: string; worktreeId: string | null; title: string; prompt: string; llm?: unknown; context: { kind: 'workflow'; workflowId: string; runId: string; nodeId: string }; reason: string }): string
  /**
   * The session's status and whether an agent runs it now (it has a pty; not after it was stopped, nor
   * since a server restart until it is resumed); `undefined` when it is gone
   */
  sessionStatus(projectId: string, sessionId: string): { status: string; running: boolean } | undefined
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
  shell(command: string, cwd: string, timeoutMs: number, env: Record<string, string>, signal?: AbortSignal, stdin?: string): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; stopped?: boolean }>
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
  /** Ticket writes (W3b), through the ticket provider on in the project that owns the id; a failure rejects with the step error's text */
  tickets: {
    /** The status names a Set ticket status step can pick (`workflow.ticketStatuses`); never rejects for the provider */
    statuses(projectId: string, signal?: AbortSignal): Promise<TicketStatuses>
    /** Sets the ticket's status by name, in the ticket's own team; the status before and after */
    setStatus(projectId: string, ticketId: string, status: string, signal?: AbortSignal): Promise<{ previous: string; status: string; changed: boolean }>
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
    ticket(projectId: string, ticketId: string, signal?: AbortSignal): Promise<TicketDetails>
    pr(projectId: string, url: string, signal?: AbortSignal): Promise<PrRemote>
  }
  /** Records a worktree history line as Trek with the run's reason (W3b: what a write step changed); never throws */
  recordWorktree(projectId: string, entry: WorktreeEntry, reason: string): void
}

/** A worktree history line a step records (W3b) */
export interface WorktreeEntry {
  repoId: string
  branch: string
  kind: 'ticket.status' | 'pr.comment'
  from?: HistoryValue
  to?: HistoryValue
}

export type NodeResult =
  | { port: string; outputs?: Record<string, unknown>; inputs?: Record<string, unknown>; sessionId?: string; subject?: RunSubject; decision?: DecisionRecord }
  | { wait: WaitCondition; outputs?: Record<string, unknown>; inputs?: Record<string, unknown>; sessionId?: string }

export type WaitEvent =
  | { kind: 'session'; status: 'done' | 'complete' | 'exited' }
  | { kind: 'time' }
  | { kind: 'timeout' }
  /**
   * Request decision (W2b): someone picked `key`; `by` the client kind (`desktop`, `web`, `phone`), or `mcp`
   * for an agent (W4a), whose session and reason `answeredBy` keeps on the step
   */
  | { kind: 'decision'; key: string; by: string; answeredBy?: StepRecord['answeredBy'] }

export interface NodeRunContext {
  project: Project
  run: Pick<WorkflowRun, 'id' | 'workflowId' | 'workflowName' | 'subject'> & Partial<WorkflowRun>
  node: WorkflowNode
  values: Record<string, unknown>
  env: WorkflowEnv
  /** Aborted when the run is cancelled or ends, the engine stops, or the project is deleted */
  signal?: AbortSignal
}

export interface NodeHandler {
  run(ctx: NodeRunContext): Promise<NodeResult>
  resume?(ctx: NodeRunContext, event: WaitEvent): NodeResult
}

export class StepError extends Error {
  outputs?: Record<string, unknown>
  /** A Decide step's record so far (W2a): kept on the failed step */
  decision?: DecisionRecord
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
const minutes = (v: unknown, fallback: number): number => (Number.isInteger(v) ? (v as number) : fallback)
const reasonOf = (ctx: NodeRunContext): string => `workflow ${ctx.run.workflowName} run ${ctx.run.id}`

function branchOf(ctx: NodeRunContext): { repoId: string; branch: string; path: string; note?: string; ticket?: string; pr?: string } {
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
    ...(data?.pr ? { pr: data.pr } : {})
  }
}

const next = async (): Promise<NodeResult> => ({ port: 'next' })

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

/** W6a: Run quick button, Custom tags and Speak until their handlers land: the step fails, On error applies */
const notYet: NodeHandler = {
  run: async () => {
    throw new StepError("this server can't run this step yet")
  }
}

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

export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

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
    const cwd = subjectWorktree(ctx.project, ctx.run.subject)?.worktree.path ?? null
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
  'action.createWorktree': {
    run: async (ctx) => {
      const repositoryId = str(ctx.node.config.repositoryId)
      const branch = nonEmpty(renderTemplate(str(ctx.node.config.branch), ctx.values).trim(), 'Branch')
      const created = (await ctx.env.call(ctx.project.id, 'worktree.create', { repoId: repositoryId, branch, createBranch: true }, reasonOf(ctx))) as { worktreeId: string }
      return { port: 'next', inputs: { repositoryId, branch }, outputs: { worktreeId: created.worktreeId, branch }, subject: { repositoryId, worktreeId: created.worktreeId } }
    }
  },
  'action.startAgent': {
    run: async (ctx) => {
      const c = ctx.node.config
      const prompt = renderTemplate(str(c.prompt), ctx.values)
      // A title is one line: a value's newlines and tabs become single spaces (other control characters are still refused)
      const rendered = str(c.title) ? renderTemplate(str(c.title), ctx.values).replace(/\s*[\t\n\r\v\f]\s*/g, ' ').trim() : `${ctx.run.workflowName} · ${ctx.node.id}`
      const title = Array.from(rendered).slice(0, 80).join('')
      const found = subjectWorktree(ctx.project, ctx.run.subject)
      if (ctx.run.subject && !found) throw new StepError("this run's worktree is gone")
      const sessionId = ctx.env.startSession({
        projectId: ctx.project.id, worktreeId: found ? found.worktree.id : null, title, prompt,
        ...(c.llm !== undefined ? { llm: c.llm } : {}),
        context: { kind: 'workflow', workflowId: ctx.run.workflowId, runId: ctx.run.id, nodeId: ctx.node.id },
        reason: reasonOf(ctx)
      })
      const inputs = { prompt, title }
      if (c.wait !== true) return { port: 'next', inputs, sessionId, outputs: { sessionId, status: 'started' } }
      return { wait: { kind: 'session', sessionId, timeoutAt: ctx.env.now() + minutes(c.timeoutMinutes, 60) * 60_000 }, inputs, sessionId }
    },
    resume: (ctx, event) => {
      const mins = minutes(ctx.node.config.timeoutMinutes, 60)
      const sessionId = ctx.run.steps?.findLast((s) => s.nodeId === ctx.node.id)?.sessionId
      if (event.kind === 'timeout') throw new StepError(`the agent did not finish within ${mins} minutes`, { status: 'timeout', ...(sessionId ? { sessionId } : {}) })
      if (!sessionId) throw new StepError('this step started no session')
      return { port: 'next', outputs: { sessionId, status: event.kind === 'session' ? event.status : 'done' } }
    }
  },
  'action.sendPrompt': {
    run: async (ctx) => {
      const c = ctx.node.config
      const from = ctx.run.steps?.findLast((s) => s.nodeId === str(c.from))
      const sessionId = from?.sessionId
      if (!sessionId) throw new StepError(`step ${str(c.from)} started no session in this run`)
      const prompt = renderTemplate(str(c.prompt), ctx.values)
      await ctx.env.call(ctx.project.id, 'session.sendPrompt', { sessionId, text: prompt }, reasonOf(ctx))
      if (c.wait !== true) return { port: 'next', inputs: { prompt }, sessionId, outputs: { status: 'started' } }
      return { wait: { kind: 'session', sessionId, timeoutAt: ctx.env.now() + minutes(c.timeoutMinutes, 60) * 60_000, needsBusy: true }, inputs: { prompt }, sessionId }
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
      const r = await ctx.env.shell(command, found.worktree.path, mins * 60_000, env, ctx.signal)
      const outputs = { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
      if (r.stopped) throw new StepError('the command was stopped', outputs)
      if (r.timedOut) throw new StepError(`the command did not finish within ${mins} minutes`, outputs)
      if (r.exitCode !== 0) throw new StepError(`the command exited with ${r.exitCode}`, outputs)
      return { port: 'next', inputs: { command }, outputs }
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
  'action.setTicketStatus': setTicketStatus,
  'action.commentOnPr': commentOnPr,
  'action.quickButton': notYet,
  'action.customTags': notYet,
  'action.speak': notYet,
  'decide.ask': { run: decide },
  'decide.request': requestDecision
}
