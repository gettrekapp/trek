// Workflows (PROTOCOL.md, "Workflows"): a project's no-code processes, as node graphs the server
// runs step by step. Type-only, so it is safe for `node --test`, the daemon and the phone.

import type { AutomationMissed } from './types.ts'
import type { TicketStatusChoice } from '../plugins/tickets.ts'

/** A property's type. `nullable`: the value may be null (no ticket, an optional input). */
export type PropertyType =
  | { kind: 'string'; nullable?: boolean }
  | { kind: 'number'; nullable?: boolean }
  | { kind: 'boolean'; nullable?: boolean }
  | { kind: 'datetime'; nullable?: boolean }
  | { kind: 'enum'; values: string[]; nullable?: boolean }
  | { kind: 'list'; of: PropertyType; nullable?: boolean }
  | { kind: 'object'; fields: Record<string, PropertyType>; nullable?: boolean }

/** A value a run is given when it starts, asked for by the Run dialog */
export interface WorkflowInput {
  /** /^[a-z][A-Za-z0-9_]{0,39}$/, unique in the workflow; read as `inputs.<key>` */
  key: string
  /** 1–80 characters */
  label: string
  type: 'string' | 'number' | 'boolean' | 'enum'
  /** For `enum`: 1–50 distinct non-empty options */
  options?: string[]
  required: boolean
}

export type NodeKind =
  | 'trigger.manual'
  | 'trigger.schedule'
  | 'trigger.pr'
  | 'trigger.task'
  | 'trigger.ticket'
  | 'logic.if'
  | 'logic.end'
  | 'logic.wait'
  | 'action.createWorktree'
  | 'action.startAgent'
  | 'action.startAgents'
  | 'action.workFindings'
  | 'action.closeSessions'
  | 'action.sendPrompt'
  | 'action.shell'
  | 'action.setTag'
  | 'action.setNote'
  | 'action.setTicket'
  | 'action.linkPr'
  | 'action.readTicket'
  | 'action.setTicketStatus'
  | 'action.setTicketAssignee'
  | 'action.commentOnPr'
  | 'action.quickButton'
  | 'action.customTags'
  | 'action.speak'
  /** Starts another Run by hand workflow of the project as this run's child; with wait, waits for it */
  | 'action.runWorkflow'
  | 'action.promote'
  | 'action.returnFromPrimary'
  | 'action.startStack'
  | 'action.stopStack'
  | 'decide.ask'
  | 'decide.request'

/**
 * The steps that write outside Trek (W3b: a ticket's status, a pull request comment; a ticket's assignee); offered only
 * with `workflowWrites` (Set ticket assignee also needs `workflowTicketAssignee`)
 */
export const WRITE_KINDS = ['action.setTicketStatus', 'action.setTicketAssignee', 'action.commentOnPr'] as const

/**
 * Where a Run quick button step runs its button (W6a): a new tab in the run's worktree, a new Global tab, or an earlier
 * step's tab; W7c: an open Global tab found by its title (`tabTitle`)
 */
export const QUICK_BUTTON_WHERE = ['new', 'global', 'step', 'globalTab'] as const
export type QuickButtonWhere = (typeof QUICK_BUTTON_WHERE)[number]
/** Where Start agent starts its session (W6a); absent = 'worktree' */
export const AGENT_WHERE = ['worktree', 'global'] as const
/** Close sessions: the step kinds whose sessions it closes (their `sessionId`, and Start agents' agents) */
export const CLOSE_SESSION_STEPS: readonly string[] = ['action.startAgent', 'action.startAgents', 'action.workFindings'] satisfies readonly NodeKind[]

/** A workflow as a Run workflow step's reference check sees it (subruns.ts runWorkflowTargetOf) */
export interface WorkflowRefTarget {
  id: string
  name: string
  /** Its trigger's kind; null with none */
  trigger: string | null
  needsWorktree: boolean
  inputs: WorkflowInput[]
}

/** The project lists a workflow's steps name (W6a), for the checker's reference problems; absent = not checked */
export interface WorkflowRefs {
  quickButtons: ReadonlyArray<{ id: string; label: string; text: string }>
  globalQuickButtons: ReadonlyArray<{ id: string; label: string; text: string }>
  /** `initialMessage`: the type's first message, for a typed Start agent with Wait and no Prompt */
  sessionTypes: ReadonlyArray<{ id: string; name: string; initialMessage?: string }>
  customTags: ReadonlyArray<{ id: string; name: string }>
  /**
   * W7c: the ticket providers on in the project, with whether each can search (`TicketWriter.search`), for a ticket trigger
   * for any ticket; absent = not checked (only `workflow.save` fills it, from the plugin registry)
   */
  ticketProviders?: ReadonlyArray<TicketSearchProvider>
  /**
   * The project's workflows a Run workflow step may start (its target, whether it runs by hand, needs a worktree, its
   * inputs); absent = not checked
   */
  workflows?: ReadonlyArray<WorkflowRefTarget>
}

/** The trigger kinds (W3a adds schedule, PR event and task started; W3c a linked ticket's status changing); a workflow has exactly one */
export const TRIGGER_KINDS = ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task', 'trigger.ticket'] as const
export type TriggerKind = (typeof TRIGGER_KINDS)[number]

/**
 * What a PR trigger listens for: the pull request watch's events (src/shared/prWatch.ts `PrEvent` kinds).
 * W3b adds approved and changesRequested: the PR's review decision changing (trigger-only: the watch
 * never prompts or notices for them). W5 adds opened: a PR newly linked by `branch.setPr`, read open for the
 * first time (trigger-only too).
 */
export const PR_TRIGGER_EVENTS = ['opened', 'checksFailed', 'checksPassed', 'comments', 'conflict', 'merged', 'closed', 'approved', 'changesRequested'] as const
export type PrTriggerEvent = (typeof PR_TRIGGER_EVENTS)[number]

/** Workflows W5: a ticket's kind of status (Linear's state types), and its priority */
export const TICKET_STATUS_KINDS = ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'] as const
export type TicketStatusKind = (typeof TICKET_STATUS_KINDS)[number]
export const TICKET_PRIORITIES = ['none', 'urgent', 'high', 'medium', 'low'] as const
export type TicketPriority = (typeof TICKET_PRIORITIES)[number]

/** Read ticket: a pull request's state as the tracker's attachment says it ('unknown' when it doesn't) */
export const TICKET_PR_STATES = ['open', 'merged', 'closed', 'unknown'] as const
export type TicketPrState = (typeof TICKET_PR_STATES)[number]
/** Read ticket: one pull request attached to a ticket */
export interface TicketPullRequest {
  url: string
  state: TicketPrState
}

/** A ticket as a workflow step reads it (Workflows W5): `ticket.*` beyond its id */
export interface TicketDetails {
  title: string
  /** '' when it has none */
  description: string
  /** The status's name, as the tracker spells it ('In Review') */
  status: string
  statusKind: TicketStatusKind
  /** The assignee's display name; null when unassigned; '' when the tracker gives no name */
  assignee: string | null
  /** The assignee is the tracker's signed-in user (the key's owner) */
  assignedToMe: boolean
  labels: string[]
  priority: TicketPriority
  /** Read ticket: the ticket's browser link; absent: the server builds it from the provider's link form */
  url?: string
  /** Read ticket: the tracker's suggested git branch for the ticket (Linear's branchName); '' or absent when it has none */
  branchName?: string
  /** Read ticket: the pull requests attached to the ticket, newest attached first; absent: none */
  pullRequests?: TicketPullRequest[]
}
/** Workflows W5: a pull request's values as a run reads them */
export const PR_STATES = ['open', 'merged', 'closed'] as const
export type PrState = (typeof PR_STATES)[number]
export const PR_MERGEABLE = ['mergeable', 'conflicting', 'unknown'] as const
export type PrMergeable = (typeof PR_MERGEABLE)[number]
export const PR_CHECKS = ['none', 'pending', 'passing', 'failing'] as const
export type PrChecks = (typeof PR_CHECKS)[number]
export const PR_REVIEWS = ['approved', 'changesRequested', 'none'] as const
export type PrReview = (typeof PR_REVIEWS)[number]

/** Who started a run: a hand run's caller (user, mcp, trek), or the event source that started it (W3a; W3c: ticket) */
export const RUN_BY = ['user', 'mcp', 'trek', 'schedule', 'pr', 'task', 'ticket', 'automation', 'workflow'] as const
export type RunBy = (typeof RUN_BY)[number]

/** The task a task-started run is for: `task.*` in its expressions */
export interface RunTask {
  id: string
  title: string
  /** The task's details ('' when it has none) */
  description: string
  /** The branch made for it */
  branch: string
}

/** W7c: the ticket an any-ticket run is for (`trigger.ticket.*`): what the search found, cut to MAX_RUN_TICKET_* */
export interface RunTicket {
  id: string
  /** The status it entered, as the tracker spells it */
  status: string
  /** '' when it has none */
  title: string
  /** Its link; '' when the tracker gave none */
  url: string
}

/** W7c: a ticket provider on in the project, as `workflow.ticketSearchProviders` lists it */
export interface TicketSearchProvider {
  /** Its plugin's id ('linear') */
  id: string
  /** Its plugin's name ('Linear') */
  name: string
  /** Its plugin's writer has `search`: a ticket trigger for any ticket can use it */
  canSearch: boolean
}

/** W7c: a ticket trigger's scope; absent = 'linked' (W3c: tickets linked to the project's worktrees) */
export const TICKET_SCOPES = ['linked', 'any'] as const
export type TicketScope = (typeof TICKET_SCOPES)[number]

/**
 * What started a run (`run.trigger`); `kind` is the trigger node's kind without `trigger.`. `test`: a
 * hand run of an event trigger with a test event (its `by` is the caller). A run stored before W3a has no `test`.
 */
export type RunTrigger =
  | { kind: 'manual'; by: RunBy; test: false }
  | { kind: 'schedule'; by: RunBy; test: boolean; slot: number }
  | { kind: 'pr'; by: RunBy; test: boolean; event: PrTriggerEvent; checks: string[]; comments: number }
  | { kind: 'task'; by: RunBy; test: boolean; task: RunTask }
  /** W3c: a linked ticket's status changed from `from` to `to`; `byWorkflow`: a workflow's Set ticket status step made the change */
  | { kind: 'ticket'; by: RunBy; test: boolean; scope?: 'linked'; from: string; to: string; byWorkflow: boolean }
  /** W7c: a ticket entered one of an any-ticket trigger's statuses (the search watch), with no worktree */
  | { kind: 'ticket'; by: RunBy; test: boolean; scope: 'any'; event: 'entered'; ticket: RunTicket }

type WithoutBy<T> = T extends unknown ? Omit<T, 'by'> : never
/** A run's trigger without `by`: what an event, or a hand run's test event, gives the engine's start */
export type RunTriggerFields = WithoutBy<RunTrigger>

/**
 * `workflow.ticketStatuses` (W3b): the status names a Set ticket status step can pick, under the name of
 * the ticket provider that lists them ('Linear'), or why there are none (no provider on, one that can't
 * set statuses, no key, the tracker's error)
 */
export type TicketStatuses = { provider: string; statuses: TicketStatusChoice[] } | { unsupported: string }

export type OnError = 'fail' | 'continue' | 'route'

/** A Decide step's kind of question (W2a) */
export type DecideMode = 'choice' | 'yesno' | 'score'

/** Who answers a Decide step: Jev (the typesafe plugin), an agent, or Jev when a key is set and the agent otherwise */
export type DecideProviderSetting = 'auto' | 'jev' | 'agent'

/** One of a Decide step's options (choice) or levels (score, lowest first); `key` is also its port */
export interface DecideOption {
  key: string
  description: string
}

/** One of a Request decision step's buttons (W2b); `key` is also its port */
export interface RequestOption {
  key: string
  label: string
}

export interface WorkflowNode {
  /** /^[A-Za-z][A-Za-z0-9_]{0,39}$/, unique in the workflow; read as `steps.<id>` */
  id: string
  kind: NodeKind
  /** Canvas position (W1b) */
  position: { x: number; y: number }
  /** The kind's settings (registry.ts); unknown keys are kept */
  config: Record<string, unknown>
  /** Absent: 'fail' */
  onError?: OnError
}

export interface WorkflowEdge {
  id: string
  from: { node: string; port: string }
  to: { node: string }
}

export interface WorkflowSettings {
  /** What a run does while another of this workflow is going on the same worktree (or, without one, at all) */
  concurrency: 'parallel' | 'skip' | 'queue'
  /** A new Decide step's provider; absent = 'auto' (workflows saved before W2a have none) */
  decideProvider?: DecideProviderSetting
  /** Approve each step: a run pauses before every step but the trigger, End and Request decision until someone approves it; absent = off */
  stepApproval?: boolean
}

export type RunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'

/** What the project carries of a run: enough for lists (who started it, where it is) and for a window to refetch the run */
export interface WorkflowRunSummary {
  id: string
  workflowId: string
  status: RunStatus
  subject: RunSubject | null
  /** Who started it: the run's `trigger.by` */
  by: RunBy
  /** W3a: present (true) when the run was a hand run with a test event */
  test?: true
  /** Run handling: present (true) while the run is paused */
  paused?: true
  startedAt: number
  /** Bumped by every change to the run */
  updatedAt: number
  endedAt?: number
  /** The node it is on (running, waiting) or ended at */
  nodeId?: string
  error?: string
  /**
   * While it waits for a main checkout (Promote): why that checkout isn't free, as the queue's last look saw it (the
   * engine's, kept in memory: republished when it changes). Absent when free, not looked at yet, or not waiting there.
   */
  blocked?: PrimaryBlock
}

/**
 * Why a repository's main checkout isn't free for a workflow's Promote: it has uncommitted changes (`count` paths, as
 * `git status --porcelain` lists them), it is off its default branch (`branch` null: a detached HEAD; `want` the default
 * branch), its folder is missing, or it is busy for a moment (a promote or return moving it, an operation blocking it,
 * or a look that couldn't tell)
 */
export type PrimaryBlock =
  | { reason: 'changes'; count: number }
  | { reason: 'branch'; branch: string | null; want: string }
  | { reason: 'missing' }
  | { reason: 'busy' }

export interface Workflow {
  id: string
  /** 1–80 characters */
  name: string
  /** At most 500 characters; absent when empty */
  description?: string
  /** Stored false whenever the graph has error-level problems */
  enabled: boolean
  /** 1 on create, bumped by every save */
  version: number
  inputs: WorkflowInput[]
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  settings: WorkflowSettings
  /** Board notes; absent when there are none */
  notes?: WorkflowNote[]
  /** Board frames; absent when there are none */
  frames?: WorkflowFrame[]
  createdAt: number
  updatedAt: number
  /** The newest run's summary; set by the server */
  lastRun?: WorkflowRunSummary
  /** W3a, set by the server: a schedule trigger's next slot, while the workflow is on */
  nextRunAt?: number
  /** W3a, set by the server: the latest event that could not start a run; cleared by the next event that does */
  lastTriggerProblem?: { at: number; text: string }
  /** W3a, set by the server: a schedule trigger's slots that passed while it could not run, for the missed-runs prompt */
  missed?: AutomationMissed
  /** W3a, the server's own bookkeeping (clients ignore it): the latest schedule slot handled */
  scheduleState?: { lastSlot: number }
}

/** What `workflow.save` takes (no id = create) */
export interface WorkflowInputDraft {
  id?: string
  name: string
  description?: string
  enabled: boolean
  inputs: WorkflowInput[]
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  settings: WorkflowSettings
  /** Absent: keep the stored ones (a create: none). [] clears. */
  notes?: WorkflowNote[]
  frames?: WorkflowFrame[]
}

export interface WorkflowProblem {
  severity: 'error' | 'warning'
  message: string
  nodeId?: string
  edgeId?: string
  /** The node config field the problem is in */
  field?: string
}

export interface RunSubject {
  repositoryId: string
  worktreeId: string
}

/** A dev stack a run's Start stack started: stack.sh down runs for it when the run ends (absent: Keep running was on) */
export interface RunStack {
  worktreeId: string
  /** For the run's note */
  branch: string
  at: number
  /** Worker servers 2c-2b: the worker it is on (absent: home) */
  server?: StepServer
}

/** W6b: the main checkout a run holds, from its Promote until its Return (or the automatic return when it ends) */
export interface RunPrimary {
  repositoryId: string
  /** The run's branch, checked out in the main checkout */
  branch: string
  /** The main checkout's worktree id */
  mainWorktreeId: string
  /** When the run took it (ms) */
  at: number
  /**
   * The sessions its Promote moved into the main checkout (their ids): on its Return (or the automatic return) they
   * follow the branch with those the run started; the main checkout's other sessions stay there
   */
  moved?: string[]
  /**
   * Provisional: stored as the promote began, before it went through (the promote's own result replaces it). A server
   * stopped meanwhile gives the branch back on recovery if the promote went through
   */
  promoting?: true
  /** Worker servers 2c-2b: the worker it is on (absent: home) */
  server?: StepServer
}

export type WaitCondition =
  /**
   * Start agent / Send prompt: until the session settles (done with no open decision, complete, exited) or `timeoutAt`.
   * W8: a decision answered sets `needsBusy` again (the answer starts a new turn)
   */
  | {
      kind: 'session'
      sessionId: string
      timeoutAt: number
      /** Resume only after the session has been busy since the wait began (Send prompt: it may already be done) */
      needsBusy?: boolean
      /** Set by the engine once the session has been busy (working, attention) since the wait began */
      busySeen?: boolean
    }
  /**
   * Start agents (W7a): until every one of its sessions has settled (done with no open decision, complete, exited; gone
   * or no agent runs it),
   * or `timeoutAt`. `settled` lists those that have, in about the order they did (those found settled
   * together, as when the wait begins or after a restart, in `sessionIds` order); stored at once, so a restart keeps them
   */
  | {
      kind: 'sessions'
      sessionIds: string[]
      settled: string[]
      timeoutAt: number
      /**
       * W8: sessions whose open decision was answered while they weren't busy, and (reuse) sessions a later pass prompted
       * again: each settles only once it has been busy (working, attention) again, or has exited. Absent when none
       */
      busyNeeded?: string[]
      /** Never set: busyNeeded lists the sessions that need it (new ones never do) */
      needsBusy?: false
    }
  /** Wait: until `at` */
  | { kind: 'time'; at: number }
  /** Run workflow: until the run it started ends, or `timeoutAt` */
  | { kind: 'run'; runId: string; timeoutAt: number }
  /** Request decision (W2b): until someone picks an option (workflowRun.answer), or `timeoutAt` */
  | {
      kind: 'decision'
      /** The question, rendered */
      question: string
      options: RequestOption[]
      /** Absent: it waits until answered or cancelled */
      timeoutAt?: number
      /** Approve each step: the gate before the waiting step runs (its options are stepGate.ts' GATE_OPTIONS), not a Request decision */
      gate?: true
    }
  /**
   * Promote (W6b): until the repository's main checkout is free and this run is first in its queue, or `timeoutAt`.
   * `queuedAt` orders the queue (older first, then the lower run id) and survives a restart. `position`, the run's
   * place in line (1: next), is filled by `workflowRun.get` only; it is never stored.
   */
  | {
      kind: 'primary'
      repositoryId: string
      queuedAt: number
      timeoutAt: number
      position?: number
      /** Worker servers 2c-2b: the worker whose main checkout this waits for, its id; absent: home */
      server?: string
      /** Why the main checkout isn't free, as the queue's last look saw it: filled by `workflowRun.get` only; never stored */
      blocked?: PrimaryBlock
    }
  /**
   * Start stack: until the project has a free dev stack slot (stack.usage under settings.maxRunningStacks) and this run is
   * first in line (older `queuedAt`, then lower run id), or `timeoutAt`. `position` (1: next), `running` and `max` are
   * filled by `workflowRun.get` only (the engine's last look); never stored.
   */
  | {
      kind: 'stackSlot'
      queuedAt: number
      timeoutAt: number
      position?: number
      running?: number
      max?: number | null
      /** Worker servers 2c-2b: the worker whose stack slots this waits for, its id; absent: home */
      server?: string
    }
  /**
   * Run handling: the run is paused before its next step (`WorkflowRun.paused`) until someone resumes it
   * (workflowRun.resume). No timer
   */
  | { kind: 'paused' }

export type StepStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled'

/** What a Decide step recorded about its answer (W2a); never a key */
export interface DecisionRecord {
  provider: 'jev' | 'agent'
  /** Auto asked Jev first and it failed */
  fellBack?: { from: 'jev'; error: string }
  /** Jev only: option or level key → probability */
  probabilities?: Record<string, number>
  /** Jev only */
  usage?: { inputTokens: number; outputTokens: number }
  /** The confidence was under the step's threshold */
  lowConfidence: boolean
  /** What was sent with the question */
  state: Record<string, unknown>
  /** Agent only: the agent that answered */
  agent?: string
}

/**
 * Who started, cancelled or answered a run over MCP (W4a): the calling session, when the call's
 * terminalId named one of the project's, and the reason it gave. Set by the server only.
 */
export interface RunCaller {
  terminalId?: string
  sessionTitle?: string
  reason?: string
  /** The run the calling session belongs to (a session a Start agent step opened), set by the server from that session's context: run_workflow's loop guard follows it */
  runId?: string
}

/** The run (and its Run workflow step) that started this one: `WorkflowRun.startedByRun` */
export interface RunParent {
  runId: string
  nodeId: string
  workflowId: string
  workflowName: string
}

/** Worker servers 2c-1: the worker a step's session or worktree is on */
export interface StepServer {
  id: string
  name: string
}

/**
 * Run handling: someone acted on a step by hand. `by` is the client kind (desktop, web, phone) or `mcp`; `agent` is the MCP
 * caller. `complete`: marked complete; `fail`: marked failed; `retry`: stopped and run again in a new record; `runFrom`:
 * an ended run ran again from this step (this record and every later one are set aside)
 */
export interface StepManual {
  action: 'complete' | 'fail' | 'retry' | 'runFrom'
  by: string
  at: number
  agent?: RunCaller
}

export interface StepRecord {
  nodeId: string
  kind: NodeKind
  status: StepStatus
  /** The node's config with its templates rendered */
  inputs?: Record<string, unknown>
  /** What the node produced: `steps.<nodeId>.*` for later nodes */
  outputs?: Record<string, unknown>
  /** The port it left by */
  port?: string
  error?: string
  /** A session it started or prompted */
  sessionId?: string
  /** A Decide step's answer details */
  decision?: DecisionRecord
  /** W4a: a Request decision answered over MCP (its outputs' `answeredBy` is then `mcp`) */
  answeredBy?: { kind: 'mcp' } & RunCaller
  /** Approve each step: who let this step run (`rest`: and the rest of the run), and when; `by` as a decision's (client kind or `mcp`) */
  approval?: { key: 'run' | 'rest'; by: string; at: number }
  /** Run handling: who acted on this step by hand, and how */
  manual?: StepManual
  /**
   * Run handling: kept in the run's history but no longer counts. It's left out of steps.<id>.* values and passes, and
   * the run never goes on from it (a retried record; every record from a Run from here point on)
   */
  setAside?: true
  /** W5: when this step read its ticket or PR (ms; a cached read keeps the read's own time) */
  reads?: { ticket?: number; pr?: number }
  /**
   * W6b: a Promote step's promote began then (ms; stored just before it starts). Recovery puts a running Promote step
   * without it back in its queue (it was only looking); with it, the step is interrupted as other side effects are
   */
  promotingAt?: number
  /**
   * Stack slots: a Start stack step's stack.up began then (ms; stored just before it starts). A cancel from here keeps the
   * stack slot turn until the step returns; recovery puts a running Start stack without it back in its queue (it was only
   * looking), and interrupts one with it (its run's stacks are stopped)
   */
  stackStartingAt?: number
  /**
   * Run handling: a Return from primary step's demote began then (ms; stored just before it starts). A demote can't be
   * stopped half-way, so hand actions on the step are refused while it runs
   */
  demotingAt?: number
  /**
   * W7b: Work through findings: the finding it is on (0-based; `total` once all are done), how many it works through, and
   * which (`ids`, the run's finding ids in the order worked, fixed on its first pass so a later report never shifts them).
   * A restart keeps it (the step fails there, PROTOCOL.md "Findings")
   */
  progress?: { index: number; total: number; ids?: string[] }
  /** 2c-1: the worker this step's session or new worktree is on (absent: home) */
  server?: StepServer
  /** 2c-1: the step waits on a session whose worker is offline now (cleared when it is back) */
  offline?: true
  startedAt: number
  endedAt?: number
}

export interface WorkflowRun {
  id: string
  projectId: string
  workflowId: string
  workflowName: string
  workflowVersion: number
  /** The graph as it was when the run started */
  snapshot: { inputs: WorkflowInput[]; nodes: WorkflowNode[]; edges: WorkflowEdge[] }
  subject: RunSubject | null
  /** The subject worktree id at start, or null; fixed for the run's life — runs with the same workflow and key don't overlap per settings.concurrency */
  concurrencyKey: string | null
  inputs: Record<string, unknown>
  trigger: RunTrigger
  status: RunStatus
  steps: StepRecord[]
  wait?: WaitCondition
  error?: string
  /** W4a: the MCP call that started it (`trigger.by` is `mcp`) */
  startedBy?: RunCaller
  /** The run whose Run workflow step started this one (`trigger.by` is `workflow`) */
  startedByRun?: RunParent
  /** W4a: the MCP call that cancelled it */
  cancelledBy?: RunCaller
  /** W6b: the main checkout this run holds (set by Promote, cleared by Return or the automatic return) */
  primary?: RunPrimary
  /** The dev stacks this run started and stops when it ends */
  stacks?: RunStack[]
  /** W6b: what the server did for the run outside its steps (the automatic return): at most MAX_RUN_NOTES, each at most MAX_RUN_NOTE characters */
  notes?: string[]
  /** W7b: what the run's agents reported with report_finding, in report order: at most MAX_RUN_FINDINGS */
  findings?: Finding[]
  /**
   * 2c-1: the sessions this run started on worker servers, by session id. Home reads them where it reads a home
   * session's `context` (kind workflow): the worker never gets a context. Saved with the run; looked up on active runs only
   */
  workerSessions?: Record<string, { nodeId: string; workerId: string; name: string }>
  /** Approve each step: fixed at start (the workflow's setting or the hand run's choice); cleared by a Run the rest answer */
  stepApproval?: true
  /** Run handling: paused (workflowRun.pause); the run holds before its next step until resumed. `by` as StepManual's */
  paused?: { by: string; at: number; agent?: RunCaller }
  /**
   * Run handling: the next record the run makes is this node's, not the one the last live record's port leads to (Retry
   * step, Run from here). Cleared in the save that adds that record
   */
  startAt?: { nodeId: string }
  startedAt: number
  updatedAt: number
  endedAt?: number
}

/** A Request decision waiting for an answer (W2b): `Project.pendingDecisions`, set by the server */
export interface PendingWorkflowDecision {
  runId: string
  workflowId: string
  workflowName: string
  nodeId: string
  /** The waiting step's index in the run's steps: an answer names it, so a loop's later visit isn't answered by a click meant for an earlier one */
  step: number
  question: string
  options: RequestOption[]
  /** The run's subject worktree, or null */
  worktreeId: string | null
  /** When the waiting step started */
  since: number
}

export const MAX_WORKFLOWS = 50
export const MAX_WORKFLOW_NAME = 80
export const MAX_WORKFLOW_DESCRIPTION = 500
export const MAX_WORKFLOW_NODES = 200
export const MAX_WORKFLOW_EDGES = 400
export const MAX_WORKFLOW_INPUTS = 20
/** Board items (notes and frames): visual only, never in validation or a run's snapshot */
export const MAX_WORKFLOW_NOTES = 50
export const MAX_WORKFLOW_FRAMES = 50
export const MAX_NOTE_TEXT = 2000
export const MAX_FRAME_LABEL = 80
export const BOARD_MIN_SIZE = 80
export const BOARD_MAX_SIZE = 4000
export const BOARD_COLORS = ['yellow', 'green', 'blue', 'pink', 'grey'] as const
export type BoardColor = (typeof BOARD_COLORS)[number]

export interface BoardSize {
  w: number
  h: number
}

/** A sticky note on the canvas: plain text, line breaks kept */
export interface WorkflowNote {
  /** 1–40 characters, unique among the workflow's notes and frames */
  id: string
  position: { x: number; y: number }
  size: BoardSize
  /** At most MAX_NOTE_TEXT characters; may be empty */
  text: string
  color: BoardColor
}

/** A labeled box drawn behind steps; what lies inside it moves with it (by position, never stored) */
export interface WorkflowFrame {
  id: string
  position: { x: number; y: number }
  size: BoardSize
  /** At most MAX_FRAME_LABEL characters; may be empty */
  label: string
  color: BoardColor
}
/** A node's config, as JSON */
export const MAX_NODE_CONFIG = 32_000
/** Characters in one string run input */
export const MAX_RUN_INPUT_TEXT = 10_000
/** Steps one run may take */
export const MAX_RUN_STEPS = 200
/** W6b: a run's notes: at most this many (the newest kept) */
export const MAX_RUN_NOTES = 20
/** W6b: a run note's length, in characters (code points) */
export const MAX_RUN_NOTE = 500
/** Ended runs kept per workflow */
export const MAX_KEPT_RUNS = 50
/** Read ticket: the most characters of a ticket's description a read keeps (the run record stores it); cut with a note */
export const MAX_TICKET_DESCRIPTION = 20_000
/** Read ticket: the most pull requests of a ticket a read keeps */
export const MAX_TICKET_PRS = 50
/** Shell output kept per stream per step, in bytes (UTF-8) */
export const MAX_SHELL_OUTPUT = 64 * 1024
/** A Decide option's or level's key (it is also the step's port) */
export const DECIDE_KEY_RE = /^[a-z][a-z0-9_]{0,29}$/
/** W7a: a Start agents agent's key (`steps.<id>.agents.<key>`, a later step's `agent`) */
export const AGENT_KEY_RE = /^[a-z][a-z0-9_]{0,23}$/
/** W7a: [min, max] agents of a Start agents step */
export const START_AGENTS_LIMITS = [2, 6] as const
/** A Run workflow step's `status` output: no wait, `started` or `queued`; with wait, how the run it started ended, or `timedOut` */
export const RUN_WORKFLOW_STATUSES = ['started', 'queued', 'succeeded', 'failed', 'cancelled', 'timedOut'] as const
/** Runs a chain of starts may hold (a run, the run that started it, …): run_workflow's guard and Run workflow's */
export const MAX_RUN_CHAIN = 10

/** W7b: a finding's severity, most severe first */
export const FINDING_SEVERITIES = ['critical', 'important', 'minor'] as const
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number]

/** W7b: one finding an agent of the run reported (report_finding) */
export interface Finding {
  /** `f1`, `f2`… in report order */
  id: string
  /** The step that started the reporting session (its `Session.context.nodeId`) */
  nodeId: string
  /** That step's record index in `run.steps`: its pass, when it runs in a loop */
  pass: number
  sessionId: string
  /** A Start agents agent's key; else the step's recorded tab title; else its node id */
  agent: string
  severity: FindingSeverity
  /** 1–200 characters, one line */
  title: string
  /** At most 4000 characters */
  detail?: string
  /** At most 500 characters */
  file?: string
  /** 1 or more */
  line?: number
  at: number
}

/** W7b: what report_finding takes beside the session (checkFindingInput) */
export type FindingInput = Pick<Finding, 'severity' | 'title' | 'detail' | 'file' | 'line'>

export const MAX_RUN_FINDINGS = 200
export const MAX_FINDING_TITLE = 200
export const MAX_FINDING_DETAIL = 4000
export const MAX_FINDING_FILE = 500

/** W7b: where Work through findings sends its prompts: one new fixer tab, or an earlier step's tab */
export const WORK_FINDINGS_WHERE = ['new', 'step'] as const
/** W7b: the severities Work through findings works through when its config names none */
export const WORK_FINDINGS_DEFAULT_SEVERITIES: readonly FindingSeverity[] = ['critical', 'important']
/** W7b: a new Work through findings step's prompt (finding.* is this finding's) */
export const WORK_FINDINGS_DEFAULT_PROMPT = 'Fix this {{ finding.severity }} finding from {{ finding.agent }}: {{ finding.title }}\n{{ finding.location }}\n\n{{ finding.detail }}'
/** Ports every Decide step has: no option may take their names */
export const DECIDE_RESERVED_KEYS: readonly string[] = ['low_confidence', 'error']
/** [min, max] options for a choice, levels for a score */
export const DECIDE_LIMITS = { choice: [2, 20], score: [2, 10] } as const
export const DECIDE_DEFAULT_THRESHOLD = 0.6
/** Properties a Decide step may send as its state */
export const MAX_DECIDE_STATE = 50
/** [min, max] options of a Request decision step */
export const REQUEST_LIMITS = [2, 6] as const
/** Ports a Request decision step may have besides its options: no option may take their names */
export const REQUEST_RESERVED_KEYS: readonly string[] = ['timeout', 'error']
/** Characters in a Request decision option's label */
export const MAX_REQUEST_LABEL = 60
/** [min, max] minutes of a Request decision's timeout */
export const REQUEST_TIMEOUT_LIMITS = [1, 10080] as const

/** Characters kept of a workflow's lastTriggerProblem text */
export const MAX_TRIGGER_PROBLEM = 300

/** Longest status name a Set ticket status step takes (W3b), in characters */
export const MAX_TICKET_STATUS = 100
/** Who a Set ticket assignee step assigns: the provider's signed-in user (its API key's), nobody, or a person by name or email */
export const TICKET_ASSIGNEE_TO = ['me', 'nobody', 'person'] as const
export type TicketAssigneeTo = (typeof TICKET_ASSIGNEE_TO)[number]
/** Longest person (name or email) a Set ticket assignee step takes, as written and as rendered, in characters */
export const MAX_TICKET_ASSIGNEE = 200
/** Statuses a ticket trigger's To (at least 1) or From (0: any status) lists, at most (W3c) */
export const MAX_TICKET_TRIGGER_STATUSES = 20
/** W7c: an any-ticket run's `trigger.ticket` fields, at most (characters; the router cuts a search's, a test event is refused past them) */
export const MAX_RUN_TICKET_ID = 100
export const MAX_RUN_TICKET_TITLE = 500
export const MAX_RUN_TICKET_URL = 2000
/** W7c: how a failed ticket search starts the workflow's lastTriggerProblem (the list row tells it by this) */
export const TICKET_SEARCH_FAILED = 'Ticket search failed: '
/** Longest Comment on PR body (W3b), in characters, as written and as rendered */
export const MAX_PR_COMMENT = 10_000
/** Characters of a comment kept in its `pr.comment` history entry (W3b) */
export const PR_COMMENT_HISTORY_CHARS = 120
