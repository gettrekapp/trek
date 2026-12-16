// What a window does to its project, behind one seam: a server window (3c-2) sends each action
// to its trek-server. Every method speaks the store's ids (terminal ids, worktree instance ids,
// a row's worktree id); the v2 backend maps them to v2 with the projector's V2IdMap. An empty window
// has the idle backend, which has no features and does nothing.
//
// Terminal streams are not here: a server window attaches to its server's PtyStream directly
// (syncV2Terminals in terminals.ts).
//
// Errors: every method returns a promise, so the v2 backend can reject with the server's
// ClientError. `worktrees.create` rejects for its caller (the Add Worktree dialog) to show;
// `worktrees.remove` and `repos.*` report failures through their own dialogs and resolve. The
// methods callers fire and forget (`sessions.start`, `restart`, `close`, `worktrees.load`,
// `unload`, `unloadAll`) report a refusal in a dialog and resolve (`start` with null), never
// reject; the v2 backend skips the dialog for NOT_CONNECTED, which the offline window already shows.
import { NO_FEATURES, type BackendFeatures } from './backendFeatures.ts'
import { errorText } from './v2/errors.ts'
import { unavailableStream } from './plugins/pluginStream.ts'
import type { PluginStream } from '../../shared/plugins/client.ts'
import type { LlmSelection } from '../../shared/providers/types'
import type { AgentModel } from '../../shared/plugins/agents'
import type { AgentUsageEntry } from '../../shared/protocolV2'
import type {
  ChangesSource,
  CommitInfo,
  ComposeAction,
  ContainerAction,
  ContainerInfo,
  DockerLogEvent,
  GitWorktreeInfo,
  Repository,
  SessionType,
  SkillInfo,
  StackLogChunk,
  StackStatus,
  WorktreeChanges,
  WorktreeInstance
} from '../../shared/types'
import type { TunnelPort } from '../../shared/tunnel.ts'
import type { StackUsage } from '../../shared/stacks'
import type { PluginWelcome } from './plugins/presence'
import type { AutomationInput, ReviewComment, TaskInput } from '../../shared/model/types'
import type { RunStatus, TicketSearchProvider, TicketStatuses, WorkflowInputDraft, WorkflowProblem, WorkflowRun, WorkflowRunSummary } from '../../shared/model/workflows'
import type { DecideAvailability } from '../../shared/workflows/validate'
import type { PromoteOutcome } from '../../shared/promote'
import type { HistoryEvent, HistoryPage } from '../../shared/model/history'
import type { McpToolCatalog } from '../../shared/mcpTools'
import type { ServerLabels } from '../../shared/serverLabels.ts'
import type { PromoteAsked } from './v2/promoteFlow'

/** What `review.add` takes: a comment before the server gives it an id and a time. */
export type NewReviewComment = Omit<ReviewComment, 'id' | 'at'>

export type { BackendFeatures, FeatureName } from './backendFeatures.ts'

/**
 * A worktree row by its id: a row's `worktreeId` (v2) or a legacy instance id (a primary id for home's main checkout).
 * Any GitWorktreeInfo fits. Never a path: two servers' rows can share one (a worker's clone at home's path).
 */
export type RowRef = { worktreeId: string }

/**
 * Where a new session goes: a row by its worktree id, or a worktree instance by its id (a primary id for home's main
 * checkout). Never by path (RowRef).
 */
export type SessionTarget = RowRef

export interface CreateWorktreeRequest {
  repoId: string
  branch: string
  /** true cuts a new branch from the default branch; false checks out an existing one */
  createBranch: boolean
  /** Pull request number whose head is fetched into `branch` first; needs createBranch: false */
  fromPr?: number
  /** The PR's link: its provider names the ref fromPr fetches (`features.prResolve`) */
  prUrl?: string
  /** Worker servers (`features.worker`): where to create it, a worker's id; absent is 'home' */
  server?: 'auto' | 'home' | string
}

/** `history.feed`'s filters: each one given narrows the project feed (PROTOCOL.md, "Project history") */
export interface HistoryFeedQuery {
  level?: 1 | 2 | 3
  types?: readonly ('worktree' | 'automation' | 'workflow' | 'task' | 'session')[]
  repoId?: string
  /** With `repoId`: that branch's worktree and the subject events in it */
  branch?: string
  actor?: 'user' | 'mcp' | 'trek'
  before?: string
  limit?: number
}

/**
 * What `workflows.ticketStatuses` resolves (W3b): the statuses a Set ticket status step may pick, and the name of the
 * provider they are from (its plugin's name: 'Linear'); or why there are none. The protocol's own type.
 */
export type TicketStatusesAnswer = TicketStatuses

/**
 * What `workflows.ticketSearchProviders` resolves (W7c): the ticket providers on in the project, each with whether it can search
 * (an any-ticket trigger's choice); or why there are none.
 */
export type TicketSearchProvidersAnswer = { providers: TicketSearchProvider[] } | { unsupported: string }

/** What `tasks.start` resolves (W3a): a session start's tab, or a workflow start's run (or why it didn't start; the worktree stays) */
export interface TaskStartResult {
  /** Without a workflow: the session the task started */
  sessionId?: string
  /** The window's id for the new worktree: without a workflow once its session's tab shows, with one once the window lists it */
  windowWorktreeId?: string
  /** With a workflow: the new worktree's branch */
  branch?: string
  /** With a workflow: its run on the new worktree */
  runId?: string
  /** With a workflow that refused the start: why (the worktree was made and is kept) */
  runError?: string
  linkWarnings?: string[]
}

export interface WindowBackend {
  readonly kind: 'idle' | 'v2'
  readonly features: BackendFeatures
  readonly sessions: {
    /** Resolves the new terminal id, or null when the target is unknown */
    start(target: SessionTarget, sessionType?: SessionType, llm?: LlmSelection): Promise<string | null>
    /** A new Global panel tab, of a session type or plain: resolves its terminal id, or null when none started. The Global agent runs it, not the type's own */
    startGlobal(sessionType?: SessionType): Promise<string | null>
    restart(terminalId: string): Promise<void>
    /** Ends the session for good, wherever it runs */
    close(terminalId: string): Promise<void>
    /** `expected`: the title the edit started from; a v2 backend refuses the rename if it changed meanwhile */
    rename(terminalId: string, title: string, expected?: string): Promise<void>
    /** Types the text into the session and submits it */
    sendPrompt(terminalId: string, text: string, focus?: boolean): Promise<void>
    enqueue(terminalId: string, text: string): Promise<void>
    setQueue(terminalId: string, queue: string[]): Promise<void>
    /** Removes the queued prompt at `index`, if it still is `expected` */
    dequeue(terminalId: string, index: number, expected: string): Promise<void>
    markComplete(terminalId: string, complete: boolean): Promise<void>
    /** The user has seen the session: clears attention and done */
    seen(terminalId: string): Promise<void>
    /** The user dismissed the session's open decision */
    dismissDecision(terminalId: string): Promise<void>
  }
  readonly worktrees: {
    load(worktreeId: string): Promise<void>
    unload(worktreeId: string): Promise<void>
    unloadAll(): Promise<void>
    /** Resolves the new worktree's path and its v2 id. Rejects on failure, for the caller to show. */
    /** `server`: the worker it went to, when the reply names one (worker servers) */
    create(req: CreateWorktreeRequest): Promise<{ path: string; worktreeId?: string; server?: string }>
    /**
     * Asks the user first; resolves without removing anything if they decline.
     * Reports a failure in its own dialog and resolves.
     */
    remove(info: GitWorktreeInfo, instance: WorktreeInstance | undefined): Promise<void>
    /** The sidebar's worktree order, as the store's `worktreeKey`s */
    setOrder(keys: string[]): Promise<void>
    /**
     * The order in the server's form (`<repoId> id:<wid>`, `<repoId> <path>`), sent as it is: the one-time write-back of
     * a migrated order, which keeps the entries no row matches now (a worker that hasn't connected yet)
     */
    writeOrder(order: string[]): Promise<void>
    /** The v2 worktree of the row with this id, for a move to another server (feature `moveWorktree`); null if it isn't one */
    moveRef(worktreeId: string): { projectId: string; worktreeId: string } | null
    /**
     * Promote to primary (feature `promote`, 5e): the server's plan, the confirmation (with the
     * dev stack's checkbox, as Delete), the teardown, then `worktree.promote`. Reports its own
     * failures and resolves what came of it. `asked`: an agent's promote_to_primary asked (claimed
     * before the teardown, settled by the server from `worktree.promote {requestId}`).
     */
    promote(info: GitWorktreeInfo, instance: WorktreeInstance | undefined, asked?: PromoteAsked): Promise<PromoteOutcome>
    /** "Promote branch to worktree" (feature `promote`): the main checkout's branch into a new worktree */
    demote(info: GitWorktreeInfo): Promise<void>
    /**
     * promote_to_primary's requests to this window: each runs `promote`. Starts the backend's one
     * follower (later calls do nothing); it lives until the window leaves the project, through
     * reconnects, and says `promote.listen` on each connect.
     */
    followPromoteRequests(): void
    /**
     * Tells the server what this window shows (`ui.report`, feature `ui`): now, on each connect,
     * when the selection changes and when the window gains focus; and shows the session a
     * `ui.focus` asks for, without raising the window. One per backend (later calls do nothing),
     * until the window leaves the project.
     */
    followSelection(): void
  }
  readonly git: {
    listWorktrees(repoId: string): Promise<GitWorktreeInfo[]>
    listBranches(repoId: string): Promise<string[]>
    /** `source` (feature `review`) defaults to the branch against its base */
    changes(loc: RowRef, source?: ChangesSource): Promise<WorktreeChanges>
    diff(loc: RowRef, source?: ChangesSource): Promise<Record<string, string>>
    /** The newest 100 commits on the worktree's HEAD, newest first (feature `review`) */
    commits(loc: RowRef): Promise<CommitInfo[]>
    pull(loc: RowRef, branch: string): Promise<void>
    push(loc: RowRef, branch: string): Promise<void>
    /** A fresh `git status` of the worktree on its server; null when git cannot read it */
    dirty(loc: RowRef): Promise<boolean | null>
    /**
     * Throws away uncommitted work (`worktree.discard`): `paths`' files back to HEAD and their
     * untracked ones deleted, or without `paths` every change and untracked file. Ignored files stay.
     */
    discard(loc: RowRef, paths?: string[]): Promise<void>
  }
  /**
   * Docker on the project's server's machine (feature `docker`). Each rejects with the server's
   * error (TOOL_ERROR `missing` when docker is not installed there).
   */
  readonly docker: {
    list(): Promise<ContainerInfo[]>
    container(action: ContainerAction, id: string): Promise<void>
    /** docker compose in the repository's main checkout; resolves its exit code. Its output comes as `onLog` */
    compose(repoId: string, action: ComposeAction): Promise<number>
    /** The output of this window's compose runs; returns the unsubscribe */
    onLog(listener: (event: DockerLogEvent) => void): () => void
  }
  /** The worktrees' dev stacks on the server's machine (feature `stacks`), by row id */
  readonly stacks: {
    status(loc: RowRef): Promise<StackStatus>
    up(loc: RowRef, starter: boolean): Promise<void>
    down(loc: RowRef): Promise<number>
    destroy(loc: RowRef): Promise<number>
    log(loc: RowRef, fileId: number, offset: number): Promise<StackLogChunk>
    /**
     * The project's starting and running dev stacks and its limit (feature `stackLimit`).
     * 2c-2b: `server`, a worker id: that worker's stacks against the project's limit
     */
    usage(server?: string): Promise<StackUsage>
  }
  /** Remote stack port forwarding (feature `portForward`): the ports a worktree may forward now */
  readonly tunnel: {
    ports(loc: RowRef): Promise<TunnelPort[]>
  }
  /** A worktree's Claude Code skills and commands, and the server user's (feature `skills`) */
  readonly skills: {
    list(loc: RowRef): Promise<SkillInfo[]>
  }
  /** The agents' model lists, asked on the window's server (`agents.models`, capability `agentInfo`, plugins A2): an endpoint's (Local's) or the static list; and their usage there (`agents.usage`, feature `agentUsage`) */
  readonly agents: {
    models(provider: string): Promise<AgentModel[]>
    usage(): Promise<AgentUsageEntry[]>
  }
  /** Worker servers (1b): the window's project's workers. Attach and re-attach go through main (the token stays there). */
  readonly workers: {
    setAccepting(workerId: string, accepting: boolean): Promise<void>
    detach(workerId: string): Promise<void>
  }
  /** Server labels (L): this server's labels, and tag edits / re-detects on home ('home') or a worker */
  readonly servers: {
    labels(): Promise<ServerLabels>
    setTags(serverId: string, tags: string[]): Promise<ServerLabels>
    detect(serverId: string): Promise<ServerLabels>
  }
  /**
   * The Changes tab's draft review of the row with this worktree id (feature `review`, 5c-2). The draft
   * itself arrives in the store (`worktreeReviews`) with the server's patch; these only ask.
   */
  readonly review: {
    /** Resolves the new comment's id */
    add(worktreeId: string, comment: NewReviewComment): Promise<string>
    /** `expected`: the body the edit started from */
    edit(worktreeId: string, commentId: string, body: string, expected: string): Promise<void>
    remove(worktreeId: string, commentId: string): Promise<void>
    /** `revision`: the draft as shown */
    clear(worktreeId: string, revision: number): Promise<void>
    /** Queues the draft on the session as one prompt and clears it; `revision`: the draft as shown */
    send(worktreeId: string, terminalId: string, revision: number): Promise<void>
  }
  /** Branch data; null or an empty text clears the value */
  readonly branch: {
    setTag(repoId: string, branch: string, tagId: string | null): Promise<void>
    setCustomTag(repoId: string, branch: string, tagId: string, enabled: boolean): Promise<void>
    /**
     * `expected` is the note the edit started from (null = none): the v2 backend
     * sends it as a compare-and-set, so a concurrent edit isn't overwritten.
     */
    setNote(repoId: string, branch: string, text: string, expected?: string | null): Promise<void>
    setTicket(repoId: string, branch: string, ticketId: string | null): Promise<void>
    setPullRequest(repoId: string, branch: string, url: string | null): Promise<void>
    /** The server watches the branch's linked PR (5c-1, `features.prWatch`) */
    setPrWatch(repoId: string, branch: string, watch: boolean): Promise<void>
    /** Clears the pull request notice of the row with this worktree id */
    dismissPrNotice(worktreeId: string): Promise<void>
  }
  readonly pullRequests: {
    /** A link or number through the server's PR providers, with its head branch (`features.prResolve`) */
    resolve(repoId: string, input: string): Promise<{ url: string; number: number; label: string; providerId: string; headBranch: string | null }>
  }
  /** The project's automations (feature `automations`). Each rejects on failure, for the caller to show. */
  readonly automations: {
    /** Resolves the automation's id once the window's mirror holds the save */
    save(automation: AutomationInput): Promise<string>
    remove(automationId: string): Promise<void>
    /** The run tab's session id, or (a workflow automation's) the workflow run it started */
    runNow(automationId: string): Promise<{ sessionId: string } | { workflowRunId: string }>
    /** The missed-runs answer: `error` per automation whose run did not start */
    resolveMissed(run: string[], dismiss: string[]): Promise<{ automationId: string; sessionId?: string; workflowRunId?: string; error?: string }[]>
  }
  /** The project's tasks (feature `tasks`). Each rejects on failure (its `code` is the wire code), for the caller to show. */
  readonly tasks: {
    /** Resolves once the window's mirror holds the save. CONFLICT when `expectedUpdatedAt` is not the stored one. */
    save(task: TaskInput, expectedUpdatedAt?: number): Promise<{ id: string; updatedAt: number }>
    setCompleted(taskId: string, completed: boolean): Promise<void>
    setArchived(taskId: string, archived: boolean): Promise<void>
    remove(taskId: string): Promise<void>
    reorder(taskIds: string[]): Promise<void>
    /**
     * Starts the task in a new worktree. Without `workflowId`: an agent session; resolves once the window shows its tab, with the
     * window's id for that worktree. With `workflowId` (feature `workflowTriggers`): no session, the workflow's run instead; resolves
     * once the start's rev is projected, with the run (`runId`) or `runError` when the workflow refused it, and the window's id for
     * the new worktree when the window lists it.
     */
    start(taskId: string, repositoryId: string, workflowId?: string): Promise<TaskStartResult>
  }
  /** The project's workflows (feature `workflows`; PROTOCOL.md, "Workflows"). Each rejects on failure (its `code` is the wire code), for the caller to show. */
  readonly workflows: {
    /**
     * Creates (no `id`) or replaces the workflow; resolves once the window's mirror holds it. Graph problems never refuse a save:
     * they come back in `problems`, and a workflow with an error is stored off. CONFLICT when `expectedVersion` is given and is
     * not the stored version. A save that changes nothing resolves the current version without bumping it.
     */
    save(workflow: WorkflowInputDraft, options?: { expectedVersion?: number }): Promise<{ id: string; version: number; problems: WorkflowProblem[] }>
    /** CONFLICT while a run of it is queued, running or waiting */
    remove(workflowId: string): Promise<void>
    /**
     * Starts a run on the window's row with this worktree id (null or absent: none); resolves as soon as it has started, not ended.
     * `trigger`: an event trigger's test event, its fields as `sampleTrigger` lays them out (feature `workflowTriggers`); BAD_REQUEST when
     * they don't fit the trigger.
     */
    run(
      workflowId: string,
      options: { worktreeId?: string | null; inputs: Record<string, unknown>; trigger?: Record<string, unknown>; stepApproval?: boolean }
    ): Promise<{ runId: string; status: RunStatus }>
    /** What can answer Decide steps in this project now (feature `workflowDecide`): Jev (a TypeSafe key is set, the plugin on), and the agents with a decide hook */
    decideStatus(): Promise<DecideAvailability>
    /** The missed-runs answer for a scheduled workflow (feature `workflowTriggers`): run its latest missed slot once, or skip them */
    resolveMissed(workflowId: string, action: 'runOnce' | 'skip'): Promise<void>
    /**
     * The ticket statuses a Set ticket status step may pick, from the project's ticket provider on the server (feature
     * `workflowWrites`); `unsupported` says why there are none (no provider on, one that can't set statuses, no key). A
     * server without `workflowWrites` is sent nothing: it resolves `unsupported` too.
     */
    ticketStatuses(): Promise<TicketStatusesAnswer>
    /**
     * W7c: the ticket providers on in the project and whether each can search (an any-ticket trigger's choice), by their
     * plugins' names (feature `workflowExtras`). A server without it is sent nothing: it resolves `unsupported`.
     */
    ticketSearchProviders(): Promise<TicketSearchProvidersAnswer>
    readonly runs: {
      /** Newest first, active ones included */
      list(workflowId?: string, limit?: number): Promise<WorkflowRunSummary[]>
      get(runId: string): Promise<WorkflowRun>
      /** BAD_REQUEST once the run has ended */
      cancel(runId: string): Promise<void>
      /**
       * Answers the decision the run waits on at node `nodeId`, the wait at `step` (its index in the run's steps), with option `key`
       * (feature `workflowRequest`). CONFLICT "already answered" when it no longer waits there (another window answered first, or a
       * loop brought the node back as a later step), CONFLICT "the run already <status>" once it ended; BAD_REQUEST for a key not
       * among its options.
       */
      answer(runId: string, nodeId: string, step: number, key: string): Promise<void>
      /**
       * Run handling (feature `workflowRunHandling`; PROTOCOL.md "Handling a run"). Each resolves the run as the server has it
       * now, so a window can hold its controls until its own copy catches up. Pause: a running or waiting run holds before
       * its next step (its current step finishes first). Resume clears it. CONFLICT for a queued or ended run, or one
       * (not) paused already
       */
      pause(runId: string): Promise<WorkflowRun>
      resume(runId: string): Promise<WorkflowRun>
      /**
       * The run's current step (`step`, its index in the run's steps: the last record, running or waiting) ends succeeded by
       * `port` (required when the node has more than one way out, `error` aside). CONFLICT when that step is no longer
       * current, while the run is held paused, or while the step's change can't stop half-way; BAD_REQUEST for a missing or
       * unknown port
       */
      completeStep(runId: string, step: number, port?: string): Promise<WorkflowRun>
      /** The current step fails ("marked failed by you") and its On error applies; refused as completeStep is */
      failStep(runId: string, step: number): Promise<WorkflowRun>
      /** The current step stops, is set aside, and runs again from the beginning in a new record; refused as completeStep is */
      retryStep(runId: string, step: number): Promise<WorkflowRun>
      /**
       * A failed or cancelled run goes on again from record `step` (one it reached that isn't set aside) on the workflow as
       * saved now; that record and every later one are set aside. Refusals say why (the workflow is off, the step is gone,
       * another run is active…)
       */
      runFrom(runId: string, step: number): Promise<WorkflowRun>
    }
  }
  /** The worktree history (the `history` feature) */
  readonly history: {
    /** A branch's history, newest first: a page, older than the entry `before` names when given */
    list(repoId: string, branch: string, before?: string): Promise<HistoryPage>
    /** The project's history (the `projectHistory` feature), newest first, filtered; a page older than `before` */
    feed(query: HistoryFeedQuery): Promise<HistoryPage>
    /** Each new entry of the window's project (or a newer version of one, same id); returns the unsubscribe */
    onRecorded(listener: (event: HistoryEvent) => void): () => void
  }
  /** The MCP tools a session can call (the `mcpTools` feature): Trek's and the other configured servers' */
  readonly mcpTools: {
    /** Cached on the server; `refresh` asks the other servers again */
    list(refresh?: boolean): Promise<McpToolCatalog>
    /** Trek's own tools alone, without waiting for the other servers (its `servers` is empty) */
    trek(): Promise<McpToolCatalog>
  }
  /** Both report a failure in their own dialog and resolve. */
  readonly repos: {
    /** Asks the user which repository to add */
    add(): Promise<void>
    remove(repo: Repository): Promise<void>
  }
  /**
   * Failures a component caught itself (a pull, a Global tab that did not
   * start, a prompt that was not sent). A v2 backend's show nothing once the
   * window has left its project, and skip NOT_CONNECTED, which the offline
   * window already shows. Take the backend before the call
   * (`const backend = getBackend()`): the window may change kind while it runs.
   */
  readonly errors: {
    /** A dialog (useDraftValue: a workflow edit whose save failed after its editor went away) */
    show(title: string, message: string): void
    /** A dialog with the error as one line */
    report(title: string, err: unknown): void
    /**
     * A prompt sent to a session that failed: as `report`, except that a
     * server window's NOT_CONNECTED says the prompt may not have been sent
     * (one dialog at a time, with the edits'), since the link dropped under it.
     * A server window's dialog ends with the prompt's `text`: one taken off
     * the queue is nowhere else.
     */
    promptFailed(title: string, err: unknown, text: string): void
    /** The error as one line for an inline message, or null when nothing should show */
    inline(err: unknown): string | null
  }
  /**
   * The plugins' channel to the window's server (plugin system phase 1): their `<id>.*` methods
   * and events, untyped here (each plugin types its own), and what the server's welcome says.
   */
  readonly plugins: {
    /** The window's project; null in an empty window */
    readonly projectId: string | null
    /** The last welcome's plugins and capabilities; undefined before the first one */
    welcome(): PluginWelcome | undefined
    /** `timeoutMs`: a long one's (plugins E3) */
    request(method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown>
    /** The server's worktree id of the window's row at `path` (plugins E3): home's when several rows share it; undefined when none is there. The window's own code goes by the row's `worktreeId`. */
    worktreeId(path: string): string | undefined
    /** The server's events of one name on the window's connection; returns the unsubscribe */
    onEvent(event: string, listener: (payload: unknown) => void): () => void
    /** Each time the window's connection comes up (a reconnect too); returns the unsubscribe */
    onConnected(listener: () => void): () => void
    /**
     * A plugin's stream `/<pluginId>/<name>` on the window's server (S1b-1; pluginStream.ts); closes with 4101 when
     * the window has no server connection. Throws for a bad name or query.
     */
    openStream(pluginId: string, name: string, query: Record<string, string>): PluginStream
  }
}

const noProject = (): Promise<never> => Promise.reject(new Error('No project is open in this window'))

/**
 * An empty window's backend (the start screen): no features, and every action refuses. Nothing
 * calls it: the components that act on a project render only in a server window.
 *
 * Its contract differs from the v2 backend's: every method rejects, even the fire-and-forget
 * ones documented above as never rejecting, since no empty-window caller reaches it.
 */
export const idleBackend: WindowBackend = {
  kind: 'idle',
  features: NO_FEATURES,
  sessions: {
    start: noProject,
    startGlobal: noProject,
    restart: noProject,
    close: noProject,
    rename: noProject,
    sendPrompt: noProject,
    enqueue: noProject,
    setQueue: noProject,
    dequeue: noProject,
    markComplete: noProject,
    seen: noProject,
    dismissDecision: noProject
  },
  worktrees: {
    load: noProject,
    unload: noProject,
    unloadAll: noProject,
    create: noProject,
    remove: noProject,
    setOrder: noProject,
    writeOrder: noProject,
    moveRef: () => null,
    promote: noProject,
    demote: noProject,
    followPromoteRequests: () => {},
    followSelection: () => {}
  },
  git: { listWorktrees: noProject, listBranches: noProject, changes: noProject, diff: noProject, commits: noProject, pull: noProject, push: noProject, dirty: noProject, discard: noProject },
  docker: { list: noProject, container: noProject, compose: noProject, onLog: () => () => {} },
  stacks: { status: noProject, up: noProject, down: noProject, destroy: noProject, log: noProject, usage: noProject },
  tunnel: { ports: noProject },
  skills: { list: noProject },
  agents: { models: noProject, usage: noProject },
  workers: { setAccepting: noProject, detach: noProject },
  servers: { labels: noProject, setTags: noProject, detect: noProject },
  review: { add: noProject, edit: noProject, remove: noProject, clear: noProject, send: noProject },
  branch: {
    setTag: noProject,
    setCustomTag: noProject,
    setNote: noProject,
    setTicket: noProject,
    setPullRequest: noProject,
    setPrWatch: noProject,
    dismissPrNotice: noProject
  },
  pullRequests: { resolve: noProject },
  automations: { save: noProject, remove: noProject, runNow: noProject, resolveMissed: noProject },
  tasks: { save: noProject, setCompleted: noProject, setArchived: noProject, remove: noProject, reorder: noProject, start: noProject },
  workflows: { save: noProject, remove: noProject, run: noProject, decideStatus: noProject, resolveMissed: noProject, ticketStatuses: noProject, ticketSearchProviders: noProject, runs: { list: noProject, get: noProject, cancel: noProject, answer: noProject, pause: noProject, resume: noProject, completeStep: noProject, failStep: noProject, retryStep: noProject, runFrom: noProject } },
  history: { list: noProject, feed: noProject, onRecorded: () => () => {} },
  mcpTools: { list: noProject, trek: noProject },
  repos: { add: noProject, remove: noProject },
  errors: {
    show: (title, message) => void window.api.showError(title, message),
    report: (title, err) => void window.api.showError(title, String(err)),
    promptFailed: (title, err) => void window.api.showError(title, String(err)),
    inline: (err) => errorText(err)
  },
  plugins: { projectId: null, welcome: () => undefined, request: noProject, worktreeId: () => undefined, onEvent: () => () => {}, onConnected: () => () => {}, openStream: () => unavailableStream('No project is open in this window') }
}

let current: WindowBackend = idleBackend
const listeners = new Set<() => void>()

/**
 * The backend for the window's current kind. A window can change kind (an
 * empty window opens a server project, a server window goes back to pick
 * another), so read it at the time of the action, not once.
 */
export function getBackend(): WindowBackend {
  return current
}

/**
 * Installs the backend for the window's kind. `followWindowKind`
 * (windowKind.ts) calls it inside every `setServerWindow`, in the same tick, so
 * the render that shows the new kind already sees its backend. Components that
 * read `features` while rendering use `useFeatures()`, which re-renders them
 * here and on `backendChanged()`.
 */
export function setBackend(backend: WindowBackend): void {
  if (backend === current) return
  current = backend
  backendChanged()
}

/** The current backend's `features` changed (a v2 backend's welcome capabilities arrived). */
export function backendChanged(): void {
  for (const listener of [...listeners]) listener()
}

/** Called after every `setBackend` and `backendChanged`; returns the unsubscribe. */
export function subscribeBackend(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
